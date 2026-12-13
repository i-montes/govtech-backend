import { Hono } from 'hono'
import { ApiError, resumenError } from '../lib/errors.ts'
import { leerCuerpo } from '../services/importar.ts'
import { actualizarEstado, autorizado, leerEntrante, procesarWebhookTwilio } from '../services/whatsapp-twilio.ts'
import type { AppEnv } from '../types.ts'

/**
 * Webhooks de Twilio (WhatsApp). Se autentican con HTTP Basic `twilio:<TWILIO_WEBHOOK_CLAVE>`, que va en la URL
 * configurada en Twilio. Responden de inmediato con TwiML vacío; el trabajo sigue en `waitUntil`.
 *
 * Twilio no manda las credenciales de la URL de entrada: primero llama sin `Authorization` y sólo las envía si la
 * respuesta es 401 con `WWW-Authenticate` (https://www.twilio.com/docs/usage/security#http-authentication). Sin ese
 * header, ningún mensaje ni estado llegaría.
 */
export const twilioRouter = new Hono<AppEnv>()

const MAX_CUERPO = 64 * 1024
const TWIML_VACIO = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>'
export const DESAFIO_BASIC = { 'WWW-Authenticate': 'Basic realm="twilio"' }

async function formulario(c: { req: { raw: Request; header: (n: string) => string | undefined }; env: Env }) {
  if (!autorizado(c.env.TWILIO_WEBHOOK_CLAVE, c.req.header('authorization'))) {
    throw new ApiError(401, 'no_autorizado', 'Credenciales ausentes o inválidas.', DESAFIO_BASIC)
  }
  const cuerpo = await leerCuerpo(c.req.raw, MAX_CUERPO)
  return new URLSearchParams(new TextDecoder().decode(cuerpo))
}

/** Mensajes entrantes: respuestas a avisos, consulta de ayudas, BAJA y reportes. */
twilioRouter.post('/', async (c) => {
  const f = await formulario(c)
  const m = leerEntrante(f)
  if (m) {
    c.executionCtx.waitUntil(
      procesarWebhookTwilio(c.env, m).catch((err) => console.error('twilio: el procesamiento falló', resumenError(err)))
    )
  }
  return c.body(TWIML_VACIO, 200, { 'content-type': 'text/xml' })
})

/** Estado de los mensajes enviados (enviado, entregado, leído, fallido). */
twilioRouter.post('/estado', async (c) => {
  const f = await formulario(c)
  c.executionCtx.waitUntil(actualizarEstado(c.env, f).then(() => undefined).catch((err) => console.error('twilio: estado', resumenError(err))))
  return c.body(null, 204)
})
