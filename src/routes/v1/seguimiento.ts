import { createRoute, z } from '@hono/zod-openapi'
import { ApiError } from '../../lib/errors.ts'
import {
  entera,
  erroresToken,
  json,
  noEncontrado,
  nuevoRouter,
  numero,
  pag,
  Paginado,
  paginado,
  PaginacionQuery,
  rutaDatos,
  texto
} from './comun.ts'

/**
 * Seguimiento de apoyos: hasta dónde se puede seguir cada programa (cadena anuncio → … → confirmación), qué
 * contratos lo ejecutan, el cumplimiento por obligación de cada contrato y en qué coinciden dos programas.
 * Lo carga el pipeline histórico y lo mantienen al día los workers. Nada de esto trae datos de personas.
 */
export const seguimientoRouter = nuevoRouter()

const ProgramaSeguimiento = z
  .object({
    programa_id: z.string(),
    nombre: texto,
    entidad: texto,
    foco: texto,
    en_cali: entera,
    departamento: texto,
    municipio: texto,
    unidad_beneficiaria: texto,
    monto_anunciado: numero,
    girado_nacion: numero,
    n_contratos: entera,
    valor_contratos: numero,
    pagado_secop: numero,
    n_facturas: entera,
    n_docs_ejecucion: entera,
    dispersado_reportado: numero,
    pagos_reportados: entera,
    bpin: texto,
    hacienda_asignado: numero,
    hacienda_comprometido: numero,
    hacienda_pagado: numero,
    que_se_puede_seguir: texto,
    pasos_si: entera,
    pasos_aplican: entera,
    falta: texto,
    entrega_detalle: texto,
    fuente_url: texto,
    calculado_en: texto,
    actualizado_por_worker_en: texto
  })
  .openapi('ProgramaSeguimiento')

const ContratoDePrograma = z.object({
  id_contrato: z.string(),
  relacion: z.string(),
  evidencia: texto,
  contratista: texto,
  entidad: texto,
  objeto: texto,
  valor: numero,
  valor_pagado: numero,
  url_proceso: texto,
  alcance: texto
})

const Proyecto = z.object({
  bpin: texto,
  nombre: texto,
  mi_valor_total: numero,
  mi_valor_ejecutado: numero,
  mi_estado: texto,
  mi_url: texto
})

const ActoAsignacion = z.object({
  acto: texto,
  tipo: texto,
  probabilidad: numero,
  documento_id: texto,
  nombre_archivo: texto,
  url: texto
})

const ProgramaDetalle = ProgramaSeguimiento.extend({
  condicion_otros_apoyos: texto,
  contratos: z.array(ContratoDePrograma),
  proyectos: z.array(Proyecto),
  actos_asignacion: z.array(ActoAsignacion)
}).openapi('ProgramaSeguimientoDetalle')

const Cumplimiento = z
  .object({
    id_documento: z.string(),
    nombre_archivo: texto,
    categoria: texto,
    url: texto,
    n: z.number().int(),
    obligacion: texto,
    resultado: texto,
    probabilidad: numero
  })
  .openapi('CumplimientoObligacion')

const Par = z
  .object({
    programa_a: z.string(),
    programa_b: z.string(),
    unidad_comun: texto,
    territorio_comun: texto,
    tipo_apoyo_comun: texto,
    n_coincidencias: entera,
    alguno_menciona_condicion: entera
  })
  .openapi('ParDeProgramas')

const COLS_SEG = `s.programa_id, p.nombre, e.nombre AS entidad, s.foco, s.en_cali, s.departamento, s.municipio, s.unidad_beneficiaria, p.monto_anunciado,
  s.girado_nacion, s.n_contratos, s.valor_contratos, s.pagado_secop, s.n_facturas, s.n_docs_ejecucion,
  s.dispersado_reportado, s.pagos_reportados, s.bpin, s.hacienda_asignado, s.hacienda_comprometido, s.hacienda_pagado,
  s.que_se_puede_seguir, s.pasos_si, s.pasos_aplican, s.falta, s.entrega_detalle, s.fuente_url, s.calculado_en,
  s.actualizado_por_worker_en`

