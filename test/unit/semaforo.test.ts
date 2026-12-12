import { describe, expect, it } from 'vitest'
import { RAZONES, calcularSemaforo } from '../../src/services/semaforo.ts'

const DIA = 86_400_000
const ahora = Date.UTC(2026, 11, 12) // 2026-12-12
const reciente = { id: 'a1', estado: 'confirmada', fecha: '2026-12-01' }

describe('calcularSemaforo', () => {
  it('verde sin nada que marcar', () => {
    expect(calcularSemaforo([reciente], [], [], 0, ahora)).toEqual({ color: 'verde', razones: [] })
    expect(calcularSemaforo([], [], [], 0, ahora)).toEqual({ color: 'verde', razones: [] })
  })

  it('rojo: alerta abierta de severidad alta', () => {
    const r = calcularSemaforo([reciente], [], [{ severidad: 'alta', estado: 'abierta' }], 0, ahora)
    expect(r).toEqual({ color: 'rojo', razones: [RAZONES.alertaAlta] })
  })

  it('una alerta alta ya resuelta, o una abierta de severidad media, no da rojo', () => {
    const alertas = [
      { severidad: 'alta', estado: 'resuelta' },
      { severidad: 'media', estado: 'abierta' }
    ]
    expect(calcularSemaforo([reciente], [], alertas, 0, ahora).color).toBe('verde')
  })

  it('rojo: alerta alta en_revision también cuenta como abierta; descartada no', () => {
    const enRevision = [{ severidad: 'alta', estado: 'en_revision' }]
    expect(calcularSemaforo([reciente], [], enRevision, 0, ahora)).toEqual({
      color: 'rojo',
      razones: [RAZONES.alertaAlta]
    })
    const descartada = [{ severidad: 'alta', estado: 'descartada' }]
    expect(calcularSemaforo([reciente], [], descartada, 0, ahora).color).toBe('verde')
  })

  it('confirmaciones: gana la más reciente por fecha, y a igual fecha la de mayor id', () => {
    const nadaLuegoTodo = [
      { id: 1, ayudaId: 'a1', respuesta: 'nada', fecha: '2026-12-01' },
      { id: 2, ayudaId: 'a1', respuesta: 'todo', fecha: '2026-12-05' }
    ]
    expect(calcularSemaforo([reciente], nadaLuegoTodo, [], 0, ahora)).toEqual({ color: 'verde', razones: [] })
    // Orden de entrada invertido: el resultado no depende de él.
    expect(calcularSemaforo([reciente], [...nadaLuegoTodo].reverse(), [], 0, ahora).color).toBe('verde')
    const mismaFecha = [
      { id: 7, ayudaId: 'a1', respuesta: 'menos', fecha: '2026-12-05' },
      { id: 3, ayudaId: 'a1', respuesta: 'todo', fecha: '2026-12-05' }
    ]
    expect(calcularSemaforo([reciente], mismaFecha, [], 0, ahora)).toEqual({
      color: 'amarillo',
      razones: [RAZONES.confirmacionMenos]
    })
  })

  it('rojo: confirmación "nada"', () => {
    const r = calcularSemaforo([reciente], [{ id: 101, ayudaId: 'a1', respuesta: 'nada', fecha: '2026-12-01' }], [], 0, ahora)
    expect(r).toEqual({ color: 'rojo', razones: [RAZONES.confirmacionNada] })
  })

  it('amarillo: confirmación "menos"', () => {
    const r = calcularSemaforo([reciente], [{ id: 102, ayudaId: 'a1', respuesta: 'menos', fecha: '2026-12-02' }], [], 0, ahora)
    expect(r).toEqual({ color: 'amarillo', razones: [RAZONES.confirmacionMenos] })
  })

  it('amarillo: ayuda en disputa', () => {
    const r = calcularSemaforo([{ ...reciente, estado: 'en_disputa' }], [], [], 0, ahora)
    expect(r).toEqual({ color: 'amarillo', razones: [RAZONES.enDisputa] })
  })

  it('amarillo: posibles duplicados pendientes', () => {
    const r = calcularSemaforo([reciente], [], [], 2, ahora)
    expect(r).toEqual({ color: 'amarillo', razones: [RAZONES.duplicados] })
  })

  it('amarillo: reportada hace más de 30 días sin confirmar', () => {
    const vieja = { id: 'a2', estado: 'reportada', fecha: '2026-11-01' }
    const r = calcularSemaforo([vieja], [], [], 0, ahora)
    expect(r).toEqual({ color: 'amarillo', razones: [RAZONES.sinConfirmar] })
  })

  it('reportada sin confirmar: el límite es estrictamente más de 30 días', () => {
    const fecha = '2026-11-12' // exactamente 30 días antes de `ahora`
    const a = { id: 'a3', estado: 'reportada', fecha }
    expect(calcularSemaforo([a], [], [], 0, ahora).color).toBe('verde')
    expect(calcularSemaforo([a], [], [], 0, ahora + 1).color).toBe('amarillo')
    expect(Date.parse(`${fecha}T00:00:00Z`)).toBe(ahora - 30 * DIA)
  })

  it('reportada vieja con alguna confirmación, o sin fecha, no cuenta', () => {
    const vieja = { id: 'a2', estado: 'reportada', fecha: '2026-01-01' }
    expect(calcularSemaforo([vieja], [{ id: 103, ayudaId: 'a2', respuesta: 'todo', fecha: '2026-12-03' }], [], 0, ahora).color).toBe('verde')
    expect(calcularSemaforo([{ ...vieja, fecha: null }], [], [], 0, ahora).color).toBe('verde')
  })

  it('rojo gana a amarillo y razones lista todas las reglas, rojas primero, sin repetir', () => {
    const ayudas = [
      { id: 'a1', estado: 'en_disputa', fecha: '2026-12-01' },
      { id: 'a2', estado: 'reportada', fecha: '2026-01-01' },
      { id: 'a4', estado: 'en_disputa', fecha: '2026-12-02' }
    ]
    const confirmaciones = [
      { id: 104, ayudaId: 'a1', respuesta: 'menos', fecha: '2026-12-04' },
      { id: 105, ayudaId: 'a4', respuesta: 'nada', fecha: '2026-12-05' }
    ]
    const alertas = [{ severidad: 'alta', estado: 'abierta' }]
    expect(calcularSemaforo(ayudas, confirmaciones, alertas, 1, ahora)).toEqual({
      color: 'rojo',
      razones: [
        RAZONES.alertaAlta,
        RAZONES.confirmacionNada,
        RAZONES.confirmacionMenos,
        RAZONES.enDisputa,
        RAZONES.duplicados,
        RAZONES.sinConfirmar
      ]
    })
  })
})
