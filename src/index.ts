import { Hono } from 'hono'
import { cors } from 'hono/cors'
import type { AppEnv } from './types.ts'
import { errorHandler } from './lib/errors.ts'

export { CuotaToken } from './durable/cuota-token.ts'

const app = new Hono<AppEnv>()

app.use('/v1/*', cors())
app.use('/public/*', cors())

app.get('/health', (c) => c.json({ servicio: 'Verídia', ok: true }))

app.notFound((c) =>
  c.json({ error: { codigo: 'no_encontrado', mensaje: 'Recurso no encontrado.' } }, 404)
)
app.onError(errorHandler)

export default app
