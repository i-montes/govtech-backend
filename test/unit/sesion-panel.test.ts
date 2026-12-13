import type { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { hmacHex, randomToken } from '../../src/lib/crypto.ts'
import { insertarSesionPanel } from '../../src/db/panel.ts'
import { operador } from '../../src/routes/operador.ts'
import { panel } from '../../src/routes/panel.ts'
import { revocarSesionesPanel, revocarSesionesPanelDeUsuario, verificarSesionPanel } from '../../src/services/acceso-panel.ts'
import { asegurarDemo, DISPOSITIVO_DEMO } from '../../src/services/demo-operador.ts'
import { formatoSesion } from '../../src/services/sesion-token.ts'
import { d1Drizzle, nuevaBase } from './base-sqlite.ts'

const PEPPER = 'pepper-de-prueba'
const ID = 'abcdefghij012345'
const secreto = randomToken(32)
const raw = formatoSesion(ID, secreto, 'vsp')
const futuro = new Date(Date.now() + 3600_000).toISOString()
const pasado = new Date(Date.now() - 3600_000).toISOString()

type Fila = { revocadaEn?: string | null; expira?: string; usuarioEstado?: string; hash?: string; rol?: string }

/** KV y D1 falsos. El SELECT devuelve `filas` en el orden de columnas de `obtenerSesionPanelVigente`. */
async function entorno(filas: Fila[], kvInicial: Record<string, string> = {}) {
  const hash = await hmacHex(PEPPER, secreto)
  const kv = new Map(Object.entries(kvInicial))
  const log: string[] = []
  const stmt = (q: string) => ({
    bind: () => stmt(q),
    raw: async () => {
      log.push(/^select/i.test(q) ? 'select' : /^update/i.test(q) ? 'update' : 'otro')
      return /^select/i.test(q)
        ? filas.map((f) => [
            ID,
            'usr_1',
            f.hash ?? hash,
            f.expira ?? futuro,
            f.revocadaEn ?? null,
            f.usuarioEstado ?? 'activo',
            f.rol ?? 'funcionario',
            'ent_1',
            0,
            'Nombre'
          ])
        : []
    },
    all: async () => ({ results: [] }),
    run: async () => {
      log.push(/^update/i.test(q) ? 'update' : 'otro')
      return { success: true, meta: {}, results: [] }
    },
    first: async () => null
  })
  const env = {
    TOKEN_PEPPER: PEPPER,
    DB: { prepare: (q: string) => stmt(q) },
    CACHE: {
      get: async (k: string, tipo?: string) => {
        const v = kv.get(k)
        if (v === undefined) return null
        return tipo === 'json' ? JSON.parse(v) : v
      },
      put: async (k: string, v: string, o?: { expirationTtl: number }) => {
        log.push(`put ${k} ${o?.expirationTtl ?? ''}`.trim())
        kv.set(k, v)
      },
      delete: async (k: string) => {
        log.push(`delete ${k}`)
        kv.delete(k)
      }
    }
  } as unknown as Env
  return { env, kv, log, hash }
}

const cacheada = (hash: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    hash,
    usuarioId: 'usr_1',
    rol: 'funcionario',
    entidadId: 'ent_1',
    esDemo: false,
    expiraEn: futuro,
    revocada: false,
    usuarioEstado: 'activo',
    ...extra
  })

