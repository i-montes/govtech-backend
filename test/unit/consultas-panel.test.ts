import type { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  consumirCodigoPanel,
  crearCodigoPanel,
  idsSesionesPanelVivas,
  insertarCuentaPanel,
  insertarSesionPanel,
  listarBitacora,
  obtenerUsuarioPorCorreo,
  registrarAcceso,
  registrarIntentoFallidoPanel
} from '../../src/db/panel.ts'
import { d1Drizzle, nuevaBase } from './base-sqlite.ts'

const AHORA = '2026-06-01T12:00:00.000Z'
const ANTES = '2026-06-01T11:00:00.000Z'
const DESPUES = '2026-06-01T13:00:00.000Z'

let db: DatabaseSync
let env: Pick<Env, 'DB'>

const cuenta = (id: string, correo: string, entidadId: string | null, n: number) => ({
  id,
  rol: 'funcionario' as const,
  entidadId,
  nombre: `Nombre ${id}`,
  correo,
  telefono: `+57300000${n}`,
  documentoHash: `doc${n}`,
  tipoDocumento: 'CC' as const,
  fechaExpedicionHash: 'f',
  esDemo: 0 as const,
  creadoEn: ANTES
})

beforeEach(async () => {
  db = nuevaBase()
  env = d1Drizzle(db)
  db.exec(`INSERT INTO entidades (id, nombre, tipo) VALUES ('e1','E1','alcaldia'), ('e2','E2','alcaldia')`)
  await insertarCuentaPanel(env, cuenta('u1', 'a@e1.co', 'e1', 1))
  await insertarCuentaPanel(env, cuenta('u2', 'b@e2.co', 'e2', 2))
})

const codigo = (id: string, expiraEn = DESPUES) =>
  crearCodigoPanel(env, { id, usuarioId: 'u1', codigoHash: 'h', expiraEn, creadoEn: ANTES, origen: null })

describe('consumirCodigoPanel', () => {
  it('consume una vez; el segundo intento da false', async () => {
    await codigo('c1')
    expect(await consumirCodigoPanel(env, 'c1', AHORA)).toBe(true)
    expect(await consumirCodigoPanel(env, 'c1', AHORA)).toBe(false)
  })

  it('un código vencido da false', async () => {
    await codigo('c1', ANTES)
    expect(await consumirCodigoPanel(env, 'c1', AHORA)).toBe(false)
  })

  it('un código ya usado (invalidado por uno nuevo) da false', async () => {
    await codigo('c1')
    await codigo('c2')
    expect(await consumirCodigoPanel(env, 'c1', AHORA)).toBe(false)
    expect(await consumirCodigoPanel(env, 'c2', AHORA)).toBe(true)
  })

  it('un código con 3 intentos da false', async () => {
    await codigo('c1')
    for (let i = 0; i < 3; i++) await registrarIntentoFallidoPanel(env, 'c1')
    expect(await consumirCodigoPanel(env, 'c1', AHORA)).toBe(false)
  })
})

describe('registrarIntentoFallidoPanel', () => {
  it('suma 1, 2, 3 y después devuelve null sin pasar de 3', async () => {
    await codigo('c1')
    expect(await registrarIntentoFallidoPanel(env, 'c1')).toBe(1)
    expect(await registrarIntentoFallidoPanel(env, 'c1')).toBe(2)
    expect(await registrarIntentoFallidoPanel(env, 'c1')).toBe(3)
    expect(await registrarIntentoFallidoPanel(env, 'c1')).toBeNull()
    expect(db.prepare("SELECT intentos FROM codigos_panel WHERE id='c1'").get()).toEqual({ intentos: 3 })
  })

  it('un id desconocido da null', async () => {
    expect(await registrarIntentoFallidoPanel(env, 'nada')).toBeNull()
  })
})