const FROM_SEG = `FROM programa_seguimiento s JOIN programas p ON p.id = s.programa_id LEFT JOIN entidades e ON e.id = p.entidad_id`

seguimientoRouter.openapi(
  createRoute(
    rutaDatos({
      path: '/seguimiento/programas',
      tags: ['Seguimiento'],
      summary: 'Programas de apoyo: hasta dónde se puede seguir la plata',
      description:
        'Una fila por programa público en todo el territorio afectado (filtrable por `departamento`): eslabones con evidencia (`que_se_puede_seguir`) y por qué falta cada uno (`falta`). ' +
        '`foco = reactivacion_negocios` es el núcleo del reto; `apoyo_hogares` es contexto para cruzar duplicidades.',
      request: {
        query: PaginacionQuery.extend({
          foco: z.enum(['reactivacion_negocios', 'apoyo_hogares', 'otro']).optional().openapi({ param: { description: 'Foco.' } }),
          en_cali: z.enum(['0', '1']).optional().openapi({ param: { description: '1 = aplica en Cali.' } }),
          departamento: z
            .string()
            .min(3)
            .max(60)
            .optional()
            .openapi({ param: { description: 'Departamento (p. ej. `Risaralda`). Incluye los programas nacionales.' } })
        })
      },
      responses: { 200: json(Paginado(ProgramaSeguimiento, 'ProgramasSeguimiento')), ...erroresToken }
    })
  ),
  async (c) => {
    const q = c.req.valid('query')
    const { pagina, porPagina } = pag(q)
    const w: string[] = []
    const args: unknown[] = []
    if (q.foco) {
      w.push('s.foco = ?')
      args.push(q.foco)
    }
    if (q.en_cali) {
      w.push('s.en_cali = ?')
      args.push(Number(q.en_cali))
    }
    if (q.departamento) {
      w.push("(s.departamento LIKE ? OR s.departamento = 'nacional')")
      args.push(`%${q.departamento}%`)
    }
    const donde = w.length ? ` WHERE ${w.join(' AND ')}` : ''
    const total = await c.env.DB.prepare(`SELECT count(*) AS n ${FROM_SEG}${donde}`).bind(...args).first<{ n: number }>()
    const filas = await c.env.DB.prepare(
      `SELECT ${COLS_SEG} ${FROM_SEG}${donde}
       ORDER BY CASE s.foco WHEN 'reactivacion_negocios' THEN 0 WHEN 'apoyo_hogares' THEN 1 ELSE 2 END,
                1.0 * s.pasos_si / max(s.pasos_aplican, 1) DESC, s.programa_id LIMIT ? OFFSET ?`
    )
      .bind(...args, porPagina, (pagina - 1) * porPagina)
      .all<z.infer<typeof ProgramaSeguimiento>>()
    return c.json(paginado({ datos: filas.results, total: total?.n ?? 0 }, q), 200)
  }
)

// `pares` va antes de `{id}`: si no, `{id}` la capturaría.
seguimientoRouter.openapi(
  createRoute(
    rutaDatos({
      path: '/seguimiento/programas/pares',
      tags: ['Seguimiento'],
      summary: 'Pares de programas: ¿una misma persona o negocio puede estar en los dos?',
      description:
        'En qué coinciden dos programas (unidad beneficiaria, territorio, tipo de apoyo) y si alguno menciona una condición ' +
        'frente a otros apoyos. Es un dato para revisar, no una decisión de compatibilidad.',
      request: { query: PaginacionQuery.extend({ programa: z.string().min(1).max(200).optional() }) },
      responses: { 200: json(Paginado(Par, 'ParesDeProgramas')), ...erroresToken }
    })
  ),
  async (c) => {
    const q = c.req.valid('query')
    const { pagina, porPagina } = pag(q)
    const donde = q.programa ? ' WHERE programa_a = ?1 OR programa_b = ?1' : ''
    const args = q.programa ? [q.programa] : []
    const total = await c.env.DB.prepare(`SELECT count(*) AS n FROM programa_pares${donde}`).bind(...args).first<{ n: number }>()
    const filas = await c.env.DB.prepare(
      `SELECT programa_a, programa_b, unidad_comun, territorio_comun, tipo_apoyo_comun, n_coincidencias,
              alguno_menciona_condicion FROM programa_pares${donde}
       ORDER BY n_coincidencias DESC, programa_a, programa_b LIMIT ${porPagina} OFFSET ${(pagina - 1) * porPagina}`
    )
      .bind(...args)
      .all<z.infer<typeof Par>>()
    return c.json(paginado({ datos: filas.results, total: total?.n ?? 0 }, q), 200)
  }
)

