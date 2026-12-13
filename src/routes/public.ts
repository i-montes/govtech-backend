import { zValidator } from '@hono/zod-validator'
import { Hono, type MiddlewareHandler } from 'hono'
import { z } from 'zod'
import { conteoAlertasPublicas, indicadoresPublicos } from '../db/queries.ts'
import { ApiError } from '../lib/errors.ts'
import { alFallar, fechaExpedicion } from '../lib/validators.ts'
import {
  alertaPorReferencia,
  buscarAlertas,
  catalogoCiudades,
  catalogoComunas,
  catalogoPeriodos,
  catalogoProgramas,
  consulta,
  ESTADOS_ENTREGA,
  impacto,
  panorama,
  panoramaCiudad,
  REFERENCIA,
  territorio
} from '../services/portal.ts'
import { limiteEstricto } from '../middleware/rate-limit.ts'
import { crearCodigoConsulta, TTL_CODIGO_S } from '../services/whatsapp-twilio.ts'
import { kvCache } from '../middleware/cache.ts'
import type { AppEnv } from '../types.ts'

/**
 * `/public/*`: sin token, solo agregados. `cors()` y `rateLimitIp` se aplican en `index.ts`
 * antes de este router; aquí van la lista cerrada de parámetros y luego la caché KV.
 */
export const publico = new Hono<AppEnv>()

/** Rechaza cualquier parámetro de query fuera de la lista: así no se crean llaves de caché basura. */
export function soloParametros(...permitidos: string[]): MiddlewareHandler<AppEnv> {
  const lista = new Set(permitidos)
  return async (c, next) => {
    for (const k of new URL(c.req.url).searchParams.keys()) {
      if (!lista.has(k)) {
        throw new ApiError(400, 'parametro_invalido', `Parámetro no admitido: ${k.slice(0, 50)}.`)
      }
    }
    await next()
  }
}

/**
 * Totales calculados solo con `v_publico_ayudas` y `v_publico_contratos`: las celdas de ayudas
 * con menos de 5 beneficiarios están suprimidas y no suman. En `por_municipio`, `ayudas` es null
 * si el municipio no tiene ninguna celda publicable.
 */
publico.get('/indicadores', soloParametros(), kvCache(300), async (c) => {
  const r = await indicadoresPublicos(c.env)
  const municipios = new Map<string, {
    municipio: string | null
    ayudas: { beneficiarios: number; monto: number } | null
    contratos: { total: number; valor: number } | null
  }>()
  const fila = (m: string | null) => {
    const k = m ?? ''
    let f = municipios.get(k)
    if (!f) municipios.set(k, (f = { municipio: m, ayudas: null, contratos: null }))
    return f
  }
  for (const a of r.ayudasPorMunicipio) {
    fila(a.municipio).ayudas = { beneficiarios: a.beneficiarios, monto: a.monto }
  }
  for (const k of r.contratosPorMunicipio) {
    fila(k.municipio).contratos = { total: k.total, valor: k.valor }
  }
  const por_municipio = [...municipios.values()].sort((a, b) =>
    (a.municipio ?? '').localeCompare(b.municipio ?? '', 'es')
  )
  return c.json({ ayudas: r.ayudas, contratos: r.contratos, por_municipio })
})

/** Alertas abiertas de contratos contadas por tipo y severidad. Nunca filas individuales. */
publico.get('/alertas', soloParametros(), kvCache(300), async (c) => {
  const grupos = await conteoAlertasPublicas(c.env)
  const total = grupos.reduce((s, g) => s + g.total, 0)
  return c.json({ total, grupos })
})

// ------------------------------------------------------------ Diseño parte 1: búsqueda específica y veeduría
//
// Todo agregado con k ≥ 5 (`src/services/portal.ts`). `demo=1` lee sólo los datos sintéticos y lo dice en
// `origen_datos`; sin él, sólo los reales. Los parámetros pasan por una lista cerrada y luego por zod, antes de la caché.

const MES = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/)
const LUGAR = z.string().trim().min(1).max(80)
const DEMO = z.enum(['0', '1']).optional()
const ID_PROGRAMA = z.string().regex(/^[A-Za-z0-9._-]{1,120}$/)

const conDemo = (demo: string | undefined) => ({
  demo: demo === '1',
  origen_datos: demo === '1' ? 'sinteticos' : 'reales'
})