describe('listarBitacora', () => {
  beforeEach(async () => {
    const ev = (id: string, usuarioId: string | null, evento: 'ingreso' | 'cierre' | 'codigo_fallido', t: string) =>
      registrarAcceso(env, { id, usuarioId, evento, origen: 'secreto-origen', creadoEn: t })
    await ev('a1', 'u1', 'ingreso', '2026-06-01T10:00:00.000Z')
    await ev('a2', 'u2', 'ingreso', '2026-06-01T10:01:00.000Z')
    await ev('a3', null, 'codigo_fallido', '2026-06-01T10:02:00.000Z')
    await ev('a4', 'u1', 'cierre', '2026-06-01T10:03:00.000Z')
  })

  it('con entidad lista solo los de esa entidad y oculta los sin usuario', async () => {
    const r = await listarBitacora(env, { entidadId: 'e1', pagina: 1, porPagina: 10 })
    expect(r.map((x) => x.evento)).toEqual(['cierre', 'ingreso'])
    expect(r.every((x) => x.usuario?.nombre === 'Nombre u1')).toBe(true)
  })

  it('con null lista todos, del más reciente al más antiguo, y el sin usuario sale con usuario null', async () => {
    const r = await listarBitacora(env, { entidadId: null, pagina: 1, porPagina: 10 })
    expect(r.map((x) => x.creado_en)).toEqual([
      '2026-06-01T10:03:00.000Z',
      '2026-06-01T10:02:00.000Z',
      '2026-06-01T10:01:00.000Z',
      '2026-06-01T10:00:00.000Z'
    ])
    expect(r[1].usuario).toBeNull()
    expect(r[0].usuario).toEqual({ nombre: 'Nombre u1', rol: 'funcionario' })
  })

  it('pagina', async () => {
    const p1 = await listarBitacora(env, { entidadId: null, pagina: 1, porPagina: 3 })
    const p2 = await listarBitacora(env, { entidadId: null, pagina: 2, porPagina: 3 })
    expect(p1).toHaveLength(3)
    expect(p2).toHaveLength(1)
    expect(p2[0].creado_en).toBe('2026-06-01T10:00:00.000Z')
  })

  it('ninguna fila trae origen ni correo', async () => {
    for (const entidadId of [null, 'e1']) {
      const r = await listarBitacora(env, { entidadId, pagina: 1, porPagina: 10 })
      const texto = JSON.stringify(r)
      expect(texto).not.toContain('secreto-origen')
      expect(texto).not.toContain('@')
      for (const fila of r) {
        expect(Object.keys(fila).sort()).toEqual(['creado_en', 'evento', 'usuario'])
        if (fila.usuario) expect(Object.keys(fila.usuario).sort()).toEqual(['nombre', 'rol'])
      }
    }
  })
})

describe('idsSesionesPanelVivas', () => {
  it('excluye las revocadas y las vencidas', async () => {
    const s = (id: string, expiraEn: string) =>
      insertarSesionPanel(env, { id, usuarioId: 'u1', hash: 'h', expiraEn, creadoEn: ANTES })
    await s('viva', DESPUES)
    await s('vencida', ANTES)
    await s('revocada', DESPUES)
    await s('otra', DESPUES)
    db.exec("UPDATE sesiones_panel SET revocada_en = '2026-06-01T11:30:00.000Z' WHERE id = 'revocada'")
    db.exec("UPDATE sesiones_panel SET usuario_id = 'u2' WHERE id = 'otra'")
    expect(await idsSesionesPanelVivas(env, 'u1', AHORA)).toEqual(['viva'])
  })
})

describe('insertarCuentaPanel', () => {
  it('devuelve true al insertar y false con el correo duplicado', async () => {
    expect(await insertarCuentaPanel(env, cuenta('u3', 'c@e1.co', 'e1', 3))).toBe(true)
    expect(await insertarCuentaPanel(env, cuenta('u4', 'c@e1.co', 'e1', 4))).toBe(false)
    expect(await obtenerUsuarioPorCorreo(env, 'c@e1.co')).toMatchObject({ id: 'u3', rol: 'funcionario' })
    expect(db.prepare("SELECT count(*) AS n FROM usuarios WHERE id='u4'").get()).toEqual({ n: 0 })
  })

  it('devuelve false con id, documento o teléfono repetidos', async () => {
    expect(await insertarCuentaPanel(env, cuenta('u1', 'x@e1.co', 'e1', 9))).toBe(false)
    expect(await insertarCuentaPanel(env, { ...cuenta('u5', 'y@e1.co', 'e1', 5), documentoHash: 'doc1' })).toBe(false)
    expect(await insertarCuentaPanel(env, { ...cuenta('u6', 'z@e1.co', 'e1', 6), telefono: '+573000001' })).toBe(false)
  })
})
