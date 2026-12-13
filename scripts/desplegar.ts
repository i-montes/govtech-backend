// Despliegue a producción con bitácora y comprobaciones antes y después.
//
//   bun run desplegar                                # chequeos, typecheck, pruebas, deploy y verificación
//   bun run desplegar -- --secretos .env.production  # además sube los secretos de ese archivo (validados antes)
//   bun run desplegar -- --sin-pruebas               # se salta typecheck y vitest (no los chequeos de producción)
//   bun run desplegar -- --forzar-secretos-fijos     # permite reemplazar HMAC_SECRET o TOKEN_PEPPER (ver abajo)
//   bun run desplegar -- --permitir-otra-rama        # despliega aunque no sea master al día (emergencias)
//
// Sólo despliega master, sin cambios sin commit y al día con origin/master: desplegar otra rama reemplaza en
// producción lo que ya está en master.
//
// Pasos (si uno falla, no se despliega o se avisa y sale con error):
//   1. cloudflare.config.ts: BASE_URL y CORREO_REMITENTE (verificar-deploy.ts).
//   2. Secretos: cada `bindings.secret()` de la configuración existe en el worker o viene en el archivo de
//      --secretos. Los del archivo se validan antes de subirlos: ninguno vacío y, si hay validador (p. ej.
//      TYPESAFE_API_KEY hace una pregunta real a Jev), que funcione. Nunca se imprimen sus valores.
//   3. Migraciones: el D1 de producción tiene aplicadas todas las de migrations/.
//   4. typecheck y vitest.
//   5. `cf deploy` (con --secrets-file si hay archivo), con su salida en la bitácora.
//   6. Después: la versión desplegada tiene todos los secretos declarados y responden /health, /public y
//      /v1/openapi.json; las rutas internas piden token.
//
// HMAC_SECRET, TOKEN_PEPPER y TELEFONO_CLAVE no se reemplazan si el worker ya los tiene: cambiarlos invalida todos
// los `id_protegido`, los tokens emitidos o los teléfonos guardados. Para hacerlo a propósito: --forzar-secretos-fijos.
//
// Bitácora: logs/despliegues/<fecha>.log (logs/ no se versiona). Sin valores de secretos.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  cf,
  leerDestino,
  leerSecretos,
  leerVarsTexto,
  primerJson,
  problemasDeploy,
  leerEstadoGit,
  problemasRama,
  problemasRemotos,
  secretosDelWorker,
  secretosEnVersion,
  secretosFaltantes
} from './verificar-deploy.ts'

export const SECRETOS_FIJOS = ['HMAC_SECRET', 'TOKEN_PEPPER', 'TELEFONO_CLAVE']

/** Lee un archivo .env (NOMBRE=valor; comillas opcionales; ignora comentarios y líneas vacías). */
export function leerEnv(texto: string): Record<string, string> {
  const r: Record<string, string> = {}
  for (const linea of texto.split(/\r?\n/)) {
    const m = linea.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
    if (!m) continue
    let v = m[2]!.trim()
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
    r[m[1]!] = v
  }
  return r
}

/** Reemplaza en un texto cualquier valor de secreto (de 6 caracteres o más) por ***. */
export function ocultar(texto: string, valores: string[]): string {
  let t = texto
  for (const v of valores) if (v.length >= 6) t = t.split(v).join('***')
  return t
}

/**
 * Validadores por secreto: reciben el valor y devuelven null si sirve o el motivo si no. Un secreto nuevo que
 * se pueda probar contra su servicio se agrega aquí; los demás sólo se exigen no vacíos.
 */
