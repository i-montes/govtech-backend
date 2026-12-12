import { ApiError } from '../lib/errors.ts'

const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify'

/**
 * Valida un token de Turnstile. Respuesta negativa → 400 `turnstile_invalido`.
 * Si siteverify no responde (red, timeout o 5xx) falla cerrado con 503.
 */
export async function validarTurnstile(env: Env, token: string, ip: string | undefined): Promise<void> {
  const form = new FormData()
  form.append('secret', env.TURNSTILE_SECRET)
  form.append('response', token)
  if (ip) form.append('remoteip', ip)

  let datos: { success?: unknown }
  try {
    const res = await fetch(SITEVERIFY, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(5000)
    })
    if (!res.ok) throw new Error(`siteverify respondió ${res.status}`)
    datos = await res.json()
  } catch (err) {
    console.error('turnstile: siteverify no disponible', err)
    throw new ApiError(
      503,
      'turnstile_no_disponible',
      'No se pudo validar la verificación anti-bots. Intenta más tarde.'
    )
  }
  if (datos.success !== true) {
    throw new ApiError(400, 'turnstile_invalido', 'La verificación anti-bots no es válida.')
  }
}