seguimientoRouter.openapi(
  createRoute(
    rutaDatos({
      path: '/seguimiento/programas/{id}',
      tags: ['Seguimiento'],
      summary: 'Un programa: su cadena, sus contratos y sus proyectos de inversión (BPIN)',
      request: { params: z.object({ id: z.string().min(1).max(200) }) },
      responses: { 200: json(ProgramaDetalle), ...noEncontrado, ...erroresToken }
    })
  ),
  async (c) => {
    const { id } = c.req.valid('param')
    const r = await c.env.DB.prepare(
      `SELECT ${COLS_SEG}, pa.condicion_otros_apoyos ${FROM_SEG}
       LEFT JOIN programa_atributos pa ON pa.programa_id = s.programa_id WHERE s.programa_id = ?`
    )
      .bind(id)
      .first<z.infer<typeof ProgramaSeguimiento> & { condicion_otros_apoyos: string | null }>()
    if (!r) throw new ApiError(404, 'no_encontrado', 'El programa no existe.')
    const contratos = await c.env.DB.prepare(
      `SELECT c.id_contrato, cp.relacion, cp.evidencia, c.contratista, e.nombre AS entidad, c.objeto, c.valor,
              c.valor_pagado, c.url_proceso, a.alcance
       FROM contrato_programa cp JOIN contratos c ON c.id_contrato = cp.contrato_id
       LEFT JOIN entidades e ON e.id = c.entidad_id LEFT JOIN contrato_alcance a ON a.contrato_id = c.id_contrato
       WHERE cp.programa_id = ? ORDER BY cp.relacion IN ('ejecuta','constituye') DESC, c.valor DESC`
    )
      .bind(id)
      .all<z.infer<typeof ContratoDePrograma>>()
    const bpins = (r.bpin ?? '').split(';').map((b) => b.trim()).filter(Boolean)
    const proyectos = bpins.length
      ? (
          await c.env.DB.prepare(
            `SELECT bpin, nombre, mi_valor_total, mi_valor_ejecutado, mi_estado, mi_url FROM proyectos
             WHERE bpin IN (${bpins.map(() => '?').join(',')}) GROUP BY bpin`
          )
            .bind(...bpins)
            .all<z.infer<typeof Proyecto>>()
        ).results
      : []
    const actos = await c.env.DB.prepare(
      `SELECT a.acto, a.tipo, a.probabilidad, a.documento_id, d.nombre_archivo, d.url FROM actos_asignacion a
       LEFT JOIN documentos d ON d.id_documento = a.documento_id
       WHERE a.programa_id = ? AND a.tipo IN ('asigna_a_beneficiarios', 'aprueba_linea')
       ORDER BY a.tipo = 'asigna_a_beneficiarios' DESC, a.probabilidad DESC`
    )
      .bind(id)
      .all<z.infer<typeof ActoAsignacion>>()
    return c.json({ ...r, contratos: contratos.results, proyectos, actos_asignacion: actos.results }, 200)
  }
)

