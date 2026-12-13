import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { ApiError } from '../lib/errors.ts'
import { datosInvalidos, errorDeLogin, limiteSesion, origenDe } from './login-comun.ts'
import {
  contarEntregasDelOperador,
  obtenerCompatibilidadDeJornada,
  obtenerJornadaConDetalle,
  obtenerListaDeJornada,
  obtenerUsuarioConEntidad
} from '../db/operador.ts'
import { requireSesionOperador, sesionInvalida } from '../middleware/sesion.ts'
import {
  registrarAccesoDiferido,
  revocarSesiones,
  solicitarCodigo,
  verificarCodigo,
  type SesionValida
} from '../services/acceso-operador.ts'
import { historialPublico } from '../services/sesion-token.ts'
import type { AppEnv } from '../types.ts'

export const operador = new Hono<AppEnv>()

operador.onError(errorDeLogin)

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

const FALLO = { codigo: 'codigo_invalido', mensaje: 'Datos o código incorrectos.' }

operador.post('/sesion/codigo', zValidator('json', codigoSchema, datosInvalidos), limiteSesion, async (c) => {
  const origen = await origenDe(c)
  const r = await solicitarCodigo(c.env, c.executionCtx, c.req.valid('json'), origen)
  return c.json(r, 202)
})

operador.post('/sesion/verificar', zValidator('json', verificarSchema, datosInvalidos), limiteSesion, async (c) => {
  const origen = await origenDe(c)
  const r = await verificarCodigo(c.env, c.req.valid('json'), Date.now(), { ctx: c.executionCtx, origen })
  if (r.tipo === 'fallo') return c.json({ error: FALLO, intentos_restantes: r.intentos_restantes }, 401)
  if (r.tipo === 'pendiente') return c.json({ estado: 'pendiente_aprobacion' }, 202)
  const { tipo: _, ...sesion } = r
  return c.json(sesion, 200)
})

// Rutas con sesión (`vso_…`).
const sesionActual = (c: { get(k: 'operador'): SesionValida | undefined }): SesionValida => {
  const s = c.get('operador')
  if (!s) throw sesionInvalida()
  return s
}

const sinJornada = () => new ApiError(404, 'sin_jornada', 'No tienes una jornada asignada.')

operador.get('/sesion', requireSesionOperador, async (c) => {
  const s = sesionActual(c)
  const u = await obtenerUsuarioConEntidad(c.env, s.usuarioId)
  if (!u) throw sesionInvalida()
  return c.json({ usuario: { nombre: u.nombre, entidad: u.entidad }, expira_en: s.expiraEn, jornada_id: s.jornadaId })
})

operador.get('/jornada', requireSesionOperador, async (c) => {
  const s = sesionActual(c)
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

operador.get('/jornada/lista', requireSesionOperador, async (c) => {
  const s = sesionActual(c)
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
      historial: historialPublico(e.historial)
    }))
  })
})

operador.get('/compatibilidad', requireSesionOperador, async (c) => {
  const s = sesionActual(c)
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
  registrarAccesoDiferido(c.env, c.executionCtx, 'cierre', s.usuarioId, await origenDe(c))
  return c.body(null, 204)
})
