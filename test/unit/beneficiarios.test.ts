import { describe, expect, it } from 'vitest'
import { hashTelefono, normalizarTelefono } from '../../src/services/beneficiarios.ts'
import { hmacHex } from '../../src/lib/crypto.ts'

const env = { HMAC_SECRET: 'secreto-de-prueba' }

describe('normalizarTelefono', () => {
  it('deja solo dígitos; +57 queda como 57', () => {
    expect(normalizarTelefono('+57 300 123 4567')).toBe('573001234567')
    expect(normalizarTelefono('(300) 123-4567')).toBe('3001234567')
  })
})

describe('hashTelefono', () => {
  it('HMAC de "tel:" + dígitos, igual para formatos distintos del mismo número', async () => {
    const h = await hashTelefono(env, '+57 300-123-4567')
    expect(h).toBe(await hmacHex(env.HMAC_SECRET, 'tel:573001234567'))
    expect(await hashTelefono(env, '573001234567')).toBe(h)
  })
})
