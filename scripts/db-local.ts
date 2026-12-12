// Migra y siembra el D1 local que lee `hono batch` / Vite.
//
// `cf d1 migrations apply --local` exige un ID de base (UUID o hex de 32) y no acepta el
// nombre del binding. El plugin de Vite, en cambio, guarda el D1 local bajo el ID por
// defecto `<BINDING>-<worker>` ("DB-veridia"), que `cf d1` no sabe direccionar. Para no
// fijar IDs en cloudflare.config.ts, este script abre ese mismo D1 con Miniflare sobre
// el mismo directorio de estado (.cloudflare/state/v3).
//
// Uso: bun scripts/db-local.ts migrate | seed
import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Miniflare } from 'miniflare'

const WORKER = 'veridia'
const BINDING = 'DB'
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
if (modo !== 'migrate' && modo !== 'seed') {
  console.error('Uso: bun scripts/db-local.ts migrate | seed')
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
        env: { [BINDING]: { type: 'd1', id: `${BINDING}-${WORKER}` } }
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
  } else {
    const dir = join(raiz, 'seed')
    for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
      const stmts = sentencias(readFileSync(join(dir, f), 'utf8'), /;\s*(?:\n|$)/)
      await db.batch(stmts.map((s) => db.prepare(s)))
      console.log(`seed aplicado: ${f} (${stmts.length} sentencias)`)
    }
  }
} finally {
  await mf.dispose()
}
