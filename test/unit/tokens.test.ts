import { describe, expect, it } from 'vitest'
import { randomToken } from '../../src/lib/crypto.ts'
import { formatoToken, parsearToken } from '../../src/services/tokens.ts'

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
