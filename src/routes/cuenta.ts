import { Hono } from 'hono'
import { listarTokensActivos, obtenerCuenta, obtenerToken } from '../db/queries.ts'
import { tokenInvalido } from '../middleware/auth.ts'
import { conToken, cuotaDe } from '../middleware/rate-limit.ts'
import { AVISO_TOKEN } from '../services/registro.ts'
import { emitirToken, revocarToken } from '../services/tokens.ts'
import type { AppEnv } from '../types.ts'

export const cuenta = new Hono<AppEnv>()

cuenta.use('*', ...conToken('publico'))

cuenta.get('/', async (c) => {
  const { id } = c.get('consumidor')!
  const datos = await obtenerCuenta(c.env, id)
  if (!datos) throw tokenInvalido()
  const tokens = await listarTokensActivos(c.env, id)
  return c.json({ ...datos, tokens })
})

/** Emite el reemplazo y luego revoca el actual; si otra petición ya lo revocó, anula el nuevo. */
cuenta.post('/tokens/rotar', async (c) => {
  const tokenId = c.get('tokenId')!
  const { id, scopes } = c.get('consumidor')!
  const actual = await obtenerToken(c.env, tokenId)
  if (!actual || actual.consumidorId !== id) throw tokenInvalido()

  const nuevo = await emitirToken(c.env, id, scopes, actual.nombre ?? undefined)
  if (!(await revocarToken(c.env, tokenId))) {
    await revocarToken(c.env, nuevo.tokenId)
    throw tokenInvalido()
  }
  c.header('Cache-Control', 'no-store')
  return c.json({ token: nuevo.token, aviso: AVISO_TOKEN }, 200)
})

/** Uso diario del token actual (hasta 7 días atrás), leído del Durable Object de cuota. */
cuenta.get('/uso', async (c) => {
  const dias = await cuotaDe(c, c.get('tokenId')!).uso()
  return c.json({ dias })
})
