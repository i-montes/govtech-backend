import { Hono } from 'hono'
import { cors } from 'hono/cors'
import type { AppEnv } from './types.ts'
import { errorHandler, resumenError } from './lib/errors.ts'
import { excluidaDeLimiteIp, limiteEstricto, rateLimitIp } from './middleware/rate-limit.ts'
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
import { operador } from './routes/operador.ts'
import { corsSesion, sinCache } from './routes/login-comun.ts'
import { panel } from './routes/panel.ts'
import { publico } from './routes/public.ts'
import { registro } from './routes/registro.ts'
import { reportesRouter } from './routes/reportes.ts'
import { transparencia } from './routes/transparencia.ts'
import { semaforoRouter } from './routes/semaforo.ts'
import { LIMITE_DIARIO, seguimientoRouter } from './routes/seguimiento.ts'
import { whatsappRouter } from './routes/whatsapp.ts'
import { twilioRouter } from './routes/twilio.ts'
import { confirmacionesRouter, notificacionesRouter } from './routes/notificaciones.ts'
import { procesarAvisos } from './services/avisos.ts'
import { procesarBienvenidas } from './services/bienvenida.ts'
import { autorizado } from './services/whatsapp-twilio.ts'
import { correrSeguimiento } from './workers/seguimiento.ts'
import { purgarContadoresVencidos } from './db/operador.ts'
import { publicarAlertasDemo } from './services/alertas-demo.ts'
import { asegurarDemo } from './services/demo-operador.ts'

export { CuotaToken } from './durable/cuota-token.ts'
export { LimiteEstricto } from './durable/limite-estricto.ts'

const app = new Hono<AppEnv>()

// CORS primero: envuelve al resto, así también un HIT de la caché KV lleva sus headers.
const corsApi = cors({
  exposeHeaders: ['X-RateLimit-Limit', 'X-RateLimit-Remaining', 'X-RateLimit-Reset', 'Retry-After']
})
app.use('/v1/*', corsApi)
app.use('/public/*', corsApi)

app.get('/health', (c) => c.json({ servicio: 'Verídia', ok: true }))

// `/operador` nunca se guarda en caché, tampoco sus errores (401 `sesion_invalida`, 400, 429): este
// middleware va antes que el límite por IP y pone el header después, sobre la respuesta final.
app.use('/operador/*', corsSesion)
app.use('/panel/*', corsSesion)
app.use('/operador/*', sinCache)
app.use('/panel/*', sinCache)

// Capa 1 (IP) antes que cualquier otra cosa; el resto de la cadena va en cada ruta con `conToken`.
app.use('/v1/*', (c, next) => (excluidaDeLimiteIp(c.req.path) ? next() : rateLimitIp(c, next)))
app.use('/admin/*', rateLimitIp)
// Antes de la autenticación: frena también los intentos de adivinar ADMIN_TOKEN.
app.use(
  '/admin/*',
  limiteEstricto({ capa: 'admin', limite: 30, codigo: 'limite_admin', mensaje: 'Demasiadas solicitudes de administración. Intenta de nuevo en un minuto.' })
)
app.use('/public/*', rateLimitIp)
app.use('/operador/*', rateLimitIp)
app.use('/panel/*', rateLimitIp)
// Rutas internas (Fase B), montadas en la raíz. `/x/*` también cubre `/x`. No va un `rateLimitIp`
// global en `/*`: contaría dos veces `/v1`.
// `/webhook/*` también: público, sin token (lo autentica la firma de Meta), salvo las llamadas de Twilio con su
// Basic válido: llegan en ráfagas desde pocas IPs (un estado por mensaje enviado, y cada llamada va dos veces por el
// desafío 401) y Twilio no reintenta un 429, así que se perderían respuestas y estados.
for (const ruta of ['/import', '/beneficiarios', '/entregas', '/semaforo', '/alertas', '/reportes', '/seguimiento',
  '/negocios', '/elegibilidad', '/verificaciones', '/auditorias', '/consentimientos', '/notificaciones', '/confirmaciones']) {
  app.use(`${ruta}/*`, rateLimitIp)
}
app.use('/webhook/*', (c, next) =>
  c.req.path.startsWith('/webhook/twilio') && autorizado(c.env.TWILIO_WEBHOOK_CLAVE, c.req.header('authorization'))
    ? next()
    : rateLimitIp(c, next)
)

app.route('/v1/registro', registro)
app.route('/v1/cuenta', cuenta)
app.route('/admin', admin)
// Diseño parte 2 (observatorio): antes de `/public`; hereda su CORS y su límite por IP.
app.route('/public/transparencia', transparencia)
app.route('/public', publico)
app.route('/operador', operador)
app.route('/panel', panel)
app.route('/', docs)
app.route('/', datos)
app.route('/import', importRouter)
app.route('/beneficiarios', beneficiariosRouter)
app.route('/entregas', entregasRouter)
app.route('/semaforo', semaforoRouter)
app.route('/alertas', alertasRouter)
app.route('/reportes', reportesRouter)
app.route('/webhook/whatsapp', whatsappRouter)
app.route('/webhook/twilio', twilioRouter)
app.route('/notificaciones', notificacionesRouter)
app.route('/confirmaciones', confirmacionesRouter)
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

/** Cron de los workers de seguimiento (cloudflare.config.ts). El otro cron es el del operador. */
const CRON_SEGUIMIENTO = '0 10 * * *'
/** Avisos y recordatorios de WhatsApp que ya tocan. */
const CRON_AVISOS = '*/15 * * * *'

/**
 * Dos crons diarios:
 * - 10:00 UTC (5:00 a. m. de Colombia): workers de seguimiento (contratos, documentos y facturas de SECOP) y, al
 *   final, el agente Verídia (contrasta con fuentes oficiales; cada ciudad a lo sumo una vez por semana);
 * - 05:05 UTC (00:05 de Colombia): deja lista la jornada de ejemplo de hoy, publica las alertas de la demo
 *   (sólo ayudas sintéticas) y borra los contadores de solicitud
 *   vencidos (en KV los borraba el TTL; en D1 hay que hacerlo).
 */
function scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): void {
  if (controller.cron === CRON_AVISOS) {
    ctx.waitUntil(
      procesarAvisos(env)
        .then(() => procesarBienvenidas(env))
        .then(() => undefined)
        .catch((err) => console.error('cron avisos', resumenError(err)))
    )
    return
  }
  if (controller.cron === CRON_SEGUIMIENTO) {
    ctx.waitUntil(
      correrSeguimiento(env, ['contratos', 'documentos', 'facturas', 'veridia'], { limite: LIMITE_DIARIO })
        .then(() => undefined)
        .catch((err) => console.error('cron seguimiento', resumenError(err)))
    )
    return
  }
  const ahoraMs = Date.now()
  ctx.waitUntil(
    asegurarDemo(env, ahoraMs)
      .then(() => publicarAlertasDemo(env.DB))
      .then(() => undefined)
      .catch((err) => console.error('cron demo', resumenError(err)))
  )
  ctx.waitUntil(
    purgarContadoresVencidos(env, new Date(ahoraMs).toISOString()).catch((err) =>
      console.error('cron contadores', resumenError(err))
    )
  )
}

export default { fetch: app.fetch, scheduled }

export { app }
