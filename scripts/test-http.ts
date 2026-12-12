import { readdirSync } from 'node:fs'
import { join } from 'node:path'

const dir = 'test/http'
const files = readdirSync(dir)
  .filter((f) => f.endsWith('.jsonl'))
  .sort()

let fallo = false

for (const f of files) {
  const ruta = join(dir, f)
  const proc = Bun.spawn(['bunx', 'hono', 'batch', '-'], {
    stdin: Bun.file(ruta),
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
  const malo = resumen.failed > 0
  console.log(`${malo ? 'FAIL' : 'ok'} ${ruta}: ${resumen.passed}/${resumen.total}`)
  for (const s of res.data.steps ?? []) {
    if (!s.pass) {
      console.log(`  ${s.method} ${s.path} -> ${s.status}`)
      console.log(`  ${JSON.stringify(s.diff)}`)
    }
  }
  if (malo) fallo = true
}

process.exit(fallo ? 1 : 0)
