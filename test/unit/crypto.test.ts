import { describe, expect, it } from 'vitest'
import { hmacHex, randomToken, sha256Hex, timingSafeEqual } from '../../src/lib/crypto.ts'

describe('crypto', () => {
  it('hmacHex usa secret como llave (vector RFC 4231 #2)', async () => {
    expect(await hmacHex('Jefe', 'what do ya want for nothing?')).toBe(
      '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843'
    )
  })
  it('hmacHex acepta bytes crudos y da lo mismo que el texto UTF-8', async () => {
    const texto = '{"a":"ñ"}'
    const bytes = new TextEncoder().encode(texto)
    const esperado = await hmacHex('k', texto)
    expect(await hmacHex('k', bytes)).toBe(esperado)
    expect(await hmacHex('k', bytes.buffer as ArrayBuffer)).toBe(esperado)
  })
  it('sha256Hex de string y buffer', async () => {
    const esperado = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    expect(await sha256Hex('abc')).toBe(esperado)
    expect(await sha256Hex(new TextEncoder().encode('abc').buffer as ArrayBuffer)).toBe(esperado)
  })
  it('randomToken es base64url y distinto cada vez', () => {
    const t = randomToken(32)
    expect(t).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(t.length).toBe(43)
    expect(randomToken(32)).not.toBe(t)
  })
  it('timingSafeEqual', () => {
    expect(timingSafeEqual('abc', 'abc')).toBe(true)
    expect(timingSafeEqual('abc', 'abd')).toBe(false)
    expect(timingSafeEqual('a', 'ab')).toBe(false)
  })
})
