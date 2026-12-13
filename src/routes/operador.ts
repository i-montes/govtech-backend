import { Hono } from 'hono'
import type { MiddlewareHandler } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { exigirSecreto, hmacHex } from '../lib/crypto.ts'
import { ApiError } from '../lib/errors.ts'
import { claveIp } from '../middleware/rate-limit.ts'
import {
  contarEntregasDelOperador,
  obtenerCompatibilidadDeJornada,
  obtenerJornadaConDetalle,
  obtenerListaDeJornada,
  obtenerUsuarioConEntidad
} from '../db/operador.ts'
import { requireSesionOperador } from '../middleware/sesion.ts'
import {
  revocarSesiones,
  solicitarCodigo,
  verificarCodigo,
  type SesionValida
} from '../services/acceso-operador.ts'
import type { AppEnv } from '../types.ts'

export const operador = new Hono<AppEnv>()

/** Un cuerpo inválido es un error de formato, no de identidad: no dice qué dato no corresponde. */
const datosInvalidos = (r: { success: boolean }): void => {
  if (!r.success) throw new ApiError(400, 'datos_invalidos', 'Los datos enviados no son válidos.')
}

const fechaValida = (f: string) => {
  const d = new Date(`${f}T00:00:00.000Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === f
}

const codigoSchema = z
  .object({
    tipo_documento: z.enum(['CC', 'PPT', 'PA']),
    numero: z.string(),
    fecha_expedicion: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(fechaValida)
  })
  .refine((d) => (d.tipo_documento === 'CC' ? /^\d{3,20}$/ : /^[A-Za-z0-9]{3,20}$/).test(d.numero))

const verificarSchema = z.object({
  solicitud: z.string().regex(/^[a-z0-9]{16}$/),
  codigo: z.string().regex(/^\d{4}$/),
  dispositivo: z.string().regex(/^[A-Za-z0-9_-]{22,64}$/)
})

/** `RL_REGISTRO` (5 por minuto) por IP, después del validador. */
const limiteSesion: MiddlewareHandler<AppEnv> = async (c, next) => {
  const { success } = await c.env.RL_REGISTRO.limit({ key: claveIp(c) })
  if (!success) {
    throw new ApiError(429, 'limite_sesion', 'Demasiados intentos. Intenta de nuevo en un minuto.', {
      'Retry-After': '60'
    })
  }
  await next()
}

const FALLO = { codigo: 'codigo_invalido', mensaje: 'Datos o código incorrectos.' }

operador.post('/sesion/codigo', zValidator('json', codigoSchema, datosInvalidos), limiteSesion, async (c) => {
  c.header('Cache-Control', 'no-store')
  // Origen = HMAC de la IP agrupada: no se guarda la IP en claro y, a diferencia de un sha256, no
  // se puede revertir enumerando las IPv4.
  const origen = await hmacHex(exigirSecreto(c.env.HMAC_SECRET), claveIp(c))
  const r = await solicitarCodigo(c.env, c.executionCtx, c.req.valid('json'), origen)
  return c.json(r, 202)
})

operador.post('/sesion/verificar', zValidator('json', verificarSchema, datosInvalidos), limiteSesion, async (c) => {
  c.header('Cache-Control', 'no-store')
  const r = await verificarCodigo(c.env, c.req.valid('json'))
  if (r.tipo === 'fallo') return c.json({ error: FALLO, intentos_restantes: r.intentos_restantes }, 401)
  if (r.tipo === 'pendiente') return c.json({ estado: 'pendiente_aprobacion' }, 202)
  const { tipo: _, ...sesion } = r
  return c.json(sesion, 200)
})

// Rutas con sesión (`vso_…`).
const sesionActual = (c: { get(k: 'operador'): SesionValida | undefined }): SesionValida => {
  const s = c.get('operador')
  if (!s) throw new ApiError(401, 'sesion_invalida', 'Sesión ausente o vencida.')
  return s
}

const sinJornada = () => new ApiError(404, 'sin_jornada', 'No tienes una jornada asignada.')

operador.get('/sesion', requireSesionOperador, async (c) => {
  const s = sesionActual(c)
  c.header('Cache-Control', 'no-store')
  const u = await obtenerUsuarioConEntidad(c.env, s.usuarioId)
  if (!u) throw new ApiError(401, 'sesion_invalida', 'Sesión ausente o vencida.')
  return c.json({ usuario: { nombre: u.nombre, entidad: u.entidad }, expira_en: s.expiraEn, jornada_id: s.jornadaId })
})

operador.get('/jornada', requireSesionOperador, async (c) => {
  const s = sesionActual(c)
  c.header('Cache-Control', 'no-store')
  if (!s.jornadaId) throw sinJornada()
  const j = await obtenerJornadaConDetalle(c.env, s.jornadaId)
  if (!j) throw sinJornada()
  const e = await contarEntregasDelOperador(c.env, j.id, s.usuarioId)
  return c.json({
    jornada: { id: j.id, fecha: j.fecha, hora_inicio: j.horaInicio, hora_fin: j.horaFin, estado: j.estado },
    punto: { nombre: j.puntoNombre, entidad: j.puntoEntidad, municipio: j.puntoMunicipio },
    apoyo: { nombre: j.apoyoNombre, cantidad_por_persona: j.cantidadPorPersona, unidad: j.apoyoUnidad },
    tope_amarillos: j.topeAmarillos,
    amarillos_usados: e.amarillos,
    entregas_hoy: e.total,
    compatibilidad_version: j.compatibilidadVersion
  })
})

/** Historial guardado como JSON; si no es un arreglo, vacío. */
const historialDe = (json: string): unknown[] => {
  try {
    const v: unknown = JSON.parse(json)
    return Array.isArray(v) ? v : []
  } catch {
    return []
  }
}

operador.get('/jornada/lista', requireSesionOperador, async (c) => {
  const s = sesionActual(c)
  c.header('Cache-Control', 'no-store')
  if (!s.jornadaId) throw sinJornada()
  const j = await obtenerJornadaConDetalle(c.env, s.jornadaId)
  const lista = j ? await obtenerListaDeJornada(c.env, j.id) : null
  if (!j || !lista) throw sinJornada()
  return c.json({
    jornada_id: j.id,
    clave_lista: lista.claveLista,
    version_compatibilidad: j.compatibilidadVersion,
    entradas: lista.entradas.map((e) => ({
      clave: e.clave,
      nombre_enmascarado: e.nombreEnmascarado,
      documento_enmascarado: e.documentoEnmascarado,
      historial: historialDe(e.historial)
    }))
  })
})

operador.get('/compatibilidad', requireSesionOperador, async (c) => {
  const s = sesionActual(c)
  c.header('Cache-Control', 'no-store')
  if (!s.jornadaId) throw sinJornada()
  const k = await obtenerCompatibilidadDeJornada(c.env, s.jornadaId)
  if (!k) throw sinJornada()
  return c.json({
    version: k.version,
    huella: k.huella,
    apoyos: k.apoyos,
    reglas: k.reglas.map((r) => ({ ya_recibio: r.yaRecibio, va_a_recibir: r.vaARecibir, resultado: r.resultado }))
  })
})

operador.post('/sesion/cerrar', requireSesionOperador, async (c) => {
  const s = sesionActual(c)
  await revocarSesiones(c.env, [s.sesionId])
  return c.body(null, 204)
})
