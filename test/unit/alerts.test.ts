import { describe, expect, it } from 'vitest'
import { evaluarAyuda, evaluarContrato } from '../../src/services/alerts.ts'

const contrato = (o: Partial<Parameters<typeof evaluarContrato>[0]> = {}) => ({
  idContrato: 'CO1.PCCNTR.1',
  valor: 10_000_000,
  valorPagado: 0,
  valorTablero: null,
  ...o
})
const informe = { categoria: 'informe_contratista' }
const otro = { categoria: 'otro' }

describe('evaluarContrato', () => {
  it('sin hallazgos → ninguna alerta', () => {
    expect(evaluarContrato(contrato({ valorPagado: 4_000_000 }), [], [informe])).toEqual([])
    expect(evaluarContrato(contrato(), [], [])).toEqual([])
  })

  it('pagado_sin_informe: pagado > 0 y ningún informe_contratista (alta)', () => {
    const r = evaluarContrato(contrato({ valorPagado: 4_000_000 }), [], [otro])
    expect(r).toEqual([
      {
        contratoId: 'CO1.PCCNTR.1',
        ayudaId: null,
        tipo: 'pagado_sin_informe',
        severidad: 'alta',
        detalle: 'Valor pagado 4000000 sin documentos de categoría informe_contratista.'
      }
    ])
  })

  it('pagado_sin_informe usa los pagos confirmados si el contrato no trae valor_pagado', () => {
    const pagos = [
      { valorAPagar: 1_000_000, pagoConfirmado: 1 },
      { valorAPagar: 5_000_000, pagoConfirmado: 0 }
    ]
    const r = evaluarContrato(contrato({ valorPagado: null }), pagos, [])
    expect(r.map((a) => a.detalle)).toEqual([
      'Valor pagado 1000000 sin documentos de categoría informe_contratista.'
    ])
    expect(evaluarContrato(contrato({ valorPagado: null }), [pagos[1]!], [])).toEqual([])
  })

  it('diferencia_tablero: más de 5% entre valor y valor_tablero (media)', () => {
    const r = evaluarContrato(contrato({ valorTablero: 11_250_000 }), [], [])
    expect(r).toEqual([
      {
        contratoId: 'CO1.PCCNTR.1',
        ayudaId: null,
        tipo: 'diferencia_tablero',
        severidad: 'media',
        detalle: 'Diferencia de 12.5% entre el valor del contrato (10000000) y el valor del tablero (11250000).'
      }
    ])
    // Justo 5% no alcanza; sin valor_tablero o con valor 0 no se evalúa.
    expect(evaluarContrato(contrato({ valorTablero: 10_500_000 }), [], [])).toEqual([])
    expect(evaluarContrato(contrato({ valorTablero: null }), [], [])).toEqual([])
    expect(evaluarContrato(contrato({ valor: 0, valorTablero: 5 }), [], [])).toEqual([])
  })

  it('pago_sobre_valor: pagado > valor (alta)', () => {
    const r = evaluarContrato(contrato({ valorPagado: 12_000_000 }), [], [informe])
    expect(r).toEqual([
      {
        contratoId: 'CO1.PCCNTR.1',
        ayudaId: null,
        tipo: 'pago_sobre_valor',
        severidad: 'alta',
        detalle: 'Valor pagado (12000000) supera el valor del contrato (10000000).'
      }
    ])
    expect(evaluarContrato(contrato({ valor: null, valorPagado: 1 }), [], [informe])).toEqual([])
  })

  it('las tres reglas juntas, en orden', () => {
    const r = evaluarContrato(contrato({ valorPagado: 12_000_000, valorTablero: 20_000_000 }), [], [])
    expect(r.map((a) => a.tipo)).toEqual(['pagado_sin_informe', 'diferencia_tablero', 'pago_sobre_valor'])
  })
})

const ayuda = { id: 'ayu_1', monto: 200_000 }
const conf = (id: number, respuesta: string, montoReportado: number | null = null, fecha = '2026-12-10') => ({
  id,
  respuesta,
  montoReportado,
  fecha
})

describe('evaluarAyuda', () => {
  it('sin confirmaciones o con "todo" → ninguna alerta', () => {
    expect(evaluarAyuda(ayuda, [])).toEqual([])
    expect(evaluarAyuda(ayuda, [conf(1, 'todo')])).toEqual([])
  })

  it('confirmacion_nada (alta), con solo la regla y el monto de la ayuda', () => {
    expect(evaluarAyuda(ayuda, [conf(1, 'nada')])).toEqual([
      {
        contratoId: null,
        ayudaId: 'ayu_1',
        tipo: 'confirmacion_nada',
        severidad: 'alta',
        detalle: 'Regla confirmacion_nada: la confirmación indica que no se recibió la ayuda de monto 200000.'
      }
    ])
  })

  it('confirmacion_menos (media) si lo reportado < 90% del monto; el detalle no trae lo reportado', () => {
    const r = evaluarAyuda(ayuda, [conf(1, 'menos', 150_000)])
    expect(r).toEqual([
      {
        contratoId: null,
        ayudaId: 'ayu_1',
        tipo: 'confirmacion_menos',
        severidad: 'media',
        detalle: 'Regla confirmacion_menos: la confirmación indica menos del 90% del monto de la ayuda (200000).'
      }
    ])
    expect(r[0]!.detalle).not.toContain('150000')
  })

  it('confirmacion_menos no aplica con 90% o más, sin monto reportado o sin monto de la ayuda', () => {
    expect(evaluarAyuda(ayuda, [conf(1, 'menos', 180_000)])).toEqual([])
    expect(evaluarAyuda(ayuda, [conf(1, 'menos', null)])).toEqual([])
    expect(evaluarAyuda({ id: 'ayu_1', monto: null }, [conf(1, 'menos', 1)])).toEqual([])
  })

  it('evalúa solo la última confirmación (fecha mayor; a igual fecha, id mayor)', () => {
    expect(evaluarAyuda(ayuda, [conf(1, 'nada', null, '2026-12-01'), conf(2, 'todo', null, '2026-12-02')])).toEqual([])
    expect(evaluarAyuda(ayuda, [conf(5, 'todo'), conf(4, 'nada')])).toEqual([])
    expect(evaluarAyuda(ayuda, [conf(4, 'todo'), conf(5, 'nada')]).map((a) => a.tipo)).toEqual([
      'confirmacion_nada'
    ])
  })
})

describe('detalle sin datos de personas', () => {
  it('ningún detalle trae teléfonos, nombres ni conteos de beneficiarios', () => {
    const todos = [
      ...evaluarContrato(contrato({ valorPagado: 12_000_000, valorTablero: 20_000_000 }), [], []),
      ...evaluarAyuda(ayuda, [conf(1, 'nada')]),
      ...evaluarAyuda(ayuda, [conf(1, 'menos', 1)])
    ]
    for (const a of todos) {
      expect(a.detalle).not.toMatch(/beneficiarios?\b.*\d|\+?57\d{10}|teléfono|nombre/i)
    }
  })
})
