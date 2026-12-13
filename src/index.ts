import { Hono } from 'hono'
import { cors } from 'hono/cors'
import type { AppEnv } from './types.ts'
import { errorHandler } from './lib/errors.ts'
import { excluidaDeLimiteIp, rateLimitIp } from './middleware/rate-limit.ts'
import { admin } from './routes/admin.ts'
import {
  auditoriasRouter,
  consentimientosRouter,
  elegibilidadRouter,
  negociosRouter,
  verificacionesRouter
} from './routes/administracion.ts'
import { alertasRouter } from './routes/alertas.ts'
import { beneficiariosRouter } from './routes/beneficiarios.ts'
import { cuenta } from './routes/cuenta.ts'
import { datos } from './routes/datos.ts'
import { docs } from './routes/docs.ts'
import { entregasRouter } from './routes/entregas.ts'
import { importRouter } from './routes/import.ts'
import { publico } from './routes/public.ts'
import { registro } from './routes/registro.ts'
import { reportesRouter } from './routes/reportes.ts'
import { semaforoRouter } from './routes/semaforo.ts'
import { LIMITE_DIARIO, seguimientoRouter } from './routes/seguimiento.ts'
import { whatsappRouter } from './routes/whatsapp.ts'
import { correrSeguimiento } from './workers/seguimiento.ts'

export { CuotaToken } from './durable/cuota-token.ts'

const app = new Hono<AppEnv>()

// CORS primero: envuelve al resto, así también un HIT de la caché KV lleva sus headers.
const corsApi = cors({
  exposeHeaders: ['X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset', 'Retry-After']
})
app.use('/v1/*', corsApi)
app.use('/public/*', corsApi)

app.get('/health', (c) => c.json({ servicio: 'Verídia', ok: true }))

// Capa 1 (IP) antes que cualquier otra cosa; el resto de la cadena va en cada ruta con `conToken`.
app.use('/v1/*', (c, next) => (excluidaDeLimiteIp(c.req.path) ? next() : rateLimitIp(c, next)))
app.use('/admin/*', rateLimitIp)
app.use('/public/*', rateLimitIp)
// Rutas internas (Fase B), montadas en la raíz. `/x/*` también cubre `/x`. No va un `rateLimitIp`
// global en `/*`: contaría dos veces `/v1`.
// `/webhook/*` también: público, sin token (lo autentica la firma de Meta).
for (const ruta of ['/import', '/beneficiarios', '/entregas', '/semaforo', '/alertas', '/reportes', '/webhook', '/seguimiento',
  '/negocios', '/elegibilidad', '/verificaciones', '/auditorias', '/consentimientos']) {
  app.use(`${ruta}/*`, rateLimitIp)
}

app.route('/v1/registro', registro)
app.route('/v1/cuenta', cuenta)
app.route('/admin', admin)
app.route('/public', publico)
app.route('/', docs)
app.route('/', datos)
app.route('/import', importRouter)
app.route('/beneficiarios', beneficiariosRouter)
app.route('/entregas', entregasRouter)
app.route('/semaforo', semaforoRouter)
app.route('/alertas', alertasRouter)
app.route('/reportes', reportesRouter)
app.route('/webhook/whatsapp', whatsappRouter)
app.route('/seguimiento', seguimientoRouter)
app.route('/negocios', negociosRouter)
app.route('/elegibilidad', elegibilidadRouter)
app.route('/verificaciones', verificacionesRouter)
app.route('/auditorias', auditoriasRouter)
app.route('/consentimientos', consentimientosRouter)

app.notFound((c) =>
  c.json({ error: { codigo: 'no_encontrado', mensaje: 'Recurso no encontrado.' } }, 404)
)
app.onError(errorHandler)

/** `fetch` es la app; `scheduled` corre los workers de seguimiento (cron diario en cloudflare.config.ts). */
export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(correrSeguimiento(env, ['contratos', 'documentos', 'facturas'], { limite: LIMITE_DIARIO }).then(() => undefined))
  }
} satisfies ExportedHandler<Env>

export { app }
