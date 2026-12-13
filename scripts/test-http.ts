import { createHmac } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * `hono batch` solo compara status y cuerpo. Para comprobar headers, una línea guarda el header
 * con `"save":{"x":"header:nombre"}` y declara `"expectSaved":{"x":"valor"}`: batch ignora esa
 * llave y este script compara lo guardado. `{{var}}` en el valor esperado usa lo guardado antes.
 *
 * `"expectSavedMatch":{"x":"^regex$"}` exige que lo guardado cumpla la expresión regular.
 *
 * `"expectContains":["a","b"]` falla si el cuerpo de la respuesta (texto, o el JSON serializado) no
 * contiene alguna de esas cadenas.
 *
 * `"expectNotContains":["a","b"]` falla si el cuerpo de la respuesta (texto, o el JSON serializado)
 * contiene alguna de esas cadenas; si el paso no trae body, también falla. batch solo sabe comprobar lo que sí está.
 */
type Extras = {
  expectSaved?: Record<string, string>
  /** Como `expectSaved`, pero solo exige que lo guardado empiece por el prefijo. */
  expectSavedPrefix?: Record<string, string>
  /** Exige que lo guardado sea una cadena que cumpla la expresión regular (sin flags). */
  expectSavedMatch?: Record<string, string>
  expectContains?: string[]
  expectNotContains?: string[]
}

function extrasPorLinea(texto: string): Extras[] {
  return texto
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l))
}

function compararExtras(pasos: any[], extras: Extras[]) {
  const vars: Record<string, unknown> = {}
  const errores: string[] = []
  pasos.forEach((paso, i) => {
    Object.assign(vars, paso.saved ?? {})
    const prohibidas = extras[i]?.expectNotContains ?? []
    if (prohibidas.length > 0 && (paso.body === undefined || paso.body === null)) {
      errores.push(`  ${paso.method} ${paso.path} (paso ${i + 1}) -> sin body para verificar expectNotContains`)
    }
    const cuerpo = typeof paso.body === 'string' ? paso.body : JSON.stringify(paso.body ?? '')
    for (const requerida of extras[i]?.expectContains ?? []) {
      if (!cuerpo.includes(requerida)) {
        errores.push(`  ${paso.method} ${paso.path} (paso ${i + 1}) -> el cuerpo no contiene ${JSON.stringify(requerida)}`)
      }
    }
    for (const prohibida of prohibidas) {
      if (cuerpo.includes(prohibida)) {
        errores.push(`  ${paso.method} ${paso.path} (paso ${i + 1}) -> el cuerpo contiene ${JSON.stringify(prohibida)}`)
      }
    }
    for (const [k, v] of Object.entries(extras[i]?.expectSaved ?? {})) {
      const esperado = v.replace(/\{\{(\w+)\}\}/g, (_, n) => String(vars[n]))
      const real = paso.saved?.[k]
      if (real !== esperado) {
        errores.push(`  ${paso.method} ${paso.path} (paso ${i + 1}) -> ${k}: esperado ${JSON.stringify(esperado)}, obtenido ${JSON.stringify(real)}`)
      }
    }
    for (const [k, prefijo] of Object.entries(extras[i]?.expectSavedPrefix ?? {})) {
      const real = paso.saved?.[k]
      if (typeof real !== 'string' || !real.startsWith(prefijo)) {
        errores.push(`  ${paso.method} ${paso.path} (paso ${i + 1}) -> ${k}: esperado prefijo ${JSON.stringify(prefijo)}, obtenido ${JSON.stringify(real)}`)
      }
    }
    for (const [k, patron] of Object.entries(extras[i]?.expectSavedMatch ?? {})) {
      const real = paso.saved?.[k]
      if (typeof real !== 'string' || !new RegExp(patron).test(real)) {
        errores.push(`  ${paso.method} ${paso.path} (paso ${i + 1}) -> ${k}: esperado ${patron}, obtenido ${JSON.stringify(real)}`)
      }
    }
  })
  return errores
}

/**
 * Cada archivo (salvo `rate-limit.jsonl`, que usa la IP local por defecto) manda en todos sus pasos
 * un `cf-connecting-ip` del rango de documentación, para tener sus propios baldes de `RL_IP`. Un
 * archivo puede usar varias IPs (p. ej. `operador.jsonl` rota IPs para no topar `RL_REGISTRO`, 5 por
 * minuto), pero ninguna IP se comparte entre archivos.
 * Devuelve los problemas: pasos sin IP o IPs compartidas entre archivos.
 */
