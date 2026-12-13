import { describe, expect, it } from 'vitest'
import {
  digitoVerificacion,
  documentoContratistaGuardable,
  esPersonaNatural,
  normalizarDocumento
} from '../../src/lib/documentos.ts'
import { contratistaPublico } from '../../src/services/transparencia.ts'

describe('documentos de contratistas y entidades: un solo formato', () => {
  it('dígito de verificación de la DIAN (módulo 11)', () => {
    expect(digitoVerificacion('890399011')).toBe(3) // Alcaldía de Cali, 890.399.011-3
    expect(digitoVerificacion('899999466')).toBe(8)
  })

  it('quita puntos, espacios, signos, ceros a la izquierda y el dígito de verificación', () => {
    expect(normalizarDocumento('16.123.456')).toBe('16123456')
    expect(normalizarDocumento('12345678.')).toBe('12345678')
    expect(normalizarDocumento('.1144123456')).toBe('1144123456')
    expect(normalizarDocumento(' 0016123456 ')).toBe('16123456')
    expect(normalizarDocumento('899999466-8')).toBe('899999466')
    expect(normalizarDocumento('800100515- 2')).toBe('800100515')
    expect(normalizarDocumento('890.399.011-3')).toBe('890399011')
    // NIT con el dígito pegado: sólo si cuadra
    expect(normalizarDocumento('8903990113')).toBe('890399011')
    expect(normalizarDocumento('8903990114')).toBe('8903990114')
    expect(normalizarDocumento('ab123456')).toBe('AB123456')
  })

  it('sin dígitos no hay documento', () => {
    for (const v of ['No Definido', '', '   ', null, undefined, 'N/A']) expect(normalizarDocumento(v)).toBeNull()
  })

  it('persona natural: todo lo que no es un NIT de empresa (9 dígitos, 8 o 9 al inicio)', () => {
    for (const d of ['12345678', '16.123.456', '12345678.', '1144123456', '1144123456-1', '11441234561', '712345678', 'AB123456']) {
      expect(esPersonaNatural(d), d).toBe(true)
      expect(documentoContratistaGuardable(d), d).toBeNull()
    }
    for (const d of ['900123456', '899999466-8', '890.399.011-3', '8903990113']) {
      expect(esPersonaNatural(d), d).toBe(false)
      expect(documentoContratistaGuardable(d), d).toMatch(/^[89]\d{8}$/)
    }
    expect(esPersonaNatural(null)).toBe(false)
    expect(esPersonaNatural('No Definido')).toBe(false)
  })

  it('el nombre de una persona natural no se publica aunque su cédula venga con puntos', () => {
    expect(contratistaPublico('Fulana de Tal', '16.123.456')).toBeNull()
    expect(contratistaPublico('Fulana de Tal', '12345678.')).toBeNull()
    expect(contratistaPublico('Fundación X', '900.123.456-1')).toBe('Fundación X')
    expect(contratistaPublico('Sin documento', null)).toBeNull()
  })
})
