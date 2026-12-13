/**
 * Envío de WhatsApp por la API de mensajes de Twilio, con la API Key (`TWILIO_API_KEY_SID` / `_SECRET`).
 * Sin API Key (local, pruebas) no sale nada: devuelve un sid `SIMULADO-…` para que el resto del flujo funcione igual.
 * Ningún log de este módulo lleva el teléfono ni el texto.
 */
import { randomToken } from '../lib/crypto.ts'

export type TwilioEnv = Pick<
  Env,
  'TWILIO_ACCOUNT_SID' | 'TWILIO_API_KEY_SID' | 'TWILIO_API_KEY_SECRET' | 'TWILIO_WHATSAPP_FROM' | 'TWILIO_WEBHOOK_CLAVE' | 'BASE_URL'
>

export type Envio = { sid: string; simulado: boolean }

/**
 * Identificador de WhatsApp de quien usa nombre de usuario y oculta su número (BSUID, `CO.1033…`): Twilio lo manda en
 * `From` como `whatsapp:CO.1033…` y se le responde a esa misma dirección.
 */
export const BSUID = /^[A-Z]{2}\.[A-Za-z0-9]{1,128}$/

/** `+573001234567` o `573001234567` → `whatsapp:+573001234567`. Sólo dígitos, de 8 a 15. Un BSUID va tal cual. */
export function destinoWhatsApp(telefono: string): string {
  if (BSUID.test(telefono)) return `whatsapp:${telefono}`
  const d = telefono.replace(/\D/g, '')
  if (d.length < 8 || d.length > 15) throw new Error('twilio: teléfono inválido')
  return `whatsapp:+${d}`
}

/** URL del webhook de estado con la clave Basic embebida (Twilio la envía como Authorization). */
export function urlEstado(env: Pick<TwilioEnv, 'BASE_URL' | 'TWILIO_WEBHOOK_CLAVE'>): string | null {
  if (!env.TWILIO_WEBHOOK_CLAVE || !env.BASE_URL.startsWith('https://')) return null
  const u = new URL('/webhook/twilio/estado', env.BASE_URL)
  u.username = 'twilio'
  u.password = env.TWILIO_WEBHOOK_CLAVE
  return u.toString()
}

export const twilioConfigurado = (env: TwilioEnv) => !!(env.TWILIO_API_KEY_SID && env.TWILIO_API_KEY_SECRET && env.TWILIO_ACCOUNT_SID)

async function enviar(env: TwilioEnv, campos: Record<string, string>, fetcher: typeof fetch): Promise<Envio> {
  if (!twilioConfigurado(env)) return { sid: `SIMULADO-${randomToken(9)}`, simulado: true }
  const cuerpo = new URLSearchParams({ From: env.TWILIO_WHATSAPP_FROM, ...campos })
  const estado = urlEstado(env)
  if (estado) cuerpo.set('StatusCallback', estado)
  const res = await fetcher(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`, {
    method: 'POST',
    headers: {
      authorization: `Basic ${btoa(`${env.TWILIO_API_KEY_SID}:${env.TWILIO_API_KEY_SECRET}`)}`,
      'content-type': 'application/x-www-form-urlencoded'
    },
    body: cuerpo
  })
  const datos = (await res.json().catch(() => null)) as { sid?: string; code?: number } | null
  if (!res.ok || !datos?.sid) throw new Error(`twilio: respondió ${res.status}${datos?.code ? ` (código ${datos.code})` : ''}`)
  return { sid: datos.sid, simulado: false }
}

/** ¿Es el SID de una plantilla de la Content API (`HX` + 32 hex)? */
export const plantillaValida = (contentSid: string | undefined) => /^HX[0-9a-f]{32}$/i.test(contentSid ?? '')

/** Plantilla aprobada (`HX…`) con sus variables `{ "1": …, "2": … }`: para iniciar la conversación. */
export function enviarPlantilla(
  env: TwilioEnv,
  telefono: string,
  contentSid: string,
  variables: Record<string, string>,
  fetcher: typeof fetch = fetch
): Promise<Envio> {
  if (!plantillaValida(contentSid) && twilioConfigurado(env)) throw new Error('twilio: plantilla sin configurar')
  return enviar(env, { To: destinoWhatsApp(telefono), ContentSid: contentSid, ContentVariables: JSON.stringify(variables) }, fetcher)
}

/** Texto libre: sólo dentro de las 24 h después de un mensaje de la persona. */
export function enviarTexto(env: TwilioEnv, telefono: string, texto: string, fetcher: typeof fetch = fetch): Promise<Envio> {
  if (!texto || texto.length > 1600) throw new Error('twilio: texto vacío o demasiado largo')
  return enviar(env, { To: destinoWhatsApp(telefono), Body: texto }, fetcher)
}
