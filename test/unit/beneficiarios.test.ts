import { describe, expect, it } from 'vitest'
import { hashTelefono, normalizarTelefono } from '../../src/services/beneficiarios.ts'
import { hmacHex } from '../../src/lib/crypto.ts'

const env = { HMAC_SECRET: 'secreto-de-prueba' }

describe('normalizarTelefono', () => {
  it('deja solo dígitos; +57 queda como 57', () => {
    expect(normalizarTelefono('+57 300 123 4567')).toBe('573001234567')
  })
  it('un celular colombiano de 10 dígitos que empieza por 3 recibe el prefijo 57', () => {
    expect(normalizarTelefono('(300) 123-4567')).toBe('573001234567')
    expect(normalizarTelefono('3005550101')).toBe('573005550101')
  })
  it('otros números quedan solo con sus dígitos', () => {
    expect(normalizarTelefono('602 555 0101')).toBe('6025550101')
    expect(normalizarTelefono('555-0101')).toBe('5550101')
  })
})

describe('hashTelefono', () => {
  it('HMAC de "tel:" + dígitos, igual para formatos distintos del mismo número', async () => {
    const h = await hashTelefono(env, '+57 300-123-4567')
    expect(h).toBe(await hmacHex(env.HMAC_SECRET, 'tel:573001234567'))
    expect(await hashTelefono(env, '573001234567')).toBe(h)
  })
  it('3005550101 y +57 300 555 0101 dan el mismo hash', async () => {
    expect(await hashTelefono(env, '3005550101')).toBe(await hashTelefono(env, '+57 300 555 0101'))
  })
})