seguimientoRouter.openapi(
  createRoute(
    rutaDatos({
      path: '/seguimiento/contratos/{id}/cumplimiento',
      tags: ['Seguimiento'],
      summary: 'Cumplimiento de un contrato, obligación por obligación en cada informe',
      description:
        'Cada informe de ejecución leído obligación por obligación (Jev): `realizada_con_evidencia`, `realizada_sin_evidencia`, ' +
        '`generica`, `no_requerida`, `no_reporta`. El texto de gestión no se publica: está en el documento de SECOP (`url`).',
      request: { params: z.object({ id: z.string().min(1).max(200) }) },
      responses: { 200: json(z.array(Cumplimiento)), ...noEncontrado, ...erroresToken }
    })
  ),
  async (c) => {
    const { id } = c.req.valid('param')
    const existe = await c.env.DB.prepare('SELECT 1 AS x FROM contratos WHERE id_contrato = ?').bind(id).first()
    if (!existe) throw new ApiError(404, 'no_encontrado', 'El contrato no existe.')
    const filas = await c.env.DB.prepare(
      `SELECT a.id_documento, d.nombre_archivo, d.categoria, d.url, a.n, a.obligacion, a.resultado, a.probabilidad
       FROM actividades_informe a LEFT JOIN documentos d ON d.id_documento = a.id_documento
       WHERE a.contrato_id = ? AND a.n > 0 ORDER BY d.fecha_carga, a.id_documento, a.n`
    )
      .bind(id)
      .all<z.infer<typeof Cumplimiento>>()
    return c.json(filas.results, 200)
  }
)

const BeneficiariosPrograma = z
  .object({
    programa_id: z.string(),
    programa: texto,
    foco: texto,
    tipo_usuario: z.string(),
    origen_datos: z.string(),
    beneficiarios: entera,
    pagos: entera,
    monto: numero,
    canales: texto,
    contratos: entera,
    valor_contratos: numero
  })
  .openapi('BeneficiariosPorPrograma')

seguimientoRouter.openapi(
  createRoute(
    rutaDatos({
      path: '/seguimiento/beneficiarios-por-programa',
      tags: ['Seguimiento'],
      summary: 'Por programa: usuarios con ayuda (persona, hogar o negocio), pagos, monto y contratos que lo ejecutan',
      description:
        'Lee `v_beneficiarios_por_programa`. `origen_datos = real_agregado` son los totales que publica la Alcaldía (sólo pagos por ' +
        'canal, sin personas: `beneficiarios` va vacío). `origen_datos = sintetico` es la simulación del piloto y sólo sale con ' +
        '`incluir_sinteticos=1`. Celdas con menos de 5 usuarios no se publican. Real y sintético no se suman.',
      request: {
        query: z.object({
          incluir_sinteticos: z.enum(['0', '1']).default('0').openapi({ param: { description: '1 = incluye la simulación (demo).' } })
        })
      },
      responses: { 200: json(z.array(BeneficiariosPrograma)), ...erroresToken }
    })
  ),
  async (c) => {
    const { incluir_sinteticos } = c.req.valid('query')
    const filas = await c.env.DB.prepare(
      `SELECT programa_id, programa, foco, tipo_usuario, origen_datos, beneficiarios, pagos, monto, canales, contratos,
              valor_contratos FROM v_beneficiarios_por_programa
       ${incluir_sinteticos === '1' ? '' : "WHERE origen_datos = 'real_agregado'"} ORDER BY monto DESC`
    ).all<z.infer<typeof BeneficiariosPrograma>>()
    return c.json(filas.results, 200)
  }
)

/** Vistas recomendadas para el dashboard. Las `demo` son de la simulación y sólo salen con `incluir_sinteticos=1`. */
const VISTAS = {
  'subsidios-vs-contratacion': { vista: 'v_subsidios_vs_contratacion', demo: false },
  'subsidios-por-persona': { vista: 'v_demo_subsidios_por_persona', demo: true },
  'subsidios-por-comuna': { vista: 'v_demo_subsidios_por_comuna', demo: true },
  'combinaciones-programas': { vista: 'v_demo_combinaciones_programas', demo: true }
} as const
type NombreVista = keyof typeof VISTAS

