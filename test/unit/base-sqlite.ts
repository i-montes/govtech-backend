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

type Valor = string | number | null

/**
 * D1 más completo sobre `node:sqlite` (`bind` con `all`/`raw`/`run`/`first` y `batch`), lo que
 * `drizzle-orm/d1` necesita para ejecutar las consultas reales de `src/db`.
 */
export function d1Drizzle(db: DatabaseSync): Pick<Env, 'DB'> {
  const filas = (sql: string, args: Valor[], arreglos: boolean) => {
    const stmt = db.prepare(sql)
    if (arreglos) stmt.setReturnArrays(true)
    return stmt.all(...args) as unknown[]
  }
  const preparar = (sql: string) => ({
    bind(...args: Valor[]) {
      return {
        sql,
        args,
        async run() {
          const r = db.prepare(sql).run(...args)
          return { success: true, results: [], meta: { changes: Number(r.changes) } }
        },
        async all() {
          return { success: true, results: filas(sql, args, false), meta: {} }
        },
        async raw() {
          return filas(sql, args, true)
        },
        async first() {
          return (db.prepare(sql).get(...args) as unknown) ?? null
        }
      }
    }
  })
  const DB = {
    prepare: preparar,
    async batch(stmts: { sql: string; args: Valor[] }[]) {
      return stmts.map((s) => {
        const p = db.prepare(s.sql)
        if (p.columns().length > 0) return { success: true, results: p.all(...s.args), meta: {} }
        p.run(...s.args)
        return { success: true, results: [], meta: {} }
      })
    }
  }
  return { DB } as unknown as Pick<Env, 'DB'>
}
