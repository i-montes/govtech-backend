import { describe, expect, it } from 'vitest'
import { datosDemo } from '../../src/services/demo-operador.ts'

const AHORA = Date.UTC(2026, 11, 12, 15, 0)

describe('datosDemo', () => {
  const d = datosDemo(AHORA)

  it('trae 10 personas CC 2000000001..2000000010 con nombre sintético', () => {
    expect(d.personas).toHaveLength(10)
    expect(d.personas.map((p) => p.numero)).toEqual(
      Array.from({ length: 10 }, (_, i) => `20000000${String(i + 1).padStart(2, '0')}`)
    )
    for (const p of d.personas) {
      expect(p.tipo).toBe('CC')
      expect(p.nombre.split(' ').length).toBeGreaterThanOrEqual(2)
    }
  })

  it('el historial es variado: Mercado de la nación, Kit, Transferencia y personas sin nada', () => {
    const todos = d.personas.flatMap((p) => p.historial)
    expect(todos.some((h) => h.tipo_apoyo === 'Mercado' && h.entidad === 'Gobierno nacional')).toBe(true)
    expect(todos.some((h) => h.tipo_apoyo === 'Kit de reposición')).toBe(true)
    expect(todos.some((h) => h.tipo_apoyo === 'Transferencia')).toBe(true)
    expect(d.personas.filter((p) => p.historial.length === 0).length).toBeGreaterThanOrEqual(2)
  })

  it('el historial no trae montos y las fechas son AAAA-MM-DD anteriores a hoy', () => {
    for (const h of d.personas.flatMap((p) => p.historial)) {
      expect(Object.keys(h).sort()).toEqual(['entidad', 'fecha', 'tipo_apoyo'])
      expect(h.fecha).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      expect(h.fecha < '2026-12-12').toBe(true)
    }
  })

  it('la compatibilidad v3 tiene 7 reglas y deja Kit→Transferencia y Transferencia→Kit sin regla', () => {
    expect(d.reglas).toHaveLength(7)
    const par = (a: string, b: string) => d.reglas.find((r) => r.yaRecibio === a && r.vaARecibir === b)
    expect(par('demo_ap_mercado', 'demo_ap_mercado')?.resultado).toBe('incompatible')
    expect(par('demo_ap_mercado', 'demo_ap_kit')?.resultado).toBe('compatible')
    expect(par('demo_ap_kit', 'demo_ap_transferencia')).toBeUndefined()
    expect(par('demo_ap_transferencia', 'demo_ap_kit')).toBeUndefined()
  })
})
