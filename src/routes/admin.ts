import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { activarConsumidor, crearConsumidorActivo, idsTokensDeConsumidor } from '../db/queries.ts'
import { sha256Hex, timingSafeEqual } from '../lib/crypto.ts'
import { ApiError } from '../lib/errors.ts'
import { adminTokenSchema, alFallar } from '../lib/validators.ts'
import { tokenInvalido } from '../middleware/auth.ts'
import { AVISO_TOKEN } from '../services/registro.ts'
import { emitirToken, type Scope } from '../services/tokens.ts'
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
