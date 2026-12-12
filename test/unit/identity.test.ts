import { describe, expect, it } from 'vitest'
import { idProtegido } from '../../src/services/identity.ts'

describe('idProtegido', () => {
  const env = { HMAC_SECRET: 's1' }
  it('normaliza y da 64 hex', async () => {
    const a = await idProtegido(env, 'CC', '1.234.567')
    expect(a).toBe(await idProtegido(env, 'cc', '1234567'))
    expect(a).toMatch(/^[0-9a-f]{64}$/)
  })
  it('ignora espacios y guiones', async () => {
    expect(await idProtegido(env, 'CC', '1 234-567')).toBe(await idProtegido(env, 'CC', '1234567'))
  })
  it('otro secreto da otro valor', async () => {
    expect(await idProtegido({ HMAC_SECRET: 's2' }, 'CC', '1234567')).not.toBe(
      await idProtegido(env, 'CC', '1234567')
    )
  })
})
