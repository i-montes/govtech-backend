// Chequeo previo al deploy (`predeploy`): falla si las variables de texto de cloudflare.config.ts
// dejarían el worker en un estado inseguro en producción.
//
// - BASE_URL debe ser https y no local: con la URL por defecto (http://localhost:5173) los enlaces
//   de verificación del registro apuntarían a localhost.
// - CORREO_REMITENTE no puede estar vacío: sin remitente no salen los correos de verificación.
//
// No importa cloudflare.config.ts (arrastra el código del worker, que necesita `cloudflare:workers`):
// lee del texto los `NOMBRE: bindings.text('valor')`.
//
// Uso: bun scripts/verificar-deploy.ts
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const TEXTO = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*bindings\.text\(\s*(['"`])((?:(?!\2)[^\\]|\\.)*)\2\s*\)/gm

/** `{ NOMBRE: valor }` de cada `NOMBRE: bindings.text('valor')` no comentado. */
export function leerVarsTexto(fuente: string): Record<string, string> {
  const vars: Record<string, string> = {}
  for (const m of fuente.matchAll(TEXTO)) vars[m[1]!] = m[3]!
  return vars
}

const esLocal = (host: string): boolean => {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h === '::1' ||
    h === '0.0.0.0' ||
    /^127\.\d+\.\d+\.\d+$/.test(h)
  )
}

/** Problemas que impiden el deploy, en español. Vacío si todo está bien. */
export function problemasDeploy(vars: Record<string, string | undefined>): string[] {
  const problemas: string[] = []
  const base = vars.BASE_URL?.trim() ?? ''
  let url: URL | null = null
  try {
    url = new URL(base)
  } catch {
    problemas.push(
      `BASE_URL (${JSON.stringify(base)}) no es una URL válida. Debe ser la URL pública del servicio, p. ej. https://veridia.gov.co.`
    )
  }
  if (url) {
    if (esLocal(url.hostname)) {
      problemas.push(
        `BASE_URL apunta a una dirección local (${url.hostname}). Los enlaces de verificación del registro saldrían rotos: pon la URL pública del servicio.`
      )
    } else if (url.protocol !== 'https:') {
      problemas.push(`BASE_URL debe usar https: (ahora es ${url.protocol}).`)
    }
  }
  if (!vars.CORREO_REMITENTE?.trim()) {
    problemas.push('CORREO_REMITENTE está vacío: sin remitente no se envían los correos de verificación.')
  }
  return problemas
}

if (import.meta.main) {
  const ruta = resolve(import.meta.dirname, '../cloudflare.config.ts')
  const problemas = problemasDeploy(leerVarsTexto(readFileSync(ruta, 'utf8')))
  if (problemas.length > 0) {
    console.error('Deploy cancelado. Corrige cloudflare.config.ts (bindings.text) antes de desplegar:')
    for (const p of problemas) console.error(`  - ${p}`)
    process.exit(1)
  }
  console.log('verificar-deploy: BASE_URL y CORREO_REMITENTE listos para producción.')
}
