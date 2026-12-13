// Migra y siembra el D1 local que lee `hono batch` / Vite.
//
// `cf d1 migrations apply --local` exige un ID de base (UUID o hex de 32) y no acepta el
// nombre del binding. El plugin de Vite, en cambio, guarda el D1 local bajo el ID por
// defecto `<BINDING>-<worker>` ("DB-govtech-backend"), que `cf d1` no sabe direccionar. Para no
// fijar IDs en cloudflare.config.ts, este script abre ese mismo D1 con Miniflare sobre
// el mismo directorio de estado (.cloudflare/state/v3).
//
// En `seed` también sube a R2 local los objetos de `seed/r2/` (llave = ruta relativa), con el
// mismo ID por defecto del bucket (`ARCHIVOS-govtech-backend`).
//
// En `cargar` aplica los SQL que exporta el pipeline histórico (`python pipeline/exportar_d1.py`, en
// `datos/d1/`): upserts en orden de llaves foráneas; los datos del pipeline tienen prioridad.
//
// Uso: bun scripts/db-local.ts migrate | seed | cargar [--sinteticos]
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { Miniflare } from 'miniflare'

const WORKER = 'govtech-backend'
const BINDING = 'DB'
const R2 = 'ARCHIVOS'
const raiz = resolve(import.meta.dirname, '..')

function sentencias(sql: string, separador: RegExp): string[] {
  return sql
    .split(separador)
    .map((s) =>
      s
        .split('\n')
        .filter((l) => !l.trim().startsWith('--'))
        .join('\n')
        .trim()
    )
    .filter((s) => s.length > 0)
}

const modo = process.argv[2]
if (modo !== 'migrate' && modo !== 'seed' && modo !== 'cargar') {
  console.error('Uso: bun scripts/db-local.ts migrate | seed | cargar')
  process.exit(2)
}

const mf = new Miniflare({
  resourcePersistencePath: join(raiz, '.cloudflare/state/v3'),
  unsafeEnableSharedStorage: false,
  workers: [
    {
      config: {
        name: WORKER,
        compatibilityDate: '2026-12-08',
        manifest: {
          mainModule: 'main.mjs',
          modules: {
            'main.mjs': {
              type: 'esm',
              contents: 'export default { fetch() { return new Response(null) } }'
            }
          }
        },
        env: {
          [BINDING]: { type: 'd1', id: `${BINDING}-${WORKER}` },
          [R2]: { type: 'r2', name: `${R2}-${WORKER}` }
        }
      }
    }
  ]
})

try {
  const db = await mf.getD1Database(BINDING)
  await db.exec('PRAGMA foreign_keys = ON')

  if (modo === 'migrate') {
    await db.exec(
      'CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)'
    )
    const hechas = new Set(
      (await db.prepare('SELECT name FROM d1_migrations').all<{ name: string }>()).results.map(
        (r) => r.name
      )
    )
    const dir = join(raiz, 'migrations')
    const archivos = readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort()
    for (const f of archivos) {
      if (hechas.has(f)) continue
      const stmts = sentencias(readFileSync(join(dir, f), 'utf8'), /--> statement-breakpoint/)
      await db.batch([
        ...stmts.map((s) => db.prepare(s)),
        db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').bind(f)
      ])
      console.log(`migración aplicada: ${f} (${stmts.length} sentencias)`)
    }
    if (archivos.every((f) => hechas.has(f))) console.log('sin migraciones pendientes')
  } else if (modo === 'cargar') {
    // reales siempre; sintéticos (personas, negocios y sus ayudas de la simulación) sólo con --sinteticos
    const carpetas = ['datos/d1/reales', ...(process.argv.includes('--sinteticos') ? ['datos/d1/sinteticos'] : [])]
    for (const rel of carpetas) {
      const dir = join(raiz, rel)
      if (!existsSync(dir)) throw new Error(`No hay ${rel}: corre antes python pipeline/exportar_d1.py`)
      for (const f of readdirSync(dir).filter((f) => /\.sql(\.gz)?$/.test(f)).sort()) {
        const crudo = readFileSync(join(dir, f))
        const sqlTxt = f.endsWith('.gz') ? gunzipSync(crudo).toString('utf8') : crudo.toString('utf8')
        const stmts = sentencias(sqlTxt, /;\s*(?:\n|$)/)
        // de a 20 sentencias (de hasta ~90 KB) por lote, para no armar lotes gigantes
        for (let i = 0; i < stmts.length; i += 20) {
          await db.batch(stmts.slice(i, i + 20).map((s) => db.prepare(s)))
        }
        console.log(`cargado: ${rel}/${f} (${stmts.length} sentencias)`)
      }
    }
  } else {
    const dir = join(raiz, 'seed')
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      const stmts = sentencias(readFileSync(join(dir, f), 'utf8'), /;\s*(?:\n|$)/)
      await db.batch(stmts.map((s) => db.prepare(s)))
      console.log(`seed aplicado: ${f} (${stmts.length} sentencias)`)
    }
    const r2dir = join(raiz, 'seed/r2')
    if (existsSync(r2dir)) {
      const bucket = await mf.getR2Bucket(R2)
      for (const rel of readdirSync(r2dir, { recursive: true, encoding: 'utf8' })) {
        const ruta = join(r2dir, rel)
        if (!statSync(ruta).isFile()) continue
        const llave = rel.split(sep).join('/')
        await bucket.put(llave, readFileSync(ruta))
        console.log(`r2 local: ${llave}`)
      }
    }
  }
} finally {
  await mf.dispose()
}
