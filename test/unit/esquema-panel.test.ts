import { execFileSync } from 'node:child_process'
import type { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it } from 'vitest'
import { nuevaBase } from './base-sqlite.ts'

const usuario = (id: string, doc: string, tel: string, correo: string | null, rol = 'funcionario') =>
  `INSERT INTO usuarios (id, rol, nombre, documento_hash, tipo_documento, fecha_expedicion_hash, telefono, correo, estado, es_demo, creado_en)
   VALUES ('${id}', '${rol}', 'N', '${doc}', 'CC', 'f', '${tel}', ${correo === null ? 'NULL' : `'${correo}'`}, 'activo', 0, '2026-01-01T00:00:00Z')`

describe('migración 0005: esquema del panel', () => {
  let db: DatabaseSync
  beforeEach(() => {
    db = nuevaBase()
  })

  it('usuarios.correo existe, es único si no es nulo y admite varios NULL', () => {
    db.exec(usuario('u1', 'd1', '+571', 'a@x.co'))
    expect(() => db.exec(usuario('u2', 'd2', '+572', 'a@x.co'))).toThrow()
    expect(() => db.exec(usuario('u3', 'd3', '+573', null))).not.toThrow()
    expect(() => db.exec(usuario('u4', 'd4', '+574', null))).not.toThrow()
  })

  it('codigos_panel.intentos solo acepta 0 a 3', () => {
    db.exec(usuario('u1', 'd1', '+571', 'a@x.co'))
    const ins = (n: number) =>
      `INSERT INTO codigos_panel (id, usuario_id, codigo_hash, expira_en, intentos, creado_en) VALUES ('c${n}', 'u1', 'h', 'x', ${n}, 'x')`
    expect(() => db.exec(ins(4))).toThrow()
    expect(() => db.exec(ins(-1))).toThrow()
    expect(() => db.exec(ins(3))).not.toThrow()
  })

  it('bitacora_accesos.evento rechaza otro y acepta los cinco eventos', () => {
    const ins = (e: string) =>
      `INSERT INTO bitacora_accesos (id, usuario_id, evento, origen, creado_en) VALUES ('${e}', NULL, '${e}', 'o', 'x')`
    expect(() => db.exec(ins('otro'))).toThrow()
    for (const e of ['codigo_solicitado', 'codigo_fallido', 'ingreso', 'bloqueo', 'cierre']) {
      expect(() => db.exec(ins(e))).not.toThrow()
    }
  })

  it('sesiones_panel.usuario_id rechaza un usuario desconocido', () => {
    const ins = (u: string) =>
      `INSERT INTO sesiones_panel (id, usuario_id, hash, expira_en, creado_en) VALUES ('s', '${u}', 'h', 'x', 'x')`
    expect(() => db.exec(ins('nadie'))).toThrow()
    db.exec(usuario('u1', 'd1', '+571', 'a@x.co'))
    expect(() => db.exec(ins('u1'))).not.toThrow()
  })

  it('0005 es solo aditiva y 0000 a 0004 no cambian respecto de HEAD', () => {
    const sql = execFileSync('cat', ['migrations/0005_panel.sql'], { encoding: 'utf8' })
    const sentencias = sql.split('--> statement-breakpoint').map((s) => s.trim()).filter(Boolean)
    for (const s of sentencias) {
      expect(s).toMatch(/^(ALTER TABLE `?\w+`? ADD( COLUMN)?|CREATE TABLE|CREATE (UNIQUE )?INDEX)/i)
    }
    const diff = execFileSync('git', ['diff', 'HEAD', '--stat', '--', 'migrations/0000_funny_maverick.sql',
      'migrations/0001_k_anonimato_personas_distintas.sql', 'migrations/0002_indices_beneficiarios.sql',
      'migrations/0003_k_anonimato_solo_id_protegido.sql', 'migrations/0004_operador.sql'], { encoding: 'utf8' })
    expect(diff).toBe('')
  })
})
