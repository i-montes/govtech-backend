const HOSTS_LOCALES = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

export type ModoCorreo = 'log' | 'enviar' | 'error'

/**
 * Decide qué hacer con un correo. Solo se escribe en el log (con el enlace) ante prueba positiva
 * de entorno local: BASE_URL se puede interpretar y su host es localhost, 127.0.0.1 o ::1. En
 * local BASE_URL vale `http://localhost:5173` (los bindings de texto no se sobrescriben desde
 * `.dev.vars`). Con una URL real y remitente se envía; cualquier otro caso es un error de
 * configuración y no se escribe el enlace en ninguna parte.
 */
export function modoCorreo(env: { BASE_URL: string; CORREO_REMITENTE: string }): ModoCorreo {
  let host: string
  try {
    host = new URL(env.BASE_URL).hostname
  } catch {
    return 'error'
  }
  if (HOSTS_LOCALES.has(host)) return 'log'
  return env.CORREO_REMITENTE?.trim() ? 'enviar' : 'error'
}

export async function enviarCorreo(
  env: Env,
  m: { para: string; asunto: string; texto: string }
): Promise<void> {
  const modo = modoCorreo(env)
  if (modo === 'log') {
    console.log(`[correo local] para: ${m.para}\nasunto: ${m.asunto}\n\n${m.texto}`)
    return
  }
  if (modo === 'error') {
    // Sin el texto: contiene el enlace con el código de verificación.
    console.error('correo: configuración inválida (BASE_URL o CORREO_REMITENTE); no se envió')
    throw new Error('correo: configuración inválida')
  }
  await env.CORREO.send({
    from: { name: 'Verídia', email: env.CORREO_REMITENTE },
    to: m.para,
    subject: m.asunto,
    text: m.texto
  })
}