describe('verificarSesionPanel', () => {
  it('lee D1 en un fallo de caché, valida y guarda sesp: 60 s', async () => {
    const { env, log } = await entorno([{}])
    const s = await verificarSesionPanel(env, raw)
    expect(s).toEqual({ sesionId: ID, usuarioId: 'usr_1', rol: 'funcionario', entidadId: 'ent_1', esDemo: false, expiraEn: futuro })
    expect(log).toContain(`put sesp:${ID} 60`)
  })

  it('la lápida gana sobre una caché válida y no toca D1', async () => {
    const { env, hash, log } = await entorno([{}], { [`sesp:${ID}`]: cacheada(await hmacHex(PEPPER, secreto)) })
    expect(await verificarSesionPanel(env, raw)).not.toBeNull()
    await (env.CACHE as any).put(`rsesp:${ID}`, '1')
    log.length = 0
    expect(await verificarSesionPanel(env, raw)).toBeNull()
    expect(log).toEqual([])
    expect(hash).toBeTruthy()
  })

  it('una caché válida no consulta D1', async () => {
    const hash = await hmacHex(PEPPER, secreto)
    const { env, log } = await entorno([{}], { [`sesp:${ID}`]: cacheada(hash) })
    expect(await verificarSesionPanel(env, raw)).not.toBeNull()
    expect(log).not.toContain('select')
  })

  it('rechaza una sesión cacheada ya vencida', async () => {
    const hash = await hmacHex(PEPPER, secreto)
    const { env } = await entorno([{}], { [`sesp:${ID}`]: cacheada(hash, { expiraEn: pasado }) })
    expect(await verificarSesionPanel(env, raw)).toBeNull()
  })

  it('rechaza secreto distinto, vencida, revocada, usuario no activo o inexistente', async () => {
    for (const f of [
      { hash: 'otro' },
      { expira: pasado },
      { revocadaEn: pasado },
      { usuarioEstado: 'desactivado' },
      { usuarioEstado: 'inactivo' }
    ] as Fila[]) {
      const { env } = await entorno([f])
      expect(await verificarSesionPanel(env, raw)).toBeNull()
    }
    const { env } = await entorno([])
    expect(await verificarSesionPanel(env, raw)).toBeNull()
  })

  it('rechaza un usuario desactivado también desde la caché', async () => {
    const hash = await hmacHex(PEPPER, secreto)
    const { env } = await entorno([{}], { [`sesp:${ID}`]: cacheada(hash, { usuarioEstado: 'desactivado' }) })
    expect(await verificarSesionPanel(env, raw)).toBeNull()
  })

  it('rechaza un rol que no es del panel, desde D1 y desde la caché', async () => {
    for (const rol of ['operador', 'admin', '']) {
      const { env } = await entorno([{ rol }])
      expect(await verificarSesionPanel(env, raw)).toBeNull()
      const hash = await hmacHex(PEPPER, secreto)
      const c = await entorno([{}], { [`sesp:${ID}`]: cacheada(hash, { rol }) })
      expect(await verificarSesionPanel(c.env, raw)).toBeNull()
    }
    const { env } = await entorno([{ rol: 'veeduria' }])
    expect((await verificarSesionPanel(env, raw))?.rol).toBe('veeduria')
  })

  it('esDemo viaja por D1 y por la caché', async () => {
    const hash = await hmacHex(PEPPER, secreto)
    const { env } = await entorno([{}], { [`sesp:${ID}`]: cacheada(hash, { esDemo: true }) })
    expect((await verificarSesionPanel(env, raw))?.esDemo).toBe(true)
  })

  it('rechaza vso_ y vrd_ sin tocar KV ni D1', async () => {
    const { env, log } = await entorno([{}])
    expect(await verificarSesionPanel(env, formatoSesion(ID, secreto))).toBeNull()
    expect(await verificarSesionPanel(env, `vrd_${ID}_${secreto}`)).toBeNull()
    expect(await verificarSesionPanel(env, 'vsp_x')).toBeNull()
    expect(log).toEqual([])
  })
})

describe('revocarSesionesPanel', () => {
  it('escribe la lápida (120 s) antes del UPDATE y borra sesp: al final', async () => {
    const { env, log } = await entorno([])
    await revocarSesionesPanel(env, [ID, 'zzzzzzzzzzzzzzzz'])
    const i = (s: string) => log.indexOf(s)
    expect(i(`put rsesp:${ID} 120`)).toBeGreaterThanOrEqual(0)
    expect(i(`put rsesp:${ID} 120`)).toBeLessThan(i('update'))
    expect(i('update')).toBeLessThan(i(`delete sesp:${ID}`))
    expect(log).toContain('put rsesp:zzzzzzzzzzzzzzzz 120')
  })

  it('sin ids no hace nada', async () => {
    const { env, log } = await entorno([])
    await revocarSesionesPanel(env, [])
    expect(log).toEqual([])
  })
})

