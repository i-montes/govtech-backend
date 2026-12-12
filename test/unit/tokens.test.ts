import { describe, expect, it } from 'vitest'
import { randomToken } from '../../src/lib/crypto.ts'
import {
  formatoToken,
  invalidarTokensDeConsumidor,
  parsearToken,
  revocarTokensDeConsumidor
} from '../../src/services/tokens.ts'

describe('tokens', () => {
  const tokenId = 'abcdefghij012345'
  const secreto = randomToken(32)

  it('parsearToken acepta un token emitido por formatoToken', () => {
    expect(parsearToken(formatoToken(tokenId, secreto))).toEqual({ tokenId, secreto })
  })
  it('parsearToken rechaza formatos inválidos', () => {
    expect(parsearToken('vrd_x')).toBeNull()
    expect(parsearToken(`Bearer ${formatoToken(tokenId, secreto)}`)).toBeNull()
    expect(parsearToken(formatoToken(tokenId, secreto.slice(0, 42)))).toBeNull()
    expect(parsearToken(`vrx_${tokenId}_${secreto}`)).toBeNull()
  })
})

describe('invalidación y revocación por consumidor', () => {
  /** D1 falso: cualquier SELECT devuelve `filas`; registra el SQL. KV falso: registra puts/deletes. */
  const entorno = (filas: unknown[][]) => {
    const sqls: string[] = []
    const kv: string[] = []
    const stmt = (q: string) => ({
      bind: () => stmt(q),
      raw: async () => (/^select/i.test(q) ? filas : []),
      all: async () => ({ results: [] }),
      run: async () => ({ success: true, meta: {}, results: [] }),
      first: async () => null
    })
    const env = {
      DB: {
        prepare: (q: string) => {
          sqls.push(q)
          return stmt(q)
        }
      },
      CACHE: {
        put: async (k: string) => void kv.push(`put ${k}`),
        delete: async (k: string) => void kv.push(`delete ${k}`)
      }
    } as unknown as Env
    return { env, sqls, kv }
  }

  it('invalidarTokensDeConsumidor borra la entrada tok: de cada token del consumidor', async () => {
    const { env, sqls, kv } = entorno([['aaaaaaaaaaaaaaa1'], ['aaaaaaaaaaaaaaa2']])
    await invalidarTokensDeConsumidor(env, 'cons_x')
    expect(sqls.some((q) => /from "api_tokens"/.test(q) && /"consumidor_id" = \?/.test(q))).toBe(true)
    expect(kv.sort()).toEqual(['delete tok:aaaaaaaaaaaaaaa1', 'delete tok:aaaaaaaaaaaaaaa2'])
  })

  it('revocarTokensDeConsumidor revoca cada token: lápida rev:, UPDATE y borrado de tok:', async () => {
    const { env, sqls, kv } = entorno([['aaaaaaaaaaaaaaa1'], ['aaaaaaaaaaaaaaa2']])
    await revocarTokensDeConsumidor(env, 'cons_x')
    for (const id of ['aaaaaaaaaaaaaaa1', 'aaaaaaaaaaaaaaa2']) {
      expect(kv).toContain(`put rev:${id}`)
      expect(kv).toContain(`delete tok:${id}`)
      expect(kv.indexOf(`put rev:${id}`)).toBeLessThan(kv.indexOf(`delete tok:${id}`))
    }
    expect(sqls.filter((q) => /^update "api_tokens" set "revocado_en"/.test(q))).toHaveLength(2)
  })
})
