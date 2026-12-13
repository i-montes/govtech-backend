import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it } from 'vitest'

function nuevaBase(): DatabaseSync {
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

const usuario = (id: string, doc: string, tel: string, rol = 'operador') =>
  `INSERT INTO usuarios (id, rol, nombre, documento_hash, tipo_documento, fecha_expedicion_hash, telefono, estado, es_demo, creado_en)
   VALUES ('${id}', '${rol}', 'N', '${doc}', 'CC', 'f', '${tel}', 'activo', 0, '2026-01-01T00:00:00Z')`

describe('migraciones 0000 a 0004: esquema del operador', () => {
  let db: DatabaseSync
  beforeEach(() => {
    db = nuevaBase()
  })

  it('crea todas las tablas nuevas', () => {
    const filas = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
    const nombres = filas.map((f) => f.name)
    for (const t of [
      'usuarios', 'dispositivos', 'codigos_acceso', 'sesiones', 'puntos', 'tipos_apoyo',
      'compatibilidad_versiones', 'compatibilidad_reglas', 'jornadas', 'jornada_operadores',
      'lista_jornada', 'entregas_jornada'
    ]) {
      expect(nombres).toContain(t)
    }
  })

  it('usuarios.rol rechaza admin y acepta operador', () => {
    expect(() => db.exec(usuario('u0', 'd0', '+571', 'admin'))).toThrow()
    expect(() => db.exec(usuario('u1', 'd1', '+572'))).not.toThrow()
  })

  it('documento_hash y telefono son UNIQUE', () => {
    db.exec(usuario('u1', 'd1', '+572'))
    expect(() => db.exec(usuario('u2', 'd1', '+573'))).toThrow()
    expect(() => db.exec(usuario('u3', 'd3', '+572'))).toThrow()
  })

  it('dispositivos tiene UNIQUE (usuario_id, huella_hash)', () => {
    db.exec(usuario('u1', 'd1', '+572'))
    const ins = (id: string) =>
      `INSERT INTO dispositivos (id, usuario_id, huella_hash, estado, creado_en) VALUES ('${id}', 'u1', 'h', 'pendiente', '2026-01-01T00:00:00Z')`
    db.exec(ins('x1'))
    expect(() => db.exec(ins('x2'))).toThrow()
  })

  it('compatibilidad_reglas.resultado solo acepta compatible e incompatible', () => {
    db.exec("INSERT INTO tipos_apoyo (id, nombre, unidad) VALUES ('a', 'A', 'u'), ('b', 'B', 'u')")
    db.exec("INSERT INTO compatibilidad_versiones (version, publicada_en, huella) VALUES (1, '2026-01-01T00:00:00Z', 'h')")
    const ins = (r: string) =>
      `INSERT INTO compatibilidad_reglas (version, ya_recibio, va_a_recibir, resultado) VALUES (1, 'a', 'b', '${r}')`
    expect(() => db.exec(ins('quizas'))).toThrow()
    expect(() => db.exec(ins('compatible'))).not.toThrow()
  })

  it('lista_jornada tiene PK (jornada_id, clave)', () => {
    const pk = db.prepare("SELECT name, pk FROM pragma_table_info('lista_jornada') WHERE pk > 0 ORDER BY pk").all() as {
      name: string
    }[]
    expect(pk.map((c) => c.name)).toEqual(['jornada_id', 'clave'])
  })

  it('codigos_acceso tiene origen y los índices de consulta', () => {
    const cols = db.prepare("SELECT name FROM pragma_table_info('codigos_acceso')").all() as { name: string }[]
    expect(cols.map((c) => c.name)).toContain('origen')
    const idx = (t: string) =>
      (db.prepare(`SELECT name FROM pragma_index_list('${t}')`).all() as { name: string }[]).map((i) => i.name)
    expect(idx('codigos_acceso')).toContain('codigos_acceso_usuario_creado_idx')
    expect(idx('sesiones')).toContain('sesiones_usuario_idx')
  })
})
