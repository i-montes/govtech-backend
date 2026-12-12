import { describe, expect, it } from 'vitest'
import { candidatosDuplicado, normalizarNombre, similitud } from '../../src/services/matching.ts'

const base = { idProtegido: 'A', nombreNormalizado: 'jose perez', municipio: 'Cali', telefonoHash: 'T1' }

describe('normalizarNombre', () => {
  it('quita tildes, espacios y ordena', () => {
    expect(normalizarNombre('  José  PÉREZ ')).toBe(normalizarNombre('perez jose'))
    expect(normalizarNombre('  José  PÉREZ ')).toBe('jose perez')
  })
})

describe('similitud', () => {
  it('Jaro-Winkler', () => {
    expect(similitud('jose perez', 'jose peres')).toBeGreaterThan(0.92)
    expect(similitud('abc', 'abc')).toBe(1)
    expect(similitud('abc', 'xyz')).toBe(0)
    expect(similitud('', 'a')).toBe(0)
    expect(similitud('MARTHA', 'MARHTA')).toBeCloseTo(0.9611, 3)
  })
})

describe('candidatosDuplicado', () => {
  it('mismo teléfono score 1 y solo ese método', () => {
    const r = candidatosDuplicado(base, [{ ...base, idProtegido: 'B' }])
    expect(r).toEqual([{ idProtegido: 'B', metodo: 'mismo_telefono', score: 1 }])
  })
  it('nombre similar + municipio', () => {
    const r = candidatosDuplicado(base, [
      { idProtegido: 'B', nombreNormalizado: 'jose peres', municipio: 'Cali', telefonoHash: 'T2' }
    ])
    expect(r).toHaveLength(1)
    expect(r[0]!.metodo).toBe('nombre_similar+municipio')
    expect(r[0]!.score).toBeGreaterThanOrEqual(0.92)
  })
  it('otro municipio no coincide', () => {
    expect(
      candidatosDuplicado(base, [
        { idProtegido: 'B', nombreNormalizado: 'jose peres', municipio: 'Bogotá', telefonoHash: 'T2' }
      ])
    ).toEqual([])
  })
  it('omite el mismo idProtegido y nulos', () => {
    expect(candidatosDuplicado(base, [base])).toEqual([])
    expect(
      candidatosDuplicado(
        { ...base, telefonoHash: null, nombreNormalizado: null },
        [{ ...base, idProtegido: 'B', telefonoHash: null, nombreNormalizado: null }]
      )
    ).toEqual([])
  })
})
