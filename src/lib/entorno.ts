const HOSTS_LOCALES = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

/**
 * Prueba positiva de entorno local: `BASE_URL` se puede interpretar y su host es localhost,
 * 127.0.0.1 o ::1. En local `BASE_URL` vale `http://localhost:5173` (los bindings de texto no se
 * sobrescriben desde `.dev.vars`). Cualquier otro caso (incluida una URL inválida) no es local.
 */
export function esLocal(env: { BASE_URL: string }): boolean {
  try {
    return HOSTS_LOCALES.has(new URL(env.BASE_URL).hostname)
  } catch {
    return false
  }
}
