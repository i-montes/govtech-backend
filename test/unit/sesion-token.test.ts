import { describe, expect, it } from 'vitest'
import { randomToken } from '../../src/lib/crypto.ts'
import { idProtegido } from '../../src/services/identity.ts'
import { formatoToken } from '../../src/services/tokens.ts'
import {
  celularEnmascarado,
  celularFalso,
  claveLista,
  documentoEnmascarado,
  formatoSesion,
  nombreEnmascarado,
  parsearSesion
} from '../../src/services/sesion-token.ts'

const env = { HMAC_SECRET: 'secreto-de-prueba' }

describe('token de sesión', () => {
  const id = 'abcdefghij012345'
  const secreto = randomToken(32)

  it('parsearSesion acepta un token de formatoSesion', () => {
    expect(formatoSesion(id, secreto)).toMatch(/^vso_/)
    expect(parsearSesion(formatoSesion(id, secreto))).toEqual({ id, secreto })
  })
  it('parsearSesion rechaza un vrd_', () => {
    expect(parsearSesion(formatoToken(id, secreto))).toBeNull()
  })
})

describe('enmascarado', () => {
  it('celularEnmascarado', () => {
    expect(celularEnmascarado('+573000004521')).toBe('***4521')
  })
  it('celularFalso es estable, distinto por hash y con forma ***dddd', async () => {
    const a = await celularFalso(env, 'hash-a')
    expect(await celularFalso(env, 'hash-a')).toBe(a)
    expect(await celularFalso(env, 'hash-b')).not.toBe(a)
    expect(a).toMatch(/^\*\*\*\d{4}$/)
  })
  it('nombreEnmascarado', () => {
    expect(nombreEnmascarado('María López')).toBe('Mar** L***')
    expect(nombreEnmascarado('Juan Pérez')).toBe('Jua** P***')
    expect(nombreEnmascarado('Ana')).toBe('Ana**')
    expect(nombreEnmascarado('Maximiliano')).toBe('Max**')
    expect(nombreEnmascarado('Juan Li')).toBe('Jua** L***')
  })
  it('nombreEnmascarado tiene largo fijo sin importar el largo del nombre', () => {
    expect(nombreEnmascarado('Ana Li')).toHaveLength(nombreEnmascarado('Maximiliano Fernández').length)
  })
  it('documentoEnmascarado', () => {
    expect(documentoEnmascarado('1000000001')).toBe('****0001')
  })
})

describe('claveLista', () => {
  it('normaliza igual que idProtegido', async () => {
    expect(await claveLista('k', 'cc', ' 1.000.000.001 ')).toBe(await claveLista('k', 'CC', '1000000001'))
    expect(await claveLista('k', 'CC', '1000000001')).not.toBe(await claveLista('k2', 'CC', '1000000001'))
    expect(await idProtegido(env, 'cc', ' 1.000.000.001 ')).toBe(await idProtegido(env, 'CC', '1000000001'))
  })
})
