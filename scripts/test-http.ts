import { readdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * `hono batch` solo compara status y cuerpo. Para comprobar headers, una línea guarda el header
 * con `"save":{"x":"header:nombre"}` y declara `"expectSaved":{"x":"valor"}`: batch ignora esa
 * llave y este script compara lo guardado. `{{var}}` en el valor esperado usa lo guardado antes.
 *
 * `"expectNotContains":["a","b"]` falla si el cuerpo de la respuesta (texto, o el JSON serializado)
 * contiene alguna de esas cadenas; si el paso no trae body, también falla. batch solo sabe comprobar lo que sí está.
 */
type Extras = { expectSaved?: Record<string, string>; expectNotContains?: string[] }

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
  })
  return errores
}

/**
 * Cada archivo (salvo `rate-limit.jsonl`, que usa la IP local por defecto) manda en todos sus pasos
 * su propio `cf-connecting-ip` del rango de documentación, para tener su propio balde de `RL_IP`.
 * Devuelve los problemas: pasos sin IP, IPs mezcladas en un archivo o compartidas entre archivos.
 */
const SIN_IP_PROPIA = new Set(['rate-limit.jsonl'])
const ipsUsadas = new Map<string, string>()
function revisarIp(archivo: string, texto: string): string[] {
  if (SIN_IP_PROPIA.has(archivo)) return []
  const ips = new Set(
    extrasPorLinea(texto).map((l: any) => String(l.headers?.['cf-connecting-ip'] ?? '(sin cf-connecting-ip)'))
  )
  if (ips.size !== 1 || ips.has('(sin cf-connecting-ip)')) {
    return [`  todos los pasos deben llevar el mismo cf-connecting-ip; hay: ${[...ips].join(', ')}`]
  }
  const ip = [...ips][0]!
  const otro = ipsUsadas.get(ip)
  ipsUsadas.set(ip, archivo)
  return otro ? [`  la IP ${ip} ya la usa ${otro}`] : []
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
  const proc = Bun.spawn(['bunx', 'hono', 'batch', '-'], {
    stdin: new Blob([texto]),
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
