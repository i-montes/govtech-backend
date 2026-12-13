import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import {
  activarConsumidor,
  crearConsumidorActivo,
  fijarEstadoConsumidor,
  idsTokensDeConsumidor,
  listarTokensDeConsumidor,
  obtenerConsumidor,
  obtenerConsumidorPorCorreo,
  obtenerToken,
  tokenMasReciente
} from '../db/queries.ts'
import {
  desactivarOtrosDispositivosAprobados,
  desactivarUsuario,
  idsSesionesVivasDeUsuario,
  listarDispositivosPorEstado,
  obtenerDispositivoPorId,
  obtenerUsuario,
  resolverDispositivoPendiente
} from '../db/operador.ts'
import { sha256Hex, timingSafeEqual } from '../lib/crypto.ts'
import { ApiError } from '../lib/errors.ts'
import { adminTokenSchema, alFallar, correo } from '../lib/validators.ts'
import { tokenInvalido } from '../middleware/auth.ts'
import { revocarSesiones } from '../services/acceso-operador.ts'
import { asegurarDemo } from '../services/demo-operador.ts'
import { AVISO_TOKEN } from '../services/registro.ts'
import {
  emitirToken,
  filtrarScopes,
  invalidarTokensDeConsumidor,
  revocarToken,
  revocarTokensDeConsumidor,
  type Scope
} from '../services/tokens.ts'
import type { AppEnv } from '../types.ts'

export const admin = new Hono<AppEnv>()

admin.use('*', async (c, next) => {
  const esperado = c.env.ADMIN_TOKEN
  if (!esperado) throw tokenInvalido()
  // Se comparan los sha256 para que el largo del header no influya en el tiempo.
  const [a, b] = await Promise.all([
    sha256Hex(c.req.header('authorization') ?? ''),
    sha256Hex(`Bearer ${esperado}`)
  ])
  if (!timingSafeEqual(a, b)) throw tokenInvalido()
  await next()
})

/** Siembra (idempotente) los datos de ejemplo del operador para hoy, hora de Colombia. */
admin.post('/demo/sembrar', async (c) => {
  const { jornadaId, creadas } = await asegurarDemo(c.env, Date.now())
  return c.json({ jornada_id: jornadaId, creadas })
})

/** Alta de funcionarios: consumidor `activo` y token con los scopes pedidos. */
admin.post('/tokens', zValidator('json', adminTokenSchema, alFallar()), async (c) => {
  const d = c.req.valid('json')
  const consumidor = await crearConsumidorActivo(c.env, {
    idNuevo: `cons_${crypto.randomUUID()}`,
    nombre: d.nombre,
    correo: d.correo,
    organizacion: d.organizacion
  })
  if (!consumidor) throw new Error('admin: el consumidor no quedó creado')
  if (consumidor.estado === 'suspendido') {
    throw new ApiError(409, 'consumidor_suspendido', 'El consumidor está suspendido.')
  }
  if (consumidor.estado === 'pendiente' && (await activarConsumidor(c.env, consumidor.id))) {
    const ids = await idsTokensDeConsumidor(c.env, consumidor.id)
    await Promise.all(ids.map((id) => c.env.CACHE.delete(`tok:${id}`)))
  }
  const { token, tokenId } = await emitirToken(c.env, consumidor.id, d.scopes as Scope[], d.nombre)
  c.header('Cache-Control', 'no-store')
  return c.json(
    { token, token_id: tokenId, consumidor_id: consumidor.id, aviso: AVISO_TOKEN },
    201
  )
})

// ------------------------------------------------------------ aprobación provisional de dispositivos

const dispositivoNoEncontrado = () =>
  new ApiError(404, 'dispositivo_no_encontrado', 'No existe un dispositivo con ese identificador.')
const dispositivoNoPendiente = () =>
  new ApiError(409, 'dispositivo_no_pendiente', 'El dispositivo no está pendiente de aprobación.')
const usuarioNoEncontrado = () =>
  new ApiError(404, 'usuario_no_encontrado', 'No existe un usuario con ese identificador.')

const ID_OPERADOR = /^[A-Za-z0-9_-]{1,64}$/

async function dispositivoOError(env: Env, id: string) {
  const d = ID_OPERADOR.test(id) ? await obtenerDispositivoPorId(env, id) : null
  if (!d) throw dispositivoNoEncontrado()
  return d
}

/** Dispositivos por estado (por defecto `pendiente`), sin la huella. */
admin.get(
  '/dispositivos',
  zValidator('query', z.object({ estado: z.enum(['pendiente', 'aprobado', 'rechazado', 'desactivado']).default('pendiente') }), alFallar()),
  async (c) => {
    const filas = await listarDispositivosPorEstado(c.env, c.req.valid('query').estado)
    c.header('Cache-Control', 'no-store')
    return c.json(
      filas.map((f) => ({
        id: f.id,
        usuario: { id: f.usuarioId, nombre: f.usuarioNombre, entidad: f.entidadNombre },
        estado: f.estado,
        creado_en: f.creadoEn
      }))
    )
  }
)

/**
 * Aprueba un dispositivo `pendiente`, desactiva los demás aprobados del usuario y revoca sus
 * sesiones vivas (marca `rses:` en KV incluida) para que el cambio rija en la petición siguiente.
 */
