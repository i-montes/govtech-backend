import { Hono } from 'hono'
import { cors } from 'hono/cors'
import type { AppEnv } from './types.ts'
import { errorHandler } from './lib/errors.ts'
import { conToken, excluidaDeLimiteIp, rateLimitIp } from './middleware/rate-limit.ts'
import { admin } from './routes/admin.ts'
import { cuenta } from './routes/cuenta.ts'
import { registro } from './routes/registro.ts'

export { CuotaToken } from './durable/cuota-token.ts'

const app = new Hono<AppEnv>()

app.use('/v1/*', cors())
app.use('/public/*', cors())

app.get('/health', (c) => c.json({ servicio: 'Verídia', ok: true }))

// Capa 1 (IP) antes que cualquier otra cosa; el resto de la cadena va en cada ruta con `conToken`.
app.use('/v1/*', (c, next) => (excluidaDeLimiteIp(c.req.path) ? next() : rateLimitIp(c, next)))
app.use('/admin/*', rateLimitIp)

app.route('/v1/registro', registro)
app.route('/v1/cuenta', cuenta)
app.route('/admin', admin)

// Sonda mínima del scope `interno` hasta que la Fase B agregue rutas que lo exijan.
app.get('/v1/interno/ping', ...conToken('interno'), (c) => c.json({ ok: true }))

app.notFound((c) =>
  c.json({ error: { codigo: 'no_encontrado', mensaje: 'Recurso no encontrado.' } }, 404)
)
app.onError(errorHandler)

export default app
