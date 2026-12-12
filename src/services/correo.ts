/** BASE_URL apunta a esta máquina (o no es una URL): los enlaces no sirven fuera de ella. */
export function esUrlLocal(url: string): boolean {
  let host: string
  try {
    host = new URL(url).hostname
  } catch {
    return true
  }
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '127.0.0.1' ||
    host === '[::1]' ||
    host === '::1'
  )
}

/**
 * Modo local: el correo se escribe con `console.log` en lugar de enviarse.
 * Se activa si `CORREO_REMITENTE` está vacío o si `BASE_URL` es local. Los bindings de texto
 * de `cloudflare.config.ts` no se pueden sobrescribir desde `.dev.vars`, y en local
 * `BASE_URL` vale `http://localhost:5173`.
 */
export function modoLocal(env: Env): boolean {
  return !env.CORREO_REMITENTE?.trim() || esUrlLocal(env.BASE_URL)
}

export async function enviarCorreo(
  env: Env,
  m: { para: string; asunto: string; texto: string }
): Promise<void> {
  if (modoLocal(env)) {
    console.log(`[correo local] para: ${m.para}\nasunto: ${m.asunto}\n\n${m.texto}`)
    return
  }
  await env.CORREO.send({
    from: { name: 'Verídia', email: env.CORREO_REMITENTE },
    to: m.para,
    subject: m.asunto,
    text: m.texto
  })
}