const SIN_IP_PROPIA = new Set(['rate-limit.jsonl'])
const ipsUsadas = new Map<string, string>()
function revisarIp(archivo: string, texto: string): string[] {
  if (SIN_IP_PROPIA.has(archivo)) return []
  const ips = new Set(
    extrasPorLinea(texto).map((l: any) => String(l.headers?.['cf-connecting-ip'] ?? '(sin cf-connecting-ip)'))
  )
  if (ips.has('(sin cf-connecting-ip)')) return ['  todos los pasos deben llevar cf-connecting-ip']
  const errores: string[] = []
  for (const ip of ips) {
    const otro = ipsUsadas.get(ip)
    if (otro && otro !== archivo) errores.push(`  la IP ${ip} ya la usa ${otro}`)
    else ipsUsadas.set(ip, archivo)
  }
  return errores
}

/**
 * `"firmaWhatsApp":true` firma el paso como Meta: agrega `x-hub-signature-256: sha256=<hex>` con
 * HMAC-SHA256(WHATSAPP_APP_SECRET de `.dev.vars.example`, cuerpo). El cuerpo debe ser una cadena
 * sin `{{var}}`: batch la manda tal cual, así que se firman exactamente esos bytes. La app no
 * tiene ningún atajo para pruebas: solo ve una firma válida.
 */
function secretoWhatsApp(): string {
  const linea = readFileSync('.dev.vars.example', 'utf8')
    .split('\n')
    .find((l) => l.startsWith('WHATSAPP_APP_SECRET='))
  const valor = linea?.slice('WHATSAPP_APP_SECRET='.length).trim()
  if (!valor) throw new Error('falta WHATSAPP_APP_SECRET en .dev.vars.example')
  return valor
}

function firmarPasos(texto: string): { texto: string; errores: string[] } {
  const errores: string[] = []
  const lineas = texto
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l, i) => {
      const paso = JSON.parse(l)
      if (paso.firmaWhatsApp !== true) return l
      if (typeof paso.body !== 'string' || paso.body.includes('{{')) {
        errores.push(`  paso ${i + 1}: firmaWhatsApp requiere un body de texto sin {{var}}`)
        return l
      }
      const firma = createHmac('sha256', secretoWhatsApp()).update(paso.body, 'utf8').digest('hex')
      paso.headers = { ...paso.headers, 'x-hub-signature-256': `sha256=${firma}` }
      delete paso.firmaWhatsApp
      return JSON.stringify(paso)
    })
  return { texto: lineas.join('\n') + '\n', errores }
}

const dir = process.argv[2] ?? 'test/http'
const files = readdirSync(dir)
  .filter((f) => f.endsWith('.jsonl'))
  .sort()

let fallo = false

for (const f of files) {
  const ruta = join(dir, f)
  const texto = await Bun.file(ruta).text()
  const erroresIp = revisarIp(f, texto)
  if (erroresIp.length > 0) {
    console.log(`FAIL ${ruta}: IP de prueba`)
    for (const e of erroresIp) console.log(e)
    fallo = true
    continue
  }
  const firmado = firmarPasos(texto)
  if (firmado.errores.length > 0) {
    console.log(`FAIL ${ruta}: firmaWhatsApp`)
    for (const e of firmado.errores) console.log(e)
    fallo = true
    continue
  }
  const proc = Bun.spawn(['bunx', 'hono', 'batch', '-'], {
    stdin: new Blob([firmado.texto]),
    stdout: 'pipe',
    stderr: 'pipe'
  })
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text()
  ])
  await proc.exited

  let res: any
  try {
    res = JSON.parse(out)
  } catch {
    console.log(`FAIL ${ruta}: salida no es JSON\n${out}${err}`)
    fallo = true
    continue
  }

  const resumen = res?.data?.summary
  if (!res?.ok || !resumen) {
    console.log(`FAIL ${ruta}: ok=false\n${JSON.stringify(res, null, 2)}`)
    fallo = true
    continue
  }
  const erroresGuardados = compararExtras(res.data.steps ?? [], extrasPorLinea(texto))
  const malo = resumen.failed > 0 || erroresGuardados.length > 0
  console.log(`${malo ? 'FAIL' : 'ok'} ${ruta}: ${resumen.passed}/${resumen.total}`)
  for (const e of erroresGuardados) console.log(e)
  for (const s of res.data.steps ?? []) {
    if (!s.pass) {
      console.log(`  ${s.method} ${s.path} -> ${s.status}`)
      console.log(`  ${JSON.stringify(s.diff ?? s.error)}`)
    }
  }
  if (malo) fallo = true
}

process.exit(fallo ? 1 : 0)
