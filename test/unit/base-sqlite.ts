import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

/** Base en memoria con todas las migraciones aplicadas en orden y llaves foráneas activas (como D1). */
export function nuevaBase(): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  const dir = new URL('../../migrations/', import.meta.url)
  const archivos = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()
  for (const f of archivos) {
    const sql = readFileSync(new URL(f, dir), 'utf8')
    for (const sentencia of sql.split('--> statement-breakpoint')) {
      if (sentencia.trim()) db.exec(sentencia)
    }
  }
  db.exec('PRAGMA foreign_keys = ON')
  return db
}

/** Lo mínimo de la API de D1 (`prepare().bind().run()/first()`) sobre `node:sqlite`. */
export function d1Sobre(db: DatabaseSync): Pick<Env, 'DB'> {
  const DB = {
    prepare(sql: string) {
      const stmt = db.prepare(sql)
      return {
        bind(...args: (string | number | null)[]) {
          return {
            async run() {
              return stmt.run(...args)
            },
            async first() {
              return stmt.get(...args) ?? null
            }
          }
        }
      }
    }
  }
  return { DB } as unknown as Pick<Env, 'DB'>
}
