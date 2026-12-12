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

const dir = process.argv[2] ?? 'test/http'
const files = readdirSync(dir)
  .filter((f) => f.endsWith('.jsonl'))
  .sort()

let fallo = false

for (const f of files) {
  const ruta = join(dir, f)
  const texto = await Bun.file(ruta).text()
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
