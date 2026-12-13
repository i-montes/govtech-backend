// Carga en el D1 remoto los SQL que exporta el pipeline histórico (datos/d1/reales y, con --sinteticos, la demo).
// Usa la API HTTP de D1 (una sentencia de hasta ~90 KB por petición). La corre una persona con acceso a la cuenta.
//
//   DATABASE_ID=<uuid> CLOUDFLARE_ACCOUNT_ID=<id> CLOUDFLARE_API_TOKEN=<token con permiso D1:Edit> \
//     bun scripts/cargar-remoto.ts [--sinteticos] [--confirmar]
//
// Sin --confirmar sólo muestra qué cargaría (archivos y sentencias). Aplica antes las migraciones
// (`bun run migrate:remote`). Los upserts no borran nada: se puede correr de nuevo.
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'

const raiz = resolve(import.meta.dirname, '..')
const confirmar = process.argv.includes('--confirmar')
const carpetas = ['datos/d1/reales', ...(process.argv.includes('--sinteticos') ? ['datos/d1/sinteticos'] : [])]
const { DATABASE_ID, CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN } = process.env
if (confirmar && (!DATABASE_ID || !CLOUDFLARE_ACCOUNT_ID || !CLOUDFLARE_API_TOKEN)) {
  console.error('Faltan DATABASE_ID, CLOUDFLARE_ACCOUNT_ID o CLOUDFLARE_API_TOKEN en el entorno.')
  process.exit(2)
}

const sentencias = (sql: string) =>
  sql
    .split(/;\s*(?:\n|$)/)
    .map((s) => s.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n').trim())
    .filter(Boolean)

let total = 0
for (const rel of carpetas) {
  for (const f of readdirSync(join(raiz, rel)).filter((f) => f.endsWith('.sql.gz')).sort()) {
    const stmts = sentencias(gunzipSync(readFileSync(join(raiz, rel, f))).toString('utf8'))
    total += stmts.length
    if (!confirmar) {
      console.log(`(simulación) ${rel}/${f}: ${stmts.length} sentencias`)
      continue
    }
    for (const sql of stmts) {
      const res = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/d1/database/${DATABASE_ID}/query`,
        { method: 'POST', headers: { authorization: `Bearer ${CLOUDFLARE_API_TOKEN}`, 'content-type': 'application/json' },
          body: JSON.stringify({ sql }) }
      )
      if (!res.ok) {
        // sin el cuerpo de la sentencia en el log: sólo el archivo y el código
        console.error(`falló ${rel}/${f}: ${res.status} ${(await res.text()).slice(0, 300)}`)
        process.exit(1)
      }
    }
    console.log(`cargado ${rel}/${f}: ${stmts.length} sentencias`)
  }
}
console.log(`${confirmar ? 'Cargadas' : 'Se cargarían'} ${total} sentencias.${confirmar ? '' : ' Agrega --confirmar para cargarlas.'}`)
