// Consulta de lectura sobre el D1 local (el mismo que usan `hono batch` y Vite). Para revisar cargas.
// Uso: bun scripts/consulta-local.ts "SELECT ..."
import { join, resolve } from 'node:path'
import { Miniflare } from 'miniflare'

const raiz = resolve(import.meta.dirname, '..')
const sql = process.argv[2]
if (!sql || !/^\s*(SELECT|WITH|PRAGMA)\b/i.test(sql)) {
  console.error('Uso: bun scripts/consulta-local.ts "SELECT ..." (sólo lectura)')
  process.exit(2)
}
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
  const db = await mf.getD1Database('DB')
  console.table((await db.prepare(sql).all()).results)
} finally {
  await mf.dispose()
}
