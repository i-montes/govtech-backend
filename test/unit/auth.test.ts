import { describe, expect, it } from 'vitest'
import { extraerBearer } from '../../src/middleware/auth.ts'
import { esUrlLocal } from '../../src/services/correo.ts'
import { filtrarScopes } from '../../src/services/tokens.ts'

describe('extraerBearer', () => {
  it('extrae el token de un header Bearer', () => {
    expect(extraerBearer('Bearer abc')).toBe('abc')
    expect(extraerBearer('bearer abc')).toBe('abc')
  })
  it('rechaza headers ausentes o de otro esquema', () => {
    expect(extraerBearer(undefined)).toBeNull()
    expect(extraerBearer('Basic abc')).toBeNull()
    expect(extraerBearer('Bearer')).toBeNull()
    expect(extraerBearer('Bearer a b')).toBeNull()
  })
})

describe('filtrarScopes', () => {
  it('devuelve solo scopes conocidos', () => {
    expect(filtrarScopes('["publico","root","interno"]')).toEqual(['publico', 'interno'])
  })
  it('devuelve null si el JSON es inválido, no es arreglo o queda vacío', () => {
    expect(filtrarScopes('no json')).toBeNull()
    expect(filtrarScopes('{"a":1}')).toBeNull()
    expect(filtrarScopes('["root"]')).toBeNull()
    expect(filtrarScopes('[]')).toBeNull()
  })
})

describe('esUrlLocal', () => {
  it('detecta localhost', () => {
    expect(esUrlLocal('http://localhost:5173')).toBe(true)
    expect(esUrlLocal('http://127.0.0.1:8787')).toBe(true)
    expect(esUrlLocal('https://api.veridia.example')).toBe(false)
    expect(esUrlLocal('no es url')).toBe(true)
  })
})
