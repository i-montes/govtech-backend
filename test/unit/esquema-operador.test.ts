import type { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it } from 'vitest'
import { nuevaBase } from './base-sqlite.ts'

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
      'lista_jornada', 'entregas_jornada', 'contadores_solicitud'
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

  it('contadores_solicitud.intentos solo acepta 0 a 3', () => {
    const ins = (id: string, n: number) =>
      `INSERT INTO contadores_solicitud (id, intentos, expira_en) VALUES ('${id}', ${n}, '2026-12-13T00:00:00.000Z')`
    expect(() => db.exec(ins('a', 4))).toThrow()
    expect(() => db.exec(ins('b', -1))).toThrow()
    expect(() => db.exec(ins('c', 3))).not.toThrow()
  })

  it('sesiones.jornada_id es nulo o una jornada existente (FK)', () => {
    db.exec(usuario('u1', 'd1', '+572'))
    db.exec(
      "INSERT INTO dispositivos (id, usuario_id, huella_hash, estado, creado_en) VALUES ('x1', 'u1', 'h', 'aprobado', '2026-01-01T00:00:00Z')"
    )
    const ins = (id: string, jornada: string) =>
      `INSERT INTO sesiones (id, usuario_id, dispositivo_id, jornada_id, hash, expira_en, creado_en)
       VALUES ('${id}', 'u1', 'x1', ${jornada}, 'h', '2026-01-02T00:00:00Z', '2026-01-01T00:00:00Z')`
    expect(() => db.exec(ins('s1', "'no_existe'"))).toThrow()
    expect(() => db.exec(ins('s2', 'NULL'))).not.toThrow()
    const fks = db.prepare("SELECT \"table\" AS t, \"from\" AS c FROM pragma_foreign_key_list('sesiones')").all() as {
      t: string
      c: string
    }[]
    expect(fks).toContainEqual({ t: 'jornadas', c: 'jornada_id' })
  })
})
