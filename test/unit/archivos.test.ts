import { describe, expect, it } from 'vitest'
import { ApiError } from '../../src/lib/errors.ts'
import { claveCache } from '../../src/middleware/cache.ts'
import { llaveDocumento, llaveFuente } from '../../src/services/archivos.ts'

const sha = 'a'.repeat(64)

describe('llaves de R2', () => {
  it('llaveFuente y llaveDocumento tienen el formato esperado', () => {
    expect(llaveFuente('secop', sha, 'CSV')).toBe(`fuentes/secop/${sha}.csv`)
    expect(llaveDocumento('doc-1', 'pdf')).toBe('documentos/doc-1.pdf')
  })
  it('rechaza segmentos con / o ..', () => {
    for (const bad of ['a/../b', 'a/b', '..', '.', 'a..b', '', 'a b']) {
      expect(() => llaveDocumento(bad, 'pdf')).toThrow(ApiError)
      expect(() => llaveFuente(bad, sha, 'csv')).toThrow(ApiError)
      expect(() => llaveFuente('ok', bad, 'csv')).toThrow(ApiError)
      expect(() => llaveFuente('ok', sha, bad)).toThrow(ApiError)
    }
  })
  it('lanza 400 clave_invalida', () => {
    try {
      llaveDocumento('a/../b', 'pdf')
      expect.unreachable()
    } catch (e) {
      expect(e).toBeInstanceOf(ApiError)
      expect((e as ApiError).status).toBe(400)
      expect((e as ApiError).codigo).toBe('clave_invalida')
    }
  })
})

describe('claveCache', () => {
  it('ordena los parámetros de consulta', () => {
    const a = claveCache(new URL('https://x.test/public/i?b=2&a=1'))
    const b = claveCache(new URL('https://x.test/public/i?a=1&b=2'))
    expect(a).toBe('cache:/public/i?a=1&b=2')
    expect(b).toBe(a)
  })
  it('ordena por valor con la misma clave', () => {
    expect(claveCache(new URL('https://x.test/p?a=2&a=1'))).toBe('cache:/p?a=1&a=2')
  })
  it('sin consulta', () => {
    expect(claveCache(new URL('https://x.test/p'))).toBe('cache:/p?')
  })
})