/** Panorama general por ciudad (pestañas por mes: `mes` es un corte acumulado). */
publico.get(
  '/panorama',
  soloParametros('mes', 'demo'),
  zValidator('query', z.object({ mes: MES.optional(), demo: DEMO }), alFallar()),
  kvCache(300),
  async (c) => {
    const q = c.req.valid('query')
    const { demo, origen_datos } = conDemo(q.demo)
    return c.json({ origen_datos, ...(await panorama(c.env.DB, { demo, mes: q.mes })) })
  }
)

/** Panel de una ciudad: resumen, confirmación, ayudas por comuna y por programa. */
publico.get(
  '/panorama/ciudad/:municipio',
  soloParametros('mes', 'demo'),
  zValidator('param', z.object({ municipio: LUGAR }), alFallar()),
  zValidator('query', z.object({ mes: MES.optional(), demo: DEMO }), alFallar()),
  kvCache(300),
  async (c) => {
    const { municipio } = c.req.valid('param')
    const q = c.req.valid('query')
    const { demo, origen_datos } = conDemo(q.demo)
    const r = await panoramaCiudad(c.env.DB, { demo, mes: q.mes, municipio })
    if (!r) throw new ApiError(404, 'no_encontrado', 'No hay ayudas publicables para esa ciudad.')
    return c.json({ origen_datos, ...r })
  }
)

/** Comerciantes atendidos por ciudad y su porcentaje del total. */
publico.get(
  '/territorio',
  soloParametros('demo'),
  zValidator('query', z.object({ demo: DEMO }), alFallar()),
  kvCache(300),
  async (c) => {
    const { demo, origen_datos } = conDemo(c.req.valid('query').demo)
    return c.json({ origen_datos, ...(await territorio(c.env.DB, { demo })) })
  }
)

/** Impacto: atendidos vs elegibles, confirmación, entregas incompatibles evitadas, recursos y avance mensual. */
publico.get(
  '/impacto',
  soloParametros('ciudad', 'demo'),
  zValidator('query', z.object({ ciudad: LUGAR.optional(), demo: DEMO }), alFallar()),
  kvCache(300),
  async (c) => {
    const q = c.req.valid('query')
    const { demo, origen_datos } = conDemo(q.demo)
    return c.json({ origen_datos, ...(await impacto(c.env.DB, { demo, municipio: q.ciudad })) })
  }
)

/** «Consulta específica»: resumen de una combinación de ciudad, comuna, mes y programa. */
publico.get(
  '/consulta',
  soloParametros('ciudad', 'comuna', 'mes', 'programa', 'demo'),
  zValidator(
    'query',
    z.object({
      ciudad: LUGAR.optional(),
      comuna: LUGAR.optional(),
      mes: MES.optional(),
      programa: ID_PROGRAMA.optional(),
      demo: DEMO
    }),
    alFallar()
  ),
  kvCache(300),
  async (c) => {
    const q = c.req.valid('query')
    const { demo, origen_datos } = conDemo(q.demo)
    const r = await consulta(c.env.DB, { demo, municipio: q.ciudad, comuna: q.comuna, mes: q.mes, programa: q.programa })
    return c.json({ origen_datos, ...r })
  }
)

publico.get(
  '/catalogos/ciudades',
  soloParametros('demo'),
  zValidator('query', z.object({ demo: DEMO }), alFallar()),
  kvCache(300),
  async (c) => {
    const { demo, origen_datos } = conDemo(c.req.valid('query').demo)
    return c.json({ origen_datos, ciudades: await catalogoCiudades(c.env.DB, demo) })
  }
)

publico.get(
  '/catalogos/comunas',
  soloParametros('ciudad', 'demo'),
  zValidator('query', z.object({ ciudad: LUGAR, demo: DEMO }), alFallar()),
  kvCache(300),
  async (c) => {
    const q = c.req.valid('query')
    const { demo, origen_datos } = conDemo(q.demo)
    return c.json({ origen_datos, ciudad: q.ciudad, comunas: await catalogoComunas(c.env.DB, demo, q.ciudad) })
  }
)

publico.get(
  '/catalogos/programas',
  soloParametros('ciudad', 'demo'),
  zValidator('query', z.object({ ciudad: LUGAR.optional(), demo: DEMO }), alFallar()),
  kvCache(300),
  async (c) => {
    const q = c.req.valid('query')
    const { demo, origen_datos } = conDemo(q.demo)
    return c.json({ origen_datos, programas: await catalogoProgramas(c.env.DB, demo, q.ciudad) })
  }
)

publico.get(
  '/catalogos/periodos',
  soloParametros('demo'),
  zValidator('query', z.object({ demo: DEMO }), alFallar()),
  kvCache(300),
  async (c) => {
    const { demo, origen_datos } = conDemo(c.req.valid('query').demo)
    return c.json({ origen_datos, meses: await catalogoPeriodos(c.env.DB, demo) })
  }
)

