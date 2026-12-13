// Corre los workers de seguimiento contra el D1 local (como el cron diario), sin desplegar.
// Uso: bun scripts/seguimiento-local.ts [contratos|documentos|facturas|todo] [limite]
// Usa TYPESAFE_API_KEY del entorno si existe; sin ella, los contratos nuevos quedan `dudoso`.
import { join, resolve } from 'node:path'
import { Miniflare } from 'miniflare'
import { correrSeguimiento, TAREAS, type Tarea } from '../src/workers/seguimiento.ts'

const raiz = resolve(import.meta.dirname, '..')
const arg = process.argv[2] ?? 'todo'
const tareas = (arg === 'todo' ? Object.keys(TAREAS) : [arg]) as Tarea[]
const limite = Number(process.argv[3] ?? 5000)
const mf = new Miniflare({
  resourcePersistencePath: join(raiz, '.cloudflare/state/v3'),
  workers: [{
    config: {
      name: 'veridia', compatibilityDate: '2026-12-08',
      manifest: { mainModule: 'main.mjs', modules: { 'main.mjs': { type: 'esm', contents: 'export default { fetch() { return new Response(null) } }' } } },
      env: { DB: { type: 'd1', id: 'DB-veridia' } }
    }
  }]
})
try {
  const DB = await mf.getD1Database('DB')
  const env = { DB, TYPESAFE_API_KEY: process.env.TYPESAFE_API_KEY ?? '' } as unknown as Env
  for (const r of await correrSeguimiento(env, tareas, { limite })) {
    console.log(`${r.tarea}: ${r.nuevos} nuevos, ${r.actualizados} actualizados, ${r.errores} errores`)
    for (const d of r.detalle.slice(0, 5)) console.log(`   ${d}`)
  }
} finally {
  await mf.dispose()
}
