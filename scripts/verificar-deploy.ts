// Chequeo previo al deploy (`predeploy`): falla si las variables de texto de cloudflare.config.ts
// dejarían el worker en un estado inseguro en producción, si al worker le falta algún secreto que la
// configuración declara o si el D1 de producción tiene migraciones sin aplicar.
//
// - BASE_URL debe ser https y no local: con la URL por defecto (http://localhost:5173) los enlaces
//   de verificación del registro apuntarían a localhost.
// - CORREO_REMITENTE no puede estar vacío: sin remitente no salen los correos de verificación.
//
// No importa cloudflare.config.ts (arrastra el código del worker, que necesita `cloudflare:workers`):
// lee del texto los `NOMBRE: bindings.text('valor')`.
//
// - Secretos: cada `NOMBRE: bindings.secret()` de cloudflare.config.ts tiene que existir en el worker
//   desplegado (`cf workers secrets list`). Un secreto nuevo en la configuración entra solo al chequeo.
// - Migraciones: cada archivo de migrations/ tiene que estar en `d1_migrations` del D1 de producción.
//
// Uso: bun scripts/verificar-deploy.ts [--sin-remoto]   (--sin-remoto: sólo lo que se lee del archivo; en
// Workers Builds, con WORKERS_CI=1, se comporta igual). Fuera de Workers Builds exige estar en master, sin cambios
// sin commit y al día con origin/master; --permitir-otra-rama lo salta.
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const TEXTO = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*bindings\.text\(\s*(['"`])((?:(?!\2)[^\\]|\\.)*)\2\s*\)/gm

/** `{ NOMBRE: valor }` de cada `NOMBRE: bindings.text('valor')` no comentado. */
export function leerVarsTexto(fuente: string): Record<string, string> {
  const vars: Record<string, string> = {}
  for (const m of fuente.matchAll(TEXTO)) vars[m[1]!] = m[3]!
  return vars
}

const SECRETO = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*bindings\.secret\(\s*\)/gm

/** Nombres de cada `NOMBRE: bindings.secret()` no comentado, en orden. */
export function leerSecretos(fuente: string): string[] {
  return [...fuente.matchAll(SECRETO)].map((m) => m[1]!)
}

/** Nombre del worker y ID del D1 de producción, leídos del texto de cloudflare.config.ts. */
export function leerDestino(fuente: string): { worker: string | null; d1: string | null } {
  return {
    worker: fuente.match(/^\s*name:\s*['"]([^'"]+)['"]/m)?.[1] ?? null,
    d1: fuente.match(/^\s*const D1_ID\s*=\s*['"]([^'"]+)['"]/m)?.[1] ?? null
  }
}

/** Primer objeto o arreglo JSON dentro de una salida de `cf` (que puede traer líneas antes y después). */
export function primerJson(texto: string): unknown {
  const ini = texto.search(/[[{]/)
  if (ini < 0) throw new Error('la salida no trae JSON')
  let prof = 0
  let enCadena = false
  for (let i = ini; i < texto.length; i++) {
    const ch = texto[i]
    if (enCadena) {
      if (ch === '\\') i++
      else if (ch === '"') enCadena = false
    } else if (ch === '"') enCadena = true
    else if (ch === '{' || ch === '[') prof++
    else if (ch === '}' || ch === ']') {
      prof--
      if (prof === 0) return JSON.parse(texto.slice(ini, i + 1))
    }
  }
  throw new Error('JSON incompleto en la salida')
}

/**
 * Nombres de los bindings `secret_text` de una versión de `cf workers versions get`, venga como lista
 * (`{ name, type }`) o como mapa (`{ NOMBRE: { type } }`), en cualquier nivel.
 */
export function secretosEnVersion(o: unknown, acc = new Set<string>()): string[] {
  if (Array.isArray(o)) for (const v of o) secretosEnVersion(v, acc)
  else if (o && typeof o === 'object') {
    const r = o as Record<string, unknown>
    if (r.type === 'secret_text' && typeof r.name === 'string') acc.add(r.name)
    for (const [k, v] of Object.entries(r)) {
      if (v && typeof v === 'object' && (v as Record<string, unknown>).type === 'secret_text') acc.add(k)
      secretosEnVersion(v, acc)
    }
  }
  return [...acc].sort()
}

/** Secretos que la configuración declara y el worker no tiene. */
export const secretosFaltantes = (declarados: string[], enWorker: Iterable<string>): string[] => {
  const hay = new Set(enWorker)
  return declarados.filter((n) => !hay.has(n))
}

/** Migraciones del directorio que no aparecen como aplicadas. */
export const migracionesPendientes = (archivos: string[], aplicadas: Iterable<string>): string[] => {
  const hay = new Set(aplicadas)
  return archivos.filter((f) => f.endsWith('.sql') && !hay.has(f)).sort()
}

/** Corre `cf …` y devuelve su salida (stdout + stderr). Lanza si sale con error. */
export async function cf(args: string[]): Promise<string> {
  const proc = Bun.spawn(['bunx', 'cf', ...args], { stdout: 'pipe', stderr: 'pipe' })
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  if ((await proc.exited) !== 0) throw new Error(`cf ${args.slice(0, 3).join(' ')} falló: ${(err || out).slice(0, 400)}`)
  return out + err
}

export async function secretosDelWorker(worker: string): Promise<string[]> {
  const lista = primerJson(await cf(['workers', 'secrets', 'list', '--worker', worker])) as { name: string }[]
  return lista.map((s) => s.name)
}

export async function migracionesAplicadas(d1: string): Promise<string[]> {
  const r = primerJson(await cf(['d1', 'query', d1, '--sql', 'SELECT name FROM d1_migrations'])) as
    { results: { name: string }[] }[]
  return r[0]?.results.map((x) => x.name) ?? []
}

/** Chequeos que necesitan la cuenta de Cloudflare: secretos del worker y migraciones de producción. */
export async function problemasRemotos(fuente: string, migraciones: string[], secretosQueSeSuben: string[] = []) {
  const problemas: string[] = []
  const { worker, d1 } = leerDestino(fuente)
  if (!worker) problemas.push('No se encontró `name:` del worker en cloudflare.config.ts.')
  else {
    const faltan = secretosFaltantes(leerSecretos(fuente), [...(await secretosDelWorker(worker)), ...secretosQueSeSuben])
    for (const n of faltan) {
      problemas.push(`Al worker ${worker} le falta el secreto ${n} (declarado en cloudflare.config.ts). Súbelo con ` +
        `\`cf workers secrets update ${n} --worker ${worker} --type secret_text\` o con \`bun run desplegar -- --secretos <archivo>\`.`)
    }
  }
  if (!d1) problemas.push('No se encontró `const D1_ID` en cloudflare.config.ts.')
  else {
    for (const m of migracionesPendientes(migraciones, await migracionesAplicadas(d1))) {
      problemas.push(`El D1 de producción no tiene aplicada ${m}: corre \`cf d1 migrations apply ${d1} --dir migrations\` antes de desplegar.`)
    }
  }
  return problemas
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
/** Estado de git del checkout que se va a desplegar. `remoto` es el commit de origin/master (null si no se pudo leer). */
export type EstadoGit = { rama: string; cambiosSinCommit: boolean; head: string; remoto: string | null }

/**
 * Sólo se despliega `master` al día con origin/master y sin cambios sin commit: desplegar otra rama (o un master
 * viejo) reemplaza en producción lo que ya está en master. `--permitir-otra-rama` lo salta a propósito.
 */
export function problemasRama(g: EstadoGit): string[] {
  const p: string[] = []
  if (g.rama !== 'master') p.push(`Estás en la rama ${g.rama}: sólo se despliega master (o usa --permitir-otra-rama).`)
  if (g.cambiosSinCommit) p.push('Hay cambios sin commit: el deploy no correspondería a ningún commit de master.')
  if (!g.remoto) p.push('No se pudo leer origin/master (git fetch falló).')
  else if (g.head !== g.remoto) p.push('master local no es igual a origin/master: haz git pull (o git push) antes de desplegar.')
  return p
}

/** Lee el estado de git (hace `git fetch origin master`). */
export function leerEstadoGit(raiz: string): EstadoGit {
  const git = (...a: string[]) => {
    const r = Bun.spawnSync(['git', ...a], { cwd: raiz })
    return r.exitCode === 0 ? r.stdout.toString().trim() : null
  }
  const fetch = Bun.spawnSync(['git', 'fetch', '-q', 'origin', 'master'], { cwd: raiz }).exitCode === 0
  return {
    rama: git('rev-parse', '--abbrev-ref', 'HEAD') ?? '?',
    cambiosSinCommit: (git('status', '--porcelain', '--untracked-files=no') ?? '') !== '',
    head: git('rev-parse', 'HEAD') ?? '',
    remoto: fetch ? git('rev-parse', 'origin/master') : null
  }
}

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
  const raiz = resolve(import.meta.dirname, '..')
  const fuente = readFileSync(resolve(raiz, 'cloudflare.config.ts'), 'utf8')
  const problemas = problemasDeploy(leerVarsTexto(fuente))
  // En Workers Builds (WORKERS_CI=1) el token del build no puede consultar el D1 de producción: ahí sólo se
  // revisa el archivo. `cf deploy` igual se niega a desplegar si al worker le falta un secreto declarado.
  const enCi = process.env.WORKERS_CI === '1'
  if (enCi) console.log('verificar-deploy: Workers Builds; se omiten los chequeos remotos (secretos y migraciones).')
  const remoto = !process.argv.includes('--sin-remoto') && !enCi
  // Workers Builds ya despliega sólo la rama de producción; en local se exige master al día.
  if (!enCi && !process.argv.includes('--permitir-otra-rama')) problemas.push(...problemasRama(leerEstadoGit(raiz)))
  if (remoto) {
    problemas.push(...(await problemasRemotos(fuente, readdirSync(resolve(raiz, 'migrations')))))
  }
  if (problemas.length > 0) {
    console.error('Deploy cancelado:')
    for (const p of problemas) console.error(`  - ${p}`)
    process.exit(1)
  }
  const n = leerSecretos(fuente).length
  console.log(`verificar-deploy: BASE_URL y CORREO_REMITENTE listos` +
    (!remoto ? '.' : `; el worker tiene los ${n} secretos declarados y el D1 no tiene migraciones pendientes.`))
}
