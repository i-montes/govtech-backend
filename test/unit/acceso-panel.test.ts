import type { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { asegurarDemo } from '../../src/services/demo-operador.ts'
import { enviarCorreo } from '../../src/services/correo.ts'
import { enviarTexto } from '../../src/services/whatsapp.ts'
import { insertarCuentaPanel } from '../../src/db/panel.ts'
import {
  CODIGO_DEMO_PANEL,
  codigoAleatorioPanel,
  solicitarCodigoPanel,
  verificarCodigoPanel
} from '../../src/services/acceso-panel.ts'
import { celularFalso, correoEnmascarado, formatoSesion, parsearSesion } from '../../src/services/sesion-token.ts'
import { d1Drizzle, nuevaBase } from './base-sqlite.ts'

vi.mock('../../src/services/correo.ts', () => ({ enviarCorreo: vi.fn(async () => {}) }))
vi.mock('../../src/services/whatsapp.ts', () => ({ enviarTexto: vi.fn(async () => {}) }))

const AHORA = Date.UTC(2026, 5, 1, 12, 0)

let db: DatabaseSync
let env: Env
let pendientes: Promise<unknown>[]
const ctx = { waitUntil: (p: Promise<unknown>) => void pendientes.push(p) }
const esperar = async () => {
  await Promise.all(pendientes)
  pendientes = []
}

const cuenta = (id: string, correo: string, n: number, esDemo: 0 | 1 = 0) => ({
  id,
  rol: 'funcionario' as const,
  entidadId: 'e1',
  nombre: `Nombre ${id}`,
  correo,
  telefono: `+57300000${n}`,
  documentoHash: `doc${n}`,
  tipoDocumento: 'CC' as const,
  fechaExpedicionHash: 'f',
  esDemo,
  creadoEn: '2026-01-01T00:00:00.000Z'
})

const solicitar = (correo: string, ahoraMs = AHORA) =>
  solicitarCodigoPanel(env, ctx, { correo, origen: 'origen', ahoraMs })

/** Pide un código y, como no se puede leer el de una cuenta real, lo fija en la fila. */
async function codigoConocido(correo: string, codigo: string, ahoraMs = AHORA) {
  const r = await solicitar(correo, ahoraMs)
  await esperar()
  const { hmacHex } = await import('../../src/lib/crypto.ts')
  const hash = await hmacHex(env.TOKEN_PEPPER, `${r.solicitud}:${codigo}`)
  db.prepare('UPDATE codigos_panel SET codigo_hash = ? WHERE id = ?').run(hash, r.solicitud)
  return r
}

const verificar = (solicitud: string, codigo: string, ahoraMs = AHORA) =>
  verificarCodigoPanel(env, ctx, { solicitud, codigo, origen: 'origen', ahoraMs })

beforeEach(async () => {
  pendientes = []
  db = nuevaBase()
  env = {
    ...d1Drizzle(db),
    HMAC_SECRET: 'hmac-de-prueba',
    TOKEN_PEPPER: 'pepper-de-prueba',
    BASE_URL: 'http://localhost:5173'
  } as unknown as Env
  db.exec(`INSERT INTO entidades (id, nombre, tipo, nit) VALUES ('e1','Alcaldía','alcaldia','890399011-3')`)
  await insertarCuentaPanel(env, cuenta('u1', 'real@cali.gov.co', 1))
  await insertarCuentaPanel(env, cuenta('demo', 'demo@cali.gov.co', 2, 1))
  db.exec(
    `INSERT INTO usuarios (id, rol, nombre, documento_hash, tipo_documento, fecha_expedicion_hash, telefono, correo, estado, es_demo, creado_en)
     VALUES ('op', 'operador', 'Op', 'docop', 'CC', 'f', '+573000009', 'operador@cali.gov.co', 'activo', 0, '2026-01-01T00:00:00.000Z')`
  )
  vi.mocked(enviarCorreo).mockClear()
  vi.mocked(enviarTexto).mockClear()
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

describe('piezas', () => {
  it('codigoAleatorioPanel da 6 dígitos', () => {
    for (let i = 0; i < 50; i++) expect(codigoAleatorioPanel()).toMatch(/^\d{6}$/)
  })

  it('correoEnmascarado normaliza y no revela el largo', () => {
    expect(correoEnmascarado(' Nombre@Cali.gov.co ')).toBe('n*****@cali.gov.co')
    expect(correoEnmascarado('a@x.co')).toBe('a*****@x.co')
  })

  it('formatoSesion y parsearSesion respetan el prefijo', () => {
    const secreto = 'A'.repeat(43)
    expect(formatoSesion('abcdefghij012345', secreto)).toBe(`vso_abcdefghij012345_${secreto}`)
    const vsp = formatoSesion('abcdefghij012345', secreto, 'vsp')
    expect(parsearSesion(vsp, 'vsp')).toEqual({ id: 'abcdefghij012345', secreto })
    expect(parsearSesion(vsp)).toBeNull()
    expect(parsearSesion(vsp, 'vso')).toBeNull()
    expect(parsearSesion(`vso_abcdefghij012345_${secreto}`, 'vsp')).toBeNull()
  })
})

describe('solicitarCodigoPanel', () => {
  it('existente, inexistente y operador responden con las mismas claves e intentos_max 3', async () => {
    const rs = [
      await solicitar('real@cali.gov.co'),
      await solicitar('nadie@ejemplo.gov.co'),
      await solicitar('operador@cali.gov.co')
    ]
    await esperar()
    for (const r of rs) {
      expect(Object.keys(r).sort()).toEqual(['enviado_a', 'expira_en', 'intentos_max', 'solicitud'])
      expect(Object.keys(r.enviado_a).sort()).toEqual(['celular', 'correo'])
      expect(r.intentos_max).toBe(3)
      expect(r.solicitud).toMatch(/^[a-z0-9]{16}$/)
      expect(r.enviado_a.celular).toMatch(/^\*\*\*\d{4}$/)
    }
    expect(rs[0]!.enviado_a.celular).toBe('***0001')
    expect(rs[1]!.enviado_a.celular).toBe(await celularFalso(env, 'nadie@ejemplo.gov.co'))
    expect(rs[2]!.enviado_a.celular).toBe(await celularFalso(env, 'operador@cali.gov.co'))
    expect(rs[1]!.enviado_a.correo).toBe('n*****@ejemplo.gov.co')
  })

  it('solo la cuenta real guarda un código; las demás se anclan en contadores_solicitud', async () => {
    const real = await solicitar('real@cali.gov.co')
    const nadie = await solicitar('nadie@ejemplo.gov.co')
    const op = await solicitar('operador@cali.gov.co')
    await esperar()
    const ids = (t: string) => (db.prepare(`SELECT id FROM ${t}`).all() as { id: string }[]).map((r) => r.id)
    expect(ids('codigos_panel')).toEqual([real.solicitud])
    expect(ids('contadores_solicitud').sort()).toEqual([nadie.solicitud, op.solicitud].sort())
  })

  it('una cuenta desactivada responde con celular falso y sin código', async () => {
    db.exec(`UPDATE usuarios SET estado = 'desactivado' WHERE id = 'u1'`)
    const r = await solicitar('real@cali.gov.co')
    await esperar()
    expect(r.enviado_a.celular).toBe(await celularFalso(env, 'real@cali.gov.co'))
    expect(db.prepare('SELECT count(*) n FROM codigos_panel').get()).toEqual({ n: 0 })
  })

  it('el sexto código en una hora no escribe fila y responde igual', async () => {
    for (let i = 0; i < 5; i++) await solicitar('real@cali.gov.co', AHORA + i)
    await esperar()
    expect(db.prepare('SELECT count(*) n FROM codigos_panel').get()).toEqual({ n: 5 })
    const sexto = await solicitar('real@cali.gov.co', AHORA + 10)
    await esperar()
    expect(db.prepare('SELECT count(*) n FROM codigos_panel').get()).toEqual({ n: 5 })
    expect(sexto.enviado_a.celular).toBe('***0001')
  })

  it('la bitácora no guarda correo ni código', async () => {
    await solicitar('real@cali.gov.co')
    await solicitar('nadie@ejemplo.gov.co')
    await esperar()
    const filas = db.prepare('SELECT * FROM bitacora_accesos').all()
    expect(filas).toHaveLength(2)
    for (const f of filas) {
      expect(Object.keys(f).sort()).toEqual(['creado_en', 'evento', 'id', 'origen', 'usuario_id'])
      for (const v of Object.values(f)) {
        const t = String(v)
        for (const secreto of ['real@cali.gov.co', 'nadie@ejemplo.gov.co', 'cali.gov.co', 'ejemplo', CODIGO_DEMO_PANEL]) {
          expect(t).not.toContain(secreto)
        }
      }
    }
    expect(filas.map((f) => f.usuario_id).sort()).toEqual([null, 'u1'])
  })
})

describe('verificarCodigoPanel', () => {
  it('la cuenta demo entra con 123456 y recibe un vsp_ válido de 8 horas', async () => {
    const r = await solicitar('demo@cali.gov.co')
    await esperar()
    const v = await verificar(r.solicitud, CODIGO_DEMO_PANEL)
    await esperar()
    expect(v.ok).toBe(true)
    if (!v.ok) return
    expect(v.token.startsWith('vsp_')).toBe(true)
    expect(parsearSesion(v.token, 'vsp')).not.toBeNull()
    expect(v.expiraEn).toBe(new Date(AHORA + 8 * 3600_000).toISOString())
    expect(v.usuario).toEqual({
      nombre: 'Nombre demo',
      rol: 'funcionario',
      entidad: { id: 'e1', nombre: 'Alcaldía', nit: '890399011-3' }
    })
    expect(db.prepare('SELECT count(*) n FROM sesiones_panel').get()).toEqual({ n: 1 })
    expect(db.prepare(`SELECT evento FROM bitacora_accesos WHERE evento = 'ingreso'`).all()).toHaveLength(1)
  })

  it('un código errado resta un intento; el acierto no se puede repetir', async () => {
    const r = await codigoConocido('real@cali.gov.co', '654321')
    expect(await verificar(r.solicitud, '000000')).toEqual({ ok: false, intentosRestantes: 2 })
    expect((await verificar(r.solicitud, '654321')).ok).toBe(true)
    expect(await verificar(r.solicitud, '654321')).toMatchObject({ ok: false })
  })

  it('un código vencido falla', async () => {
    const r = await codigoConocido('real@cali.gov.co', '654321')
    expect(await verificar(r.solicitud, '654321', AHORA + 11 * 60_000)).toMatchObject({ ok: false })
  })

  it('una solicitud desconocida cuenta intentos como una falsa y llega a 0', async () => {
    const solicitud = 'zzzzzzzzzzzzzzzz'
    const restantes = []
    for (let i = 0; i < 4; i++) {
      const v = await verificar(solicitud, '000000')
      restantes.push(v.ok ? -1 : v.intentosRestantes)
    }
    expect(restantes).toEqual([2, 1, 0, 0])
  })

  it('tres fallos en una solicitud real bloquean 15 minutos, con la misma respuesta que una falsa', async () => {
    const r = await codigoConocido('real@cali.gov.co', '654321')
    const restantes = []
    for (let i = 0; i < 3; i++) {
      const v = await verificar(r.solicitud, '000000')
      restantes.push(v.ok ? -1 : v.intentosRestantes)
    }
    await esperar()
    expect(restantes).toEqual([2, 1, 0])
    // Con el tope agotado, ni el código correcto entra.
    expect(await verificar(r.solicitud, '654321')).toEqual({ ok: false, intentosRestantes: 0 })
    const u = db.prepare(`SELECT bloqueado_hasta FROM usuarios WHERE id = 'u1'`).get() as { bloqueado_hasta: string }
    expect(u.bloqueado_hasta).toBe(new Date(AHORA + 15 * 60_000).toISOString())
    expect(db.prepare(`SELECT evento FROM bitacora_accesos WHERE evento = 'bloqueo'`).all()).toHaveLength(1)

    // R-P4: bloqueada, /codigo muestra el MISMO celular real, no guarda código y se ancla como falsa.
    const siguiente = await solicitar('real@cali.gov.co', AHORA + 60_000)
    await esperar()
    expect(siguiente.enviado_a.celular).toBe('***0001')
    expect(db.prepare('SELECT count(*) n FROM codigos_panel').get()).toEqual({ n: 1 })
    expect(db.prepare('SELECT id FROM contadores_solicitud WHERE id = ?').get(siguiente.solicitud)).toBeTruthy()
    expect(await verificar(siguiente.solicitud, CODIGO_DEMO_PANEL)).toEqual({ ok: false, intentosRestantes: 2 })

    // Pasado el bloqueo, vuelve a emitir códigos.
    await solicitar('real@cali.gov.co', AHORA + 16 * 60_000)
    await esperar()
    expect(db.prepare('SELECT count(*) n FROM codigos_panel').get()).toEqual({ n: 2 })
  })

  it('R-P9: una cuenta demo no tiene tope por hora; la real sí (5)', async () => {
    for (let i = 0; i < 7; i++) {
      const r = await solicitar('demo@cali.gov.co', AHORA + i * 1000)
      await esperar()
      expect(await verificar(r.solicitud, CODIGO_DEMO_PANEL, AHORA + i * 1000)).toMatchObject({ ok: true })
    }
    expect(db.prepare(`SELECT count(*) n FROM codigos_panel WHERE usuario_id = 'demo'`).get()).toEqual({ n: 7 })
    for (let i = 0; i < 6; i++) {
      await solicitar('real@cali.gov.co', AHORA + i * 1000)
      await esperar()
    }
    expect(db.prepare(`SELECT count(*) n FROM codigos_panel WHERE usuario_id = 'u1'`).get()).toEqual({ n: 5 })
  })

  it('nunca bloquea una cuenta demo: tres fallos no ponen bloqueado_hasta y 123456 sigue sirviendo', async () => {
    const r = await solicitar('demo@cali.gov.co')
    await esperar()
    for (let i = 0; i < 3; i++) await verificar(r.solicitud, '000000')
    await esperar()
    expect(db.prepare(`SELECT bloqueado_hasta FROM usuarios WHERE id = 'demo'`).get()).toEqual({ bloqueado_hasta: null })
    const otra = await solicitar('demo@cali.gov.co', AHORA + 1000)
    await esperar()
    expect((await verificar(otra.solicitud, CODIGO_DEMO_PANEL, AHORA + 1000)).ok).toBe(true)
  })

  it('una cuenta desactivada tras pedir el código no entra y se ve como un fallo más', async () => {
    const r = await codigoConocido('real@cali.gov.co', '654321')
    db.exec(`UPDATE usuarios SET estado = 'desactivado' WHERE id = 'u1'`)
    expect(await verificar(r.solicitud, '654321')).toMatchObject({ ok: false })
    expect(db.prepare('SELECT count(*) n FROM sesiones_panel').get()).toEqual({ n: 0 })
  })
})

describe('bitácora (R-P5)', () => {
  const eventos = () =>
    db.prepare('SELECT evento, usuario_id FROM bitacora_accesos ORDER BY rowid').all() as {
      evento: string
      usuario_id: string | null
    }[]

  it('un /verificar falso registra codigo_fallido sin usuario', async () => {
    await verificar('zzzzzzzzzzzzzzzz', '000000')
    await esperar()
    expect(eventos()).toEqual([{ evento: 'codigo_fallido', usuario_id: null }])
  })

  it('/codigo de una cuenta bloqueada o desactivada se atribuye a ella; el operador y los desconocidos, a nadie', async () => {
    db.exec(`UPDATE usuarios SET bloqueado_hasta = '2099-01-01T00:00:00.000Z' WHERE id = 'u1'`)
    await solicitar('real@cali.gov.co')
    db.exec(`UPDATE usuarios SET bloqueado_hasta = NULL, estado = 'desactivado' WHERE id = 'u1'`)
    await solicitar('real@cali.gov.co')
    await solicitar('operador@cali.gov.co')
    await solicitar('nadie@ejemplo.gov.co')
    await esperar()
    expect(eventos().map((e) => e.usuario_id)).toEqual(['u1', 'u1', null, null])
  })
})

describe('sin envío (R-P4)', () => {
  beforeEach(() => {
    env = { ...env, BASE_URL: 'https://veridia.example', CORREO_REMITENTE: 'x@veridia.example' } as unknown as Env
  })

  it('una cuenta real sí envía por correo y WhatsApp (control)', async () => {
    await solicitar('real@cali.gov.co')
    await esperar()
    expect(enviarCorreo).toHaveBeenCalledTimes(1)
    expect(enviarTexto).toHaveBeenCalledTimes(1)
  })

  it('bloqueada, operador, desactivada y desconocida no envían nada', async () => {
    db.exec(`UPDATE usuarios SET bloqueado_hasta = '2099-01-01T00:00:00.000Z' WHERE id = 'u1'`)
    await solicitar('real@cali.gov.co')
    await solicitar('operador@cali.gov.co')
    await solicitar('nadie@ejemplo.gov.co')
    db.exec(`UPDATE usuarios SET bloqueado_hasta = NULL, estado = 'desactivado' WHERE id = 'u1'`)
    await solicitar('real@cali.gov.co')
    await esperar()
    expect(enviarCorreo).not.toHaveBeenCalled()
    expect(enviarTexto).not.toHaveBeenCalled()
    expect(db.prepare('SELECT count(*) n FROM codigos_panel').get()).toEqual({ n: 0 })
  })
})

describe('asegurarDemo restaura las cuentas demo', () => {
  it('deja activas y sin bloqueo las del panel, a los operadores en demo_ent_cali y no toca a los demás', async () => {
    const T0 = Date.UTC(2026, 11, 12, 15, 0)
    await asegurarDemo(env, T0)
    db.exec(`INSERT INTO entidades (id, nombre, tipo) VALUES ('x','X','privado')`)
    db.exec(
      `UPDATE usuarios SET bloqueado_hasta = '2099-01-01T00:00:00.000Z', estado = 'desactivado', entidad_id = 'x'
       WHERE id IN ('demo_panel_cali','demo_op_a','demo_op_b')`
    )
    db.exec(`UPDATE usuarios SET bloqueado_hasta = '2099-01-01T00:00:00.000Z', estado = 'desactivado' WHERE id = 'demo_panel_veeduria'`)
    db.exec(`UPDATE usuarios SET bloqueado_hasta = '2099-01-01T00:00:00.000Z', entidad_id = 'x' WHERE id = 'u1'`)
    await asegurarDemo(env, T0 + 1000)
    const u = (id: string) =>
      db.prepare('SELECT estado, bloqueado_hasta, entidad_id FROM usuarios WHERE id = ?').get(id)
    for (const id of ['demo_panel_cali', 'demo_panel_veeduria']) {
      expect(u(id)).toMatchObject({ estado: 'activo', bloqueado_hasta: null })
    }
    expect(u('demo_panel_cali')).toMatchObject({ entidad_id: 'x' }) // la entidad del panel no se toca
    for (const id of ['demo_op_a', 'demo_op_b']) {
      expect(u(id)).toEqual({ estado: 'activo', bloqueado_hasta: null, entidad_id: 'demo_ent_cali' })
    }
    expect(u('u1')).toEqual({ estado: 'activo', bloqueado_hasta: '2099-01-01T00:00:00.000Z', entidad_id: 'x' })
    expect(db.prepare(`SELECT count(*) n FROM entidades WHERE id = 'demo_ent_operador'`).get()).toEqual({ n: 0 })
  })
})
