import { describe, expect, it } from 'vitest'
import { hmacHex, randomToken } from '../../src/lib/crypto.ts'
import { formatoSesion, historialPublico } from '../../src/services/sesion-token.ts'
import { revocarSesiones, verificarSesion } from '../../src/services/acceso-operador.ts'

const PEPPER = 'pepper-de-prueba'
const ID = 'abcdefghij012345'
const secreto = randomToken(32)
const raw = formatoSesion(ID, secreto)
const futuro = new Date(Date.now() + 3600_000).toISOString()
const pasado = new Date(Date.now() - 3600_000).toISOString()

type Fila = { revocadaEn?: string | null; expira?: string; usuarioEstado?: string; dispositivoEstado?: string; hash?: string }

/** KV y D1 falsos. El SELECT devuelve `filas` en el orden de columnas de `obtenerSesionVigente`. */
async function entorno(filas: Fila[], kvInicial: Record<string, string> = {}) {
  const hash = await hmacHex(PEPPER, secreto)
  const kv = new Map(Object.entries(kvInicial))
  const log: string[] = []
  const stmt = (q: string) => ({
    bind: () => stmt(q),
    raw: async () => {
      log.push(/^select/i.test(q) ? 'select' : 'otro')
      return /^select/i.test(q)
        ? filas.map((f) => [
            ID,
            'usr_1',
            'disp_1',
            'jor_1',
            f.hash ?? hash,
            f.expira ?? futuro,
            f.revocadaEn ?? null,
            f.usuarioEstado ?? 'activo',
            f.dispositivoEstado ?? 'aprobado'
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

describe('verificarSesion', () => {
  it('lee D1 en un fallo de caché, valida y guarda ses: 60 s', async () => {
    const { env, log } = await entorno([{}])
    const s = await verificarSesion(env, raw)
    expect(s).toMatchObject({ sesionId: ID, usuarioId: 'usr_1', dispositivoId: 'disp_1', jornadaId: 'jor_1' })
    expect(log).toContain('put ses:abcdefghij012345 60')
  })

  it('la marca de revocación gana sobre una caché válida y no toca D1', async () => {
    const { env, hash, log } = await entorno([{}])
    const cache = JSON.stringify({
      hash, usuarioId: 'usr_1', dispositivoId: 'disp_1', jornadaId: 'jor_1', expiraEn: futuro,
      revocada: false, usuarioEstado: 'activo', dispositivoEstado: 'aprobado'
    })
    ;(env.CACHE as any).put(`ses:${ID}`, cache)
    expect(await verificarSesion(env, raw)).not.toBeNull()
    await (env.CACHE as any).put(`rses:${ID}`, '1')
    log.length = 0
    expect(await verificarSesion(env, raw)).toBeNull()
    expect(log).toEqual([])
  })

  it('una caché válida no consulta D1', async () => {
    const hash = await hmacHex(PEPPER, secreto)
    const { env, log } = await entorno([{}], {
      [`ses:${ID}`]: JSON.stringify({
        hash, usuarioId: 'usr_1', dispositivoId: 'disp_1', jornadaId: null, expiraEn: futuro,
        revocada: false, usuarioEstado: 'activo', dispositivoEstado: 'aprobado'
      })
    })
    const s = await verificarSesion(env, raw)
    expect(s?.jornadaId).toBeNull()
    expect(log).not.toContain('select')
  })

  it('rechaza secreto distinto, vencida, revocada, usuario inactivo, dispositivo no aprobado o inexistente', async () => {
    for (const f of [
      { hash: 'otro' },
      { expira: pasado },
      { revocadaEn: pasado },
      { usuarioEstado: 'inactivo' },
      { dispositivoEstado: 'pendiente' },
      { dispositivoEstado: 'desactivado' }
    ] as Fila[]) {
      const { env } = await entorno([f])
      expect(await verificarSesion(env, raw)).toBeNull()
    }
    const { env } = await entorno([])
    expect(await verificarSesion(env, raw)).toBeNull()
  })

  it('rechaza formato inválido (incluido vrd_) sin tocar KV ni D1', async () => {
    const { env, log } = await entorno([{}])
    expect(await verificarSesion(env, `vrd_${ID}_${secreto}`)).toBeNull()
    expect(await verificarSesion(env, 'vso_x')).toBeNull()
    expect(log).toEqual([])
  })
})

describe('revocarSesiones', () => {
  it('escribe la marca (120 s) antes del UPDATE y borra ses: al final', async () => {
    const { env, log } = await entorno([])
    await revocarSesiones(env, [ID, 'zzzzzzzzzzzzzzzz'])
    const i = (s: string) => log.indexOf(s)
    expect(i(`put rses:${ID} 120`)).toBeGreaterThanOrEqual(0)
    expect(i(`put rses:${ID} 120`)).toBeLessThan(i('update'))
    expect(i('update')).toBeLessThan(i(`delete ses:${ID}`))
    expect(log).toContain('put rses:zzzzzzzzzzzzzzzz 120')
  })

  it('sin ids no hace nada', async () => {
    const { env, log } = await entorno([])
    await revocarSesiones(env, [])
    expect(log).toEqual([])
  })
})

describe('historialPublico', () => {
  it('deja solo { tipo_apoyo, entidad, fecha }: un monto extra no sale', () => {
    const json = JSON.stringify([
      { tipo_apoyo: 'Mercado', entidad: 'Alcaldía de Cali', fecha: '2026-11-01', monto: 50000, id_protegido: 'x' },
      { tipo_apoyo: 'Kit' },
      'texto',
      null
    ])
    const r = historialPublico(json)
    expect(r).toEqual([{ tipo_apoyo: 'Mercado', entidad: 'Alcaldía de Cali', fecha: '2026-11-01' }])
    expect(JSON.stringify(r)).not.toContain('monto')
  })
  it('JSON inválido o que no es un arreglo da vacío', () => {
    expect(historialPublico('{')).toEqual([])
    expect(historialPublico('{"a":1}')).toEqual([])
  })
})
