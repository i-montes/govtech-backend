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
  aprobarDispositivoYDesactivarOtros,
  rechazarDispositivoPendiente,
  desactivarUsuario,
  idsSesionesVivasDeUsuario,
  listarDispositivosPorEstado,
  obtenerDispositivoPorId,
  obtenerUsuario
} from '../db/operador.ts'
import { existeEntidad, insertarCuentaPanel } from '../db/panel.ts'
import { exigirSecreto, hmacHex, sha256Hex, timingSafeEqual } from '../lib/crypto.ts'
import { ApiError } from '../lib/errors.ts'
import { adminTokenSchema, alFallar, correo } from '../lib/validators.ts'
import { tokenInvalido } from '../middleware/auth.ts'
import { revocarSesiones } from '../services/acceso-operador.ts'
import { revocarSesionesPanelDeUsuario } from '../services/acceso-panel.ts'
import { asegurarDemo } from '../services/demo-operador.ts'
import { idProtegido } from '../services/identity.ts'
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
 * Aprueba un dispositivo `pendiente`, desactiva los demás aprobados del usuario (ambos en un batch)
 * y revoca las sesiones vivas de esos otros dispositivos, con la marca `rses:` en KV, para que el
 * cambio rija en la petición siguiente. Las sesiones se leen DESPUÉS del batch: antes, el
 * dispositivo viejo seguía `aprobado` y podía abrir una sesión que no quedaría en la lista.
 *
 * Reintentable: si el dispositivo ya está `aprobado` (p. ej. falló `revocarSesiones` tras el batch)
 * responde 409, pero antes repite la desactivación de los otros y la revocación de sus sesiones,
 * que son idempotentes. Así un reintento termina el trabajo que quedó a medias.
 */
admin.post('/dispositivos/:id/aprobar', async (c) => {
  const d = await dispositivoOError(c.env, c.req.param('id'))
  if (d.estado !== 'pendiente' && d.estado !== 'aprobado') throw dispositivoNoPendiente()
  const aprobadoAhora = await aprobarDispositivoYDesactivarOtros(c.env, d, new Date().toISOString())
  const ids = await idsSesionesVivasDeUsuario(c.env, d.usuarioId, d.id)
  await revocarSesiones(c.env, ids)
  if (!aprobadoAhora) throw dispositivoNoPendiente()
  return c.json({ id: d.id, estado: 'aprobado', sesiones_revocadas: ids.length })
})

admin.post('/dispositivos/:id/rechazar', async (c) => {
  const d = await dispositivoOError(c.env, c.req.param('id'))
  if (d.estado !== 'pendiente') throw dispositivoNoPendiente()
  if (!(await rechazarDispositivoPendiente(c.env, d.id))) throw dispositivoNoPendiente()
  return c.json({ id: d.id, estado: 'rechazado' })
})

/** Desactiva al usuario y revoca todas sus sesiones vivas con efecto inmediato. */
admin.post('/usuarios/:id/desactivar', async (c) => {
  const id = c.req.param('id')
  if (!ID_OPERADOR.test(id) || !(await obtenerUsuario(c.env, id))) throw usuarioNoEncontrado()
  await desactivarUsuario(c.env, id)
  const ids = await idsSesionesVivasDeUsuario(c.env, id)
  await revocarSesiones(c.env, ids)
  const panel = await revocarSesionesPanelDeUsuario(c.env, id)
  return c.json({ id, estado: 'desactivado', sesiones_revocadas: ids.length + panel })
})

// ------------------------------------------------------------ alta provisional de cuentas del panel

const fechaValida = (f: string) => {
  const d = new Date(`${f}T00:00:00.000Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === f
}

const cuentaPanelSchema = z
  .object({
    nombre: z.string().trim().min(1).max(200),
    correo,
    rol: z.enum(['funcionario', 'veeduria']),
    entidad_id: z.string().regex(ID_OPERADOR).optional(),
    telefono: z.string().regex(/^\+[1-9]\d{7,14}$/),
    tipo_documento: z.enum(['CC', 'PPT', 'PA']),
    numero: z.string(),
    fecha_expedicion: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(fechaValida)
  })
  .refine((d) => (d.tipo_documento === 'CC' ? /^\d{3,20}$/ : /^[A-Za-z0-9]{3,20}$/).test(d.numero))
  .refine((d) => d.rol !== 'funcionario' || d.entidad_id !== undefined)

/**
 * Crea una cuenta real (`es_demo = 0`) del panel: `funcionario` con su entidad o `veeduria`.
 * Provisional, hasta que el panel permita altas. Un correo, teléfono o documento ya usados dan 409.
 */
admin.post('/panel/cuentas', zValidator('json', cuentaPanelSchema, alFallar()), async (c) => {
  const d = c.req.valid('json')
  const entidadId = d.rol === 'funcionario' ? (d.entidad_id as string) : null
  if (entidadId !== null && !(await existeEntidad(c.env, entidadId))) {
    throw new ApiError(404, 'entidad_no_encontrada', 'No existe una entidad con ese identificador.')
  }
  const secreto = exigirSecreto(c.env.HMAC_SECRET)
  const documentoHash = await idProtegido(c.env, d.tipo_documento, d.numero)
  const id = `usr_${crypto.randomUUID()}`
  const creada = await insertarCuentaPanel(c.env, {
    id,
    rol: d.rol,
    entidadId,
    nombre: d.nombre,
    correo: d.correo,
    telefono: d.telefono,
    documentoHash,
    tipoDocumento: d.tipo_documento,
    fechaExpedicionHash: await hmacHex(secreto, `fexp:${documentoHash}:${d.fecha_expedicion}`),
    esDemo: 0,
    creadoEn: new Date().toISOString()
  })
  if (!creada) throw new ApiError(409, 'cuenta_existente', 'Ya existe una cuenta con ese correo, teléfono o documento.')
  c.header('Cache-Control', 'no-store')
  return c.json({ id }, 201)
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