seguimientoRouter.openapi(
  createRoute(
    rutaDatos({
      path: '/seguimiento/vistas/{vista}',
      tags: ['Seguimiento'],
      summary: 'Vistas recomendadas para el dashboard',
      description:
        '`subsidios-vs-contratacion` (real): por programa en Cali, plata que llegó a usuarios frente a plata en contratos. ' +
        '`subsidios-por-persona`, `subsidios-por-comuna` y `combinaciones-programas` son de la demo (sintéticas, k ≥ 5): sin ' +
        '`incluir_sinteticos=1` responden una lista vacía.',
      request: {
        params: z.object({ vista: z.enum(Object.keys(VISTAS) as [NombreVista, ...NombreVista[]]) }),
        query: z.object({
          incluir_sinteticos: z.enum(['0', '1']).default('0').openapi({ param: { description: '1 = vistas de la demo.' } })
        })
      },
      responses: { 200: json(z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()])))), ...erroresToken }
    })
  ),
  async (c) => {
    const { vista } = c.req.valid('param')
    const { incluir_sinteticos } = c.req.valid('query')
    const v = VISTAS[vista]
    if (v.demo && incluir_sinteticos !== '1') return c.json([], 200)
    // el nombre de la vista sale de la lista fija de arriba, nunca de la petición
    const filas = await c.env.DB.prepare(`SELECT * FROM ${v.vista}`).all<Record<string, string | number | null>>()
    return c.json(filas.results, 200)
  }
)

const Evento = z
  .object({
    fecha: texto,
    evento: z.string(),
    programa_id: texto,
    contrato_id: texto,
    documento_id: texto,
    monto: numero,
    detalle: texto,
    fecha_dudosa: entera
  })
  .openapi('EventoLineaDeTiempo')

const fechaQ = (description: string) =>
  z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().openapi({ param: { description } })

seguimientoRouter.openapi(
  createRoute(
    rutaDatos({
      path: '/seguimiento/linea-de-tiempo',
      tags: ['Seguimiento'],
      summary: 'Línea de tiempo: eventos con fecha de un programa o de un contrato',
      description:
        'Lee `v_linea_tiempo`: firma, inicio y fin de cada contrato, cada informe con su % de cumplimiento (mes reportado o de ' +
        'publicación), facturas, giros de la Nación, ayudas por mes y actos de asignación. `fecha_dudosa = 1`: antes del sismo o ' +
        'en el futuro (salvo el fin previsto del contrato); por defecto no se devuelven.',
      request: {
        query: PaginacionQuery.extend({
          programa: z.string().min(1).max(200).optional().openapi({ param: { description: 'Id del programa.' } }),
          contrato: z.string().min(1).max(200).optional().openapi({ param: { description: 'Id del contrato.' } }),
          evento: z.string().min(1).max(60).optional().openapi({ param: { description: 'Tipo de evento (p. ej. `informe_cumplimiento`).' } }),
          desde: fechaQ('Desde (YYYY-MM-DD).'),
          hasta: fechaQ('Hasta (YYYY-MM-DD).'),
          incluir_dudosas: z.enum(['0', '1']).default('0').openapi({ param: { description: '1 = también las fechas dudosas.' } })
        })
      },
      responses: { 200: json(Paginado(Evento, 'LineaDeTiempo')), ...erroresToken }
    })
  ),
  async (c) => {
    const q = c.req.valid('query')
    const { pagina, porPagina } = pag(q)
    const w: string[] = []
    const args: unknown[] = []
    const igual = (col: string, v?: string) => {
      if (v) {
        w.push(`${col} = ?`)
        args.push(v)
      }
    }
    igual('programa_id', q.programa)
    igual('contrato_id', q.contrato)
    igual('evento', q.evento)
    if (q.desde) {
      w.push('fecha >= ?')
      args.push(q.desde)
    }
    if (q.hasta) {
      w.push('fecha <= ?')
      args.push(q.hasta)
    }
    if (q.incluir_dudosas !== '1') w.push('fecha_dudosa = 0')
    const donde = w.length ? ` WHERE ${w.join(' AND ')}` : ''
    const total = await c.env.DB.prepare(`SELECT count(*) AS n FROM v_linea_tiempo${donde}`).bind(...args).first<{ n: number }>()
    const filas = await c.env.DB.prepare(
      `SELECT fecha, evento, programa_id, contrato_id, documento_id, monto, detalle, fecha_dudosa FROM v_linea_tiempo${donde}
       ORDER BY fecha, evento LIMIT ? OFFSET ?`
    )
      .bind(...args, porPagina, (pagina - 1) * porPagina)
      .all<z.infer<typeof Evento>>()
    return c.json(paginado({ datos: filas.results, total: total?.n ?? 0 }, q), 200)
  }
)
