import { Hono } from 'hono'
import { sha256Hex, timingSafeEqual } from '../lib/crypto.ts'
import { ApiError, resumenError } from '../lib/errors.ts'
import { leerCuerpo } from '../services/importar.ts'
import { desafioValido, procesarWebhook, verificarFirma } from '../services/whatsapp.ts'
import type { AppEnv } from '../types.ts'

export const whatsappRouter = new Hono<AppEnv>()

export const MAX_CUERPO_WEBHOOK = 256 * 1024

const prohibido = () => new ApiError(403, 'prohibido', 'Verificación rechazada.')

/** Igualdad sin corte temprano y sin filtrar el largo: compara los SHA-256 de ambos lados. */
async function igualesSeguro(a: string, b: string): Promise<boolean> {
  return timingSafeEqual(await sha256Hex(a), await sha256Hex(b))
}

/** Verificación de Meta: devuelve `hub.challenge` si el modo y el token coinciden. */
whatsappRouter.get('/', async (c) => {
  const esperado = c.env.WHATSAPP_VERIFY_TOKEN
  const token = c.req.query('hub.verify_token')
  const ok =
    c.req.query('hub.mode') === 'subscribe' &&
    !!esperado &&
    token !== undefined &&
    (await igualesSeguro(token, esperado))
  if (!ok) throw prohibido()
  const desafio = c.req.query('hub.challenge')
  if (!desafioValido(desafio)) {
    throw new ApiError(400, 'solicitud_invalida', 'La solicitud no es válida.')
  }
  return c.text(desafio, 200)
})

/**
 * Mensajes de Meta. Tope de 256 KB (413), firma `X-Hub-Signature-256` con `WHATSAPP_APP_SECRET`
 * sobre los bytes crudos (401), y luego 200 inmediato: el trabajo sigue en `waitUntil`.
 */
whatsappRouter.post('/', async (c) => {
  const cuerpo = await leerCuerpo(c.req.raw, MAX_CUERPO_WEBHOOK)
  if (!(await verificarFirma(c.env.WHATSAPP_APP_SECRET, cuerpo, c.req.header('x-hub-signature-256')))) {
    throw new ApiError(401, 'firma_invalida', 'Firma ausente o inválida.')
  }
  let payload: unknown
  try {
    payload = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(cuerpo))
  } catch {
    throw new ApiError(400, 'solicitud_invalida', 'La solicitud no es válida.')
  }
  c.executionCtx.waitUntil(
    procesarWebhook(c.env, payload).catch((err) => {
      console.error('whatsapp: el procesamiento falló', resumenError(err))
    })
  )
  return c.json({ ok: true })
})