describe('con D1 real: revocación del usuario y bitácora del operador', () => {
  let db: DatabaseSync
  let env: Env
  let kv: Map<string, string>
  let pendientes: Promise<unknown>[]
  const ctx = { waitUntil: (p: Promise<unknown>) => void pendientes.push(p) } as unknown as ExecutionContext
  const esperar = async () => {
    await Promise.all(pendientes)
    pendientes = []
  }

  beforeEach(async () => {
    pendientes = []
    kv = new Map()
    db = nuevaBase()
    env = {
      ...d1Drizzle(db),
      HMAC_SECRET: 'hmac-de-prueba',
      TOKEN_PEPPER: PEPPER,
      BASE_URL: 'http://localhost:5173',
      RL_REGISTRO: { limit: async () => ({ success: true }) },
      CACHE: {
        get: async (k: string, tipo?: string) => {
          const v = kv.get(k)
          if (v === undefined) return null
          return tipo === 'json' ? JSON.parse(v) : v
        },
        put: async (k: string, v: string) => void kv.set(k, v),
        delete: async (k: string) => void kv.delete(k)
      }
    } as unknown as Env
    await asegurarDemo(env, Date.now())
    vi.spyOn(console, 'log').mockImplementation(() => {})
  })

  const eventos = () =>
    db.prepare('SELECT usuario_id, evento, origen FROM bitacora_accesos ORDER BY creado_en').all() as {
      usuario_id: string | null
      evento: string
      origen: string
    }[]

  async function tokenPanel(usuarioId: string, id: string) {
    const s = randomToken(32)
    await insertarSesionPanel(env, {
      id,
      usuarioId,
      hash: await hmacHex(PEPPER, s),
      expiraEn: futuro,
      creadoEn: new Date().toISOString()
    })
    return formatoSesion(id, s, 'vsp')
  }

  const pedir = (ruta: string, init: RequestInit) =>
    operador.request(ruta, { ...init, headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.9', ...init.headers } }, env, ctx)

  it('el login y el cierre del operador escriben ingreso y cierre con su usuario_id', async () => {
    const cod = await pedir('/sesion/codigo', {
      method: 'POST',
      body: JSON.stringify({ tipo_documento: 'CC', numero: '1000000001', fecha_expedicion: '2010-05-14' })
    })
    expect(cod.status).toBe(202)
    await esperar()
    const { solicitud } = (await cod.json()) as { solicitud: string }
    const ver = await pedir('/sesion/verificar', {
      method: 'POST',
      body: JSON.stringify({ solicitud, codigo: '1234', dispositivo: DISPOSITIVO_DEMO })
    })
    expect(ver.status).toBe(200)
    expect(Object.keys((await ver.json()) as object).sort()).toEqual(['expira_en', 'jornada', 'token', 'usuario'])
    await esperar()
    expect(eventos().filter((e) => e.evento === 'ingreso')).toEqual([
      { usuario_id: 'demo_op_a', evento: 'ingreso', origen: expect.stringMatching(/^[0-9a-f]{64}$/) }
    ])
  })

  it('el cierre del operador escribe cierre con su usuario_id y no cambia la respuesta', async () => {
    // Sesión de operador creada directamente.
    const { crearSesion } = await import('../../src/services/acceso-operador.ts')
    const disp = db.prepare("SELECT id FROM dispositivos WHERE usuario_id = 'demo_op_a'").get() as { id: string }
    const s = await crearSesion(env, 'demo_op_a', disp.id, Date.now())
    const r = await pedir('/sesion/cerrar', { method: 'POST', headers: { authorization: `Bearer ${s.token}` } })
    expect(r.status).toBe(204)
    await esperar()
    expect(eventos()).toEqual([
      { usuario_id: 'demo_op_a', evento: 'cierre', origen: expect.stringMatching(/^[0-9a-f]{64}$/) }
    ])
  })

  it('revocarSesionesPanelDeUsuario revoca solo las vivas del usuario y da el conteo', async () => {
    const t1 = await tokenPanel('demo_panel_cali', 'aaaaaaaaaaaaaaa1')
    const t2 = await tokenPanel('demo_panel_cali', 'aaaaaaaaaaaaaaa2')
    const otra = await tokenPanel('demo_panel_veeduria', 'aaaaaaaaaaaaaaa3')
    expect(await verificarSesionPanel(env, t1)).not.toBeNull() // calienta sesp:
    expect(await revocarSesionesPanelDeUsuario(env, 'demo_panel_cali')).toBe(2)
    expect(await verificarSesionPanel(env, t1)).toBeNull()
    expect(await verificarSesionPanel(env, t2)).toBeNull()
    expect(await verificarSesionPanel(env, otra)).not.toBeNull()
    expect(await revocarSesionesPanelDeUsuario(env, 'demo_panel_cali')).toBe(0)
  })

  it('GET /bitacora: el funcionario ve su entidad (con el operador), el veedor todo, sin origen', async () => {
    db.exec(
      `INSERT INTO entidades (id, nombre, tipo, nit) VALUES ('otra','Otra','alcaldia','900')`
    )
    db.exec(
      `INSERT INTO usuarios (id, rol, entidad_id, nombre, documento_hash, tipo_documento, fecha_expedicion_hash, telefono, correo, estado, es_demo, creado_en)
       VALUES ('fx','funcionario','otra','Func Otra','dx','CC','f','+573009999','fx@otra.gov.co','activo',0,'2026-01-01T00:00:00.000Z')`
    )
    const e = (id: string, u: string | null, ev: string, t: string) =>
      db.prepare('INSERT INTO bitacora_accesos (id, usuario_id, evento, origen, creado_en) VALUES (?,?,?,?,?)').run(id, u, ev, 'secreto-origen', t)
    e('b1', 'demo_op_a', 'ingreso', '2026-06-01T10:00:00.000Z')
    e('b2', 'demo_panel_cali', 'ingreso', '2026-06-01T11:00:00.000Z')
    e('b3', 'fx', 'ingreso', '2026-06-01T12:00:00.000Z')
    e('b4', null, 'codigo_fallido', '2026-06-01T13:00:00.000Z')
    const cali = await tokenPanel('demo_panel_cali', 'bbbbbbbbbbbbbbb1')
    // R-P8: la veeduría demo solo vería actividad demo; el "todo" de la spec es de una veeduría real.
    db.exec(
      `INSERT INTO usuarios (id, rol, nombre, documento_hash, tipo_documento, fecha_expedicion_hash, telefono, correo, estado, es_demo, creado_en)
       VALUES ('vreal','veeduria','Vee Real','dvr','CC','f','+573006666','vreal@veridia.example','activo',0,'2026-01-01T00:00:00.000Z')`
    )
    const vee = await tokenPanel('vreal', 'bbbbbbbbbbbbbbb2')
    const get = (t: string, q = '') => panel.request(`/bitacora${q}`, { headers: { authorization: `Bearer ${t}` } }, env, ctx)

    const rc = await get(cali)
    expect(rc.status).toBe(200)
    const texto = await rc.text()
    expect(texto).not.toContain('origen')
    expect(texto).not.toContain('secreto-origen')
    const cuerpo = JSON.parse(texto) as { eventos: { usuario: { rol: string } | null }[] }
    expect(cuerpo.eventos.map((x) => x.usuario?.rol)).toEqual(['funcionario', 'operador'])

    const rv = (await (await get(vee)).json()) as { eventos: unknown[] }
    expect(rv.eventos).toHaveLength(4)

    expect((await get(cali, '?pagina=0')).status).toBe(400)
    expect((await get(cali, '?pagina=-1')).status).toBe(400)
    expect((await get(cali, '?por_pagina=201')).status).toBe(400)
    expect((await get(cali, '?pagina=2&por_pagina=1')).status).toBe(200)
  })

  it('R-P8: una veeduría demo no ve a un usuario real; una veeduría real sí', async () => {
    db.exec(
      `INSERT INTO usuarios (id, rol, nombre, documento_hash, tipo_documento, fecha_expedicion_hash, telefono, correo, estado, es_demo, creado_en)
       VALUES ('vr','veeduria','Vee Real','dr','CC','f','+573008888','vr@veridia.example','activo',0,'2026-01-01T00:00:00.000Z'),
              ('fr','funcionario','Func Real','dfr','CC','f','+573007777','fr@otra.gov.co','activo',0,'2026-01-01T00:00:00.000Z')`
    )
    const e = (id: string, u: string | null, ev: string, t: string) =>
      db.prepare('INSERT INTO bitacora_accesos (id, usuario_id, evento, origen, creado_en) VALUES (?,?,?,?,?)').run(id, u, ev, 'o', t)
    e('c1', 'fr', 'bloqueo', '2026-06-01T10:00:00.000Z')
    e('c2', 'demo_panel_cali', 'ingreso', '2026-06-01T11:00:00.000Z')
    e('c3', null, 'codigo_fallido', '2026-06-01T12:00:00.000Z')
    const demoV = await tokenPanel('demo_panel_veeduria', 'ccccccccccccccc1')
    const demoF = await tokenPanel('demo_panel_cali', 'ccccccccccccccc3')
    const realV = await tokenPanel('vr', 'ccccccccccccccc2')
    const get = async (t: string) =>
      ((await (await panel.request('/bitacora', { headers: { authorization: `Bearer ${t}` } }, env, ctx)).json()) as {
        eventos: { evento: string }[]
      }).eventos.map((x) => x.evento)
    expect(await get(demoV)).toEqual(['ingreso'])
    expect(await get(demoF)).toEqual(['ingreso'])
    expect(await get(realV)).toEqual(['codigo_fallido', 'ingreso', 'bloqueo'])
  })
})