admin.post('/dispositivos/:id/aprobar', async (c) => {
  const d = await dispositivoOError(c.env, c.req.param('id'))
  if (d.estado !== 'pendiente') throw dispositivoNoPendiente()
  // Primero las sesiones vivas: tras aprobar, la sesión de un dispositivo viejo no debe seguir sirviendo.
  const ids = await idsSesionesVivasDeUsuario(c.env, d.usuarioId)
  if (!(await resolverDispositivoPendiente(c.env, d.id, 'aprobado', new Date().toISOString()))) {
    throw dispositivoNoPendiente()
  }
  await desactivarOtrosDispositivosAprobados(c.env, d.usuarioId, d.id)
  await revocarSesiones(c.env, ids)
  return c.json({ id: d.id, estado: 'aprobado', sesiones_revocadas: ids.length })
})

admin.post('/dispositivos/:id/rechazar', async (c) => {
  const d = await dispositivoOError(c.env, c.req.param('id'))
  if (d.estado !== 'pendiente') throw dispositivoNoPendiente()
  if (!(await resolverDispositivoPendiente(c.env, d.id, 'rechazado', new Date().toISOString()))) {
    throw dispositivoNoPendiente()
  }
  return c.json({ id: d.id, estado: 'rechazado' })
})

/** Desactiva al usuario y revoca todas sus sesiones vivas con efecto inmediato. */
admin.post('/usuarios/:id/desactivar', async (c) => {
  const id = c.req.param('id')
  if (!ID_OPERADOR.test(id) || !(await obtenerUsuario(c.env, id))) throw usuarioNoEncontrado()
  await desactivarUsuario(c.env, id)
  const ids = await idsSesionesVivasDeUsuario(c.env, id)
  await revocarSesiones(c.env, ids)
  return c.json({ id, estado: 'desactivado', sesiones_revocadas: ids.length })
})

// ------------------------------------------------------------ revocación y recuperación

const consumidorNoEncontrado = () =>
  new ApiError(404, 'consumidor_no_encontrado', 'No existe un consumidor con ese identificador o correo.')
const tokenNoEncontrado = () =>
  new ApiError(404, 'token_no_encontrado', 'No existe un token con ese identificador.')

async function consumidorOError(env: Env, id: string) {
  const consumidor = await obtenerConsumidor(env, id)
  if (!consumidor) throw consumidorNoEncontrado()
  return consumidor
}

/** Busca un consumidor por correo (normalizado como en el registro). Nunca devuelve hashes. */
admin.get(
  '/consumidores',
  zValidator('query', z.object({ correo }), alFallar()),
  async (c) => {
    const consumidor = await obtenerConsumidorPorCorreo(c.env, c.req.valid('query').correo)
    if (!consumidor) throw consumidorNoEncontrado()
    const tokens = await listarTokensDeConsumidor(c.env, consumidor.id)
    c.header('Cache-Control', 'no-store')
    return c.json({ id: consumidor.id, estado: consumidor.estado, tokens })
  }
)

/** Revoca un token: lápida `rev:`, `revocado_en` en D1 y borrado de `tok:`. Idempotente. */
admin.post('/tokens/:id/revocar', async (c) => {
  const id = c.req.param('id')
  if (!/^[a-z0-9]{16}$/.test(id) || !(await obtenerToken(c.env, id))) throw tokenNoEncontrado()
  await revocarToken(c.env, id)
  return c.json({ revocado: true })
})

/** Suspende: estado `suspendido`, revoca todos sus tokens e invalida su caché `tok:`. */
admin.post('/consumidores/:id/suspender', async (c) => {
  const { id } = await consumidorOError(c.env, c.req.param('id'))
  await fijarEstadoConsumidor(c.env, id, 'suspendido')
  const revocados = await revocarTokensDeConsumidor(c.env, id)
  await invalidarTokensDeConsumidor(c.env, id)
  return c.json({ id, estado: 'suspendido', tokens_revocados: revocados })
})

/** Reactiva: estado `activo`. Los tokens revocados siguen revocados; para uno nuevo, `reemitir`. */
admin.post('/consumidores/:id/reactivar', async (c) => {
  const { id } = await consumidorOError(c.env, c.req.param('id'))
  await fijarEstadoConsumidor(c.env, id, 'activo')
  await invalidarTokensDeConsumidor(c.env, id)
  return c.json({ id, estado: 'activo' })
})

/**
 * Recuperación de cuenta: revoca todos los tokens y emite uno nuevo con los scopes del más
 * reciente (por defecto `["publico"]`). Un consumidor `pendiente` queda activo, como en
 * `POST /admin/tokens`; uno `suspendido` da 409 (primero `reactivar`).
 */
admin.post('/consumidores/:id/reemitir', async (c) => {
  const consumidor = await consumidorOError(c.env, c.req.param('id'))
  if (consumidor.estado === 'suspendido') {
    throw new ApiError(409, 'consumidor_suspendido', 'El consumidor está suspendido.')
  }
  const previo = await tokenMasReciente(c.env, consumidor.id)
  const scopes = (previo && filtrarScopes(previo.scopes)) || (['publico'] as Scope[])
  await revocarTokensDeConsumidor(c.env, consumidor.id)
  if (consumidor.estado === 'pendiente') {
    await activarConsumidor(c.env, consumidor.id)
    await invalidarTokensDeConsumidor(c.env, consumidor.id)
  }
  const nombre = previo?.nombre ?? undefined
  const { token, tokenId } = await emitirToken(c.env, consumidor.id, scopes, nombre)
  c.header('Cache-Control', 'no-store')
  return c.json({ token, token_id: tokenId, consumidor_id: consumidor.id, aviso: AVISO_TOKEN })
})