export const VALIDADORES: Record<string, (valor: string, todos: Record<string, string>) => Promise<string | null>> = {
  async TYPESAFE_API_KEY(valor) {
    const r = await fetch('https://api.typesafe.ai/v1/systemone', {
      method: 'POST',
      headers: { authorization: `Bearer ${valor}`, 'content-type': 'application/json', 'user-agent': 'veridia-deploy/1.0' },
      body: JSON.stringify({
        model: 'jev-latest',
        state: { texto: 'Pago del subsidio de arriendo a hogares damnificados del sismo' },
        questions: { prueba: { type: 'noul', instructions: '¿El `texto` describe un apoyo a personas afectadas por un desastre?' } }
      })
    }).catch((e: unknown) => ({ ok: false, status: 0, statusText: String(e) }) as Response)
    return r.ok ? null : `TypeSafe respondió ${r.status} ${r.statusText}`.trim()
  },
  /** La llave de Claude (agente Verídia) tiene que poder listar los modelos: no gasta tokens. */
  async ANTHROPIC_API_KEY(valor) {
    const r = await fetch('https://api.anthropic.com/v1/models?limit=1', {
      headers: { 'x-api-key': valor, 'anthropic-version': '2023-06-01', 'user-agent': 'veridia-deploy/1.0' }
    }).catch((e: unknown) => ({ ok: false, status: 0, statusText: String(e) }) as Response)
    return r.ok ? null : `Anthropic respondió ${r.status} ${r.statusText}`.trim()
  },
  /** La API Key de Twilio (SID + secreto) tiene que poder leer la cuenta. */
  async TWILIO_API_KEY_SECRET(valor, todos) {
    const sid = todos.TWILIO_API_KEY_SID
    const cuenta = todos.TWILIO_ACCOUNT_SID
    if (!sid || !cuenta) return 'para validarla, el archivo debe traer también TWILIO_API_KEY_SID y TWILIO_ACCOUNT_SID'
    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${cuenta}.json`, {
      headers: { authorization: `Basic ${btoa(`${sid}:${valor}`)}`, 'user-agent': 'veridia-deploy/1.0' }
    }).catch((e: unknown) => ({ ok: false, status: 0, statusText: String(e) }) as Response)
    return r.ok ? null : `Twilio respondió ${r.status} ${r.statusText}`.trim()
  },
  /** Va dentro de la URL del webhook (`https://twilio:<clave>@…`): sin caracteres que haya que escapar, y larga. */
  async TWILIO_WEBHOOK_CLAVE(valor) {
    return /^[A-Za-z0-9_-]{24,}$/.test(valor) ? null : 'debe tener 24 o más caracteres de A-Z, a-z, 0-9, _ o - (va en la URL del webhook)'
  },
  async TELEFONO_CLAVE(valor) {
    try {
      return Uint8Array.from(atob(valor), (c) => c.charCodeAt(0)).length === 32 ? null : 'debe ser de 32 bytes en base64'
    } catch {
      return 'no es base64'
    }
  }
}

/** Problemas de los secretos que se van a subir (sin repetir sus valores). */
export async function problemasSecretos(
  aSubir: Record<string, string>,
  declarados: string[],
  enWorker: string[],
  forzarFijos: boolean
): Promise<string[]> {
  const p: string[] = []
  for (const [n, v] of Object.entries(aSubir)) {
    if (!declarados.includes(n)) p.push(`${n} está en el archivo pero cloudflare.config.ts no lo declara como bindings.secret().`)
    else if (!v) p.push(`${n} está vacío en el archivo.`)
    else if (SECRETOS_FIJOS.includes(n) && enWorker.includes(n) && !forzarFijos) {
      p.push(`${n} ya está en el worker y reemplazarlo invalida los id_protegido y tokens emitidos; quítalo del archivo o usa --forzar-secretos-fijos.`)
    } else if (VALIDADORES[n]) {
      const motivo = await VALIDADORES[n](v, aSubir)
      if (motivo) p.push(`${n} no funciona: ${motivo}.`)
    }
  }
  return p
}

async function main() {
  const raiz = resolve(import.meta.dirname, '..')
  const args = process.argv.slice(2)
  const iArchivo = args.indexOf('--secretos')
  const archivo = iArchivo >= 0 ? resolve(process.cwd(), args[iArchivo + 1] ?? '') : null
  const sinPruebas = args.includes('--sin-pruebas')
  const forzarFijos = args.includes('--forzar-secretos-fijos')

  const fecha = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  mkdirSync(resolve(raiz, 'logs/despliegues'), { recursive: true })
  const bitacora = resolve(raiz, `logs/despliegues/${fecha}.log`)
  let ocultos: string[] = []
  const log = (linea: string) => {
    const l = ocultar(linea, ocultos)
    console.log(l)
    appendFileSync(bitacora, `${new Date().toISOString()}  ${l}\n`)
  }
  const fallar = (titulo: string, problemas: string[]): never => {
    log(`✗ ${titulo}`)
    for (const p of problemas) log(`  - ${p}`)
    log(`Despliegue cancelado. Bitácora: ${bitacora}`)
    process.exit(1)
  }
  const correr = async (cmd: string[], etiqueta: string) => {
    log(`→ ${etiqueta}: ${cmd.join(' ')}`)
    const proc = Bun.spawn(cmd, { cwd: raiz, stdout: 'pipe', stderr: 'pipe' })
    const leer = async (s: ReadableStream<Uint8Array>) => {
      let resto = ''
      let todo = ''
      for await (const trozo of s) {
        const txt = resto + new TextDecoder().decode(trozo)
        const lineas = txt.split(/\r?\n/)
        resto = lineas.pop() ?? ''
        for (const l of lineas) if (l.trim()) log(`  ${l}`)
        todo += txt.slice(0, txt.length - resto.length)
      }
      if (resto.trim()) log(`  ${resto}`)
      return todo + resto
    }
    const [out, err] = await Promise.all([leer(proc.stdout), leer(proc.stderr)])
    return { codigo: await proc.exited, salida: out + err }
  }

  const fuente = readFileSync(resolve(raiz, 'cloudflare.config.ts'), 'utf8')
  const { worker } = leerDestino(fuente)
  const declarados = leerSecretos(fuente)
  const git = Bun.spawnSync(['git', 'log', '-1', '--format=%h %s'], { cwd: raiz }).stdout.toString().trim()
  log(`Despliegue de ${worker} · commit ${git}`)
  log(`Secretos declarados en cloudflare.config.ts (${declarados.length}): ${declarados.join(', ')}`)

  // 1-3. configuración, secretos y migraciones
  if (args.includes('--permitir-otra-rama')) log('· Chequeo de rama omitido (--permitir-otra-rama)')
  else {
    const pr = problemasRama(leerEstadoGit(raiz))
    if (pr.length) fallar('Rama', pr)
    log('✓ master al día con origin/master y sin cambios sin commit')
  }
  const p1 = problemasDeploy(leerVarsTexto(fuente))
  if (p1.length) fallar('cloudflare.config.ts', p1)
  log('✓ BASE_URL y CORREO_REMITENTE')

  let aSubir: Record<string, string> = {}
  if (archivo) {
    if (!existsSync(archivo)) fallar('Archivo de secretos', [`No existe ${archivo}.`])
    aSubir = leerEnv(readFileSync(archivo, 'utf8'))
    ocultos = Object.values(aSubir)
    log(`Secretos a subir desde ${archivo}: ${Object.keys(aSubir).join(', ') || '(ninguno)'}`)
    const p = await problemasSecretos(aSubir, declarados, worker ? await secretosDelWorker(worker) : [], forzarFijos)
    if (p.length) fallar('Secretos del archivo', p)
    log(`✓ Secretos del archivo validados (${Object.keys(aSubir).filter((n) => VALIDADORES[n]).join(', ') || 'sin validador: sólo no vacíos'})`)
  }
  const p2 = await problemasRemotos(fuente, readdirSync(resolve(raiz, 'migrations')), Object.keys(aSubir))
  if (p2.length) fallar('Producción', p2)
  log(`✓ El worker tendrá los ${declarados.length} secretos y el D1 no tiene migraciones pendientes`)

  // 4. typecheck y pruebas
  if (sinPruebas) log('· typecheck y pruebas omitidos (--sin-pruebas)')
  else {
    for (const [cmd, et] of [[['bun', 'run', 'typecheck'], 'typecheck'], [['bun', 'run', 'test'], 'pruebas']] as const) {
      const r = await correr([...cmd], et)
      if (r.codigo !== 0) fallar(et, [`terminó con código ${r.codigo}`])
      log(`✓ ${et}`)
    }
  }

  // 5. deploy
  const mensaje = `bun run desplegar · ${git}`.slice(0, 100)
  const r = await correr(['bunx', 'cf', 'deploy', '--message', mensaje, ...(archivo ? ['--secrets-file', archivo] : [])], 'deploy')
  if (r.codigo !== 0) fallar('cf deploy', [`terminó con código ${r.codigo}`])
  const version = r.salida.match(/Version ID:\s*([0-9a-f-]{36})/i)?.[1]
  if (!version) fallar('cf deploy', ['no se encontró el Version ID en la salida'])
  log(`✓ Desplegada la versión ${version}`)

  // 6. después del deploy
  const despues: string[] = []
  const salidaVersion = await cf(['workers', 'versions', 'get', version!, '--worker', worker!])
  const enVersion = secretosEnVersion(primerJson(salidaVersion))
  log(`→ versión ${version}: ${enVersion.length} secretos`)
  for (const n of secretosFaltantes(declarados, enVersion)) despues.push(`La versión ${version} no tiene el secreto ${n}.`)
  if (!despues.length) log(`✓ La versión desplegada tiene los ${declarados.length} secretos: ${enVersion.sort().join(', ')}`)

  const base = leerVarsTexto(fuente).BASE_URL
  for (const [ruta, esperado] of [['/health', 200], ['/public/indicadores', 200], ['/v1/openapi.json', 200], ['/seguimiento/estado', 401]] as const) {
    const res = await fetch(base + ruta, { headers: { 'user-agent': 'veridia-deploy/1.0' } }).catch(() => null)
    const ok = res?.status === esperado
    log(`${ok ? '✓' : '✗'} GET ${ruta} → ${res?.status ?? 'sin respuesta'} (esperado ${esperado})`)
    if (!ok) despues.push(`GET ${ruta} respondió ${res?.status ?? 'nada'}, se esperaba ${esperado}.`)
  }
  if (despues.length) fallar('Verificación después del deploy (la versión YA está desplegada)', despues)
  log(`Listo. Bitácora: ${bitacora}`)
}

if (import.meta.main) await main()
