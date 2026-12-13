import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it } from 'vitest'
import { nuevaBase } from './base-sqlite.ts'

/** sha256 de las migraciones anteriores a la del panel (aplicadas o del PR de seguimiento): no pueden cambiar. */
const HUELLAS: Record<string, string> = {
  '0000_funny_maverick.sql': '4bace4d203ad377907dd81f9817735938540bb836c2615baf9cf1d2d2738cfcb',
  '0001_k_anonimato_personas_distintas.sql': 'd9ab817608cba91a495ed623af37f4839607d7dd17508b192fa66d37bb345622',
  '0002_indices_beneficiarios.sql': '39fbc98221aef51cc3510527c840e3be2c72db9ef7850ee4c84739dc4948ad04',
  '0003_k_anonimato_solo_id_protegido.sql': '2fb3ed5a383fd8ac20f2601778ae7facaa7ebeb6f70dc5f5d11211ce5359d327',
  '0004_operador.sql': 'b3d1f55f09f8f5db9771e0ef514e0d14257258262370c4daf27809dda0bffbcf',
  '0004_seguimiento_apoyos.sql': '3273f0fb3f27811e49d5dcc3408e035a787f48bdf65f66500ef4cf9b13aef43c',
  '0005_actos_asignacion.sql': '8b4ccff3fc988ace0f0c02b7b37429a35f33ca0b6abb509545ed26a7b028ed11',
  '0006_territorio.sql': '43cf3fd1db0cb418829214e949f2ac147a776369a78a84d94bf140a01b548edf',
  '0007_diseno_parte_1.sql': 'c5b75af8a7f936ba2f79d51b9ebda70ebd9b793264ded6fffedcf1f04e9fd7e9'
}

const usuario = (id: string, doc: string, tel: string, correo: string | null, rol = 'funcionario') =>
  `INSERT INTO usuarios (id, rol, nombre, documento_hash, tipo_documento, fecha_expedicion_hash, telefono, correo, estado, es_demo, creado_en)
   VALUES ('${id}', '${rol}', 'N', '${doc}', 'CC', 'f', '${tel}', ${correo === null ? 'NULL' : `'${correo}'`}, 'activo', 0, '2026-01-01T00:00:00Z')`

describe('migración 0009: esquema del panel', () => {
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

  it('0009 es solo aditiva y las migraciones ya aplicadas conservan su contenido', () => {
    const sql = readFileSync(new URL('../../migrations/0009_panel.sql', import.meta.url), 'utf8')
    const sentencias = sql.split('--> statement-breakpoint').map((s) => s.trim()).filter(Boolean)
    for (const s of sentencias) {
      expect(s).toMatch(/^(ALTER TABLE `?\w+`? ADD( COLUMN)?|CREATE TABLE|CREATE (UNIQUE )?INDEX)/i)
    }
    for (const [archivo, huella] of Object.entries(HUELLAS)) {
      const contenido = readFileSync(new URL(`../../migrations/${archivo}`, import.meta.url))
      expect(createHash('sha256').update(contenido).digest('hex'), archivo).toBe(huella)
    }
  })
})
