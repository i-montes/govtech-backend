import { describe, expect, it } from 'vitest'
import { fechaCo, finDelDiaCo, instanteCo } from '../../src/lib/hora-co.ts'

describe('hora de Colombia', () => {
  it('fechaCo usa UTC-5: 03:00Z del 13 es el 12 a las 22:00', () => {
    expect(fechaCo(Date.UTC(2026, 11, 13, 3, 0))).toBe('2026-12-12')
  })
  it('fechaCo cambia de día a las 05:00Z', () => {
    expect(fechaCo(Date.UTC(2026, 11, 13, 4, 59))).toBe('2026-12-12')
    expect(fechaCo(Date.UTC(2026, 11, 13, 5, 0))).toBe('2026-12-13')
  })
  it('instanteCo convierte fecha y hora de Colombia a ISO UTC', () => {
    expect(instanteCo('2026-12-12', '23:59')).toBe('2026-12-13T04:59:00.000Z')
    expect(instanteCo('2026-12-12', '00:00')).toBe('2026-12-12T05:00:00.000Z')
  })
  it('finDelDiaCo devuelve las 23:59:59 de hoy en Colombia', () => {
    expect(finDelDiaCo(Date.UTC(2026, 11, 13, 3, 0))).toBe('2026-12-13T04:59:59.000Z')
  })
})
