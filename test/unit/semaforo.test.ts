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

  it('rojo: confirmación "nada"', () => {
    const r = calcularSemaforo([reciente], [{ ayudaId: 'a1', respuesta: 'nada' }], [], 0, ahora)
    expect(r).toEqual({ color: 'rojo', razones: [RAZONES.confirmacionNada] })
  })

  it('amarillo: confirmación "menos"', () => {
    const r = calcularSemaforo([reciente], [{ ayudaId: 'a1', respuesta: 'menos' }], [], 0, ahora)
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
    expect(calcularSemaforo([vieja], [{ ayudaId: 'a2', respuesta: 'todo' }], [], 0, ahora).color).toBe('verde')
    expect(calcularSemaforo([{ ...vieja, fecha: null }], [], [], 0, ahora).color).toBe('verde')
  })

  it('rojo gana a amarillo y razones lista todas las reglas, rojas primero, sin repetir', () => {
    const ayudas = [
      { id: 'a1', estado: 'en_disputa', fecha: '2026-12-01' },
      { id: 'a2', estado: 'reportada', fecha: '2026-01-01' },
      { id: 'a4', estado: 'en_disputa', fecha: '2026-12-02' }
    ]
    const confirmaciones = [
      { ayudaId: 'a1', respuesta: 'menos' },
      { ayudaId: 'a4', respuesta: 'nada' }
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