/** Buscador de alertas públicas: sólo las que la entidad publicó (con referencia `REC-…`). */
publico.get(
  '/alertas/buscar',
  soloParametros('referencia', 'ciudad', 'comuna', 'programa', 'mes', 'tipo', 'estado', 'pagina', 'por_pagina', 'demo'),
  zValidator(
    'query',
    z.object({
      referencia: z.string().regex(REFERENCIA).optional(),
      ciudad: LUGAR.optional(),
      comuna: LUGAR.optional(),
      programa: ID_PROGRAMA.optional(),
      mes: MES.optional(),
      tipo: z.string().regex(/^[a-z_]{1,60}$/).optional(),
      estado: z.enum(ESTADOS_ENTREGA).optional(),
      pagina: z.coerce.number().int().min(1).max(10_000).default(1),
      por_pagina: z.coerce.number().int().min(1).max(100).default(20),
      demo: DEMO
    }),
    alFallar()
  ),
  kvCache(300),
  async (c) => {
    const q = c.req.valid('query')
    const { demo, origen_datos } = conDemo(q.demo)
    const r = await buscarAlertas(c.env.DB, {
      demo,
      referencia: q.referencia,
      ciudad: q.ciudad,
      comuna: q.comuna,
      programa: q.programa,
      mes: q.mes,
      tipo: q.tipo,
      estado: q.estado,
      pagina: q.pagina,
      porPagina: q.por_pagina
    })
    return c.json({ origen_datos, ...r })
  }
)

/** El recorrido de una alerta publicada. */
publico.get(
  '/alertas/:referencia',
  soloParametros('demo'),
  zValidator('param', z.object({ referencia: z.string().regex(REFERENCIA) }), alFallar()),
  zValidator('query', z.object({ demo: DEMO }), alFallar()),
  kvCache(300),
  async (c) => {
    const { referencia } = c.req.valid('param')
    const { demo, origen_datos } = conDemo(c.req.valid('query').demo)
    const r = await alertaPorReferencia(c.env.DB, demo, referencia)
    if (!r) throw new ApiError(404, 'no_encontrado', 'Alerta no encontrada.')
    return c.json({ origen_datos, ...r })
  }
)

const consultaWhatsappSchema = z.object({
  tipo_documento: z.enum(['CC', 'CE', 'TI', 'PEP', 'PPT', 'PA']),
  numero_documento: z.string().trim().regex(/^[0-9A-Za-z.\- ]{3,20}$/),
  fecha_expedicion: fechaExpedicion
})

/**
 * Formulario «Consulta ciudadana» del portal → código de un solo uso y enlace `wa.me` con «CONSULTAR <código>».
 * El documento y la fecha no van en el enlace ni se guardan: en KV quedan 15 minutos el `id_protegido` y el HMAC de la
 * fecha. Responde igual exista o no la persona; el bot verifica documento, fecha y teléfono cuando llega el mensaje.
 * 10 por minuto e IP.
 */
publico.post(
  '/whatsapp/consulta',
  limiteEstricto({
    capa: 'consulta_whatsapp',
    limite: 10,
    codigo: 'limite_consulta',
    mensaje: 'Demasiadas consultas. Intenta de nuevo en un minuto.'
  }),
  zValidator('json', consultaWhatsappSchema, alFallar()),
  async (c) => {
    const d = c.req.valid('json')
    const codigo = await crearCodigoConsulta(c.env, d.tipo_documento, d.numero_documento, d.fecha_expedicion)
    const texto = `CONSULTAR ${codigo}`
    const digitos = c.env.TWILIO_WHATSAPP_FROM.replace(/\D/g, '')
    c.header('Cache-Control', 'no-store')
    return c.json({ codigo, texto, enlace: `https://wa.me/${digitos}?text=${encodeURIComponent(texto)}`, vence_en_segundos: TTL_CODIGO_S }, 201)
  }
)

/** Número y enlace del botón «Continuar en WhatsApp» del portal (consulta de ayudas). */
publico.get('/whatsapp', soloParametros(), kvCache(300), (c) => {
  const numero = c.env.TWILIO_WHATSAPP_FROM.replace(/^whatsapp:/, '')
  const digitos = numero.replace(/\D/g, '')
  return c.json({
    numero,
    enlace: `https://wa.me/${digitos}?text=${encodeURIComponent('Consultar mis ayudas')}`,
    texto_inicial: 'Consultar mis ayudas'
  })
})
