import { describe, expect, it } from 'vitest'
import { decidirCuota, diaUtc, inicioSiguienteDiaUtc, segundosHasta } from '../../src/lib/cuota.ts'
import { agruparIp } from '../../src/middleware/rate-limit.ts'

const T = Date.UTC(2026, 11, 12, 23, 59)
const MANANA = Date.UTC(2026, 11, 13)

describe('diaUtc', () => {
  it('formatea el día UTC como YYYY-MM-DD', () => {
    expect(diaUtc(T)).toBe('2026-12-12')
    expect(diaUtc(Date.UTC(2026, 0, 5))).toBe('2026-01-05')
    expect(diaUtc(MANANA - 1)).toBe('2026-12-12')
    expect(diaUtc(MANANA)).toBe('2026-12-13')
  })
})

describe('inicioSiguienteDiaUtc', () => {
  it('devuelve la medianoche UTC siguiente', () => {
    expect(inicioSiguienteDiaUtc(T)).toBe(MANANA)
    expect(inicioSiguienteDiaUtc(MANANA)).toBe(Date.UTC(2026, 11, 14))
    expect(inicioSiguienteDiaUtc(Date.UTC(2026, 11, 31, 12))).toBe(Date.UTC(2027, 0, 1))
  })
})

describe('segundosHasta', () => {
  it('redondea hacia arriba y nunca baja de 1', () => {
    expect(segundosHasta(MANANA, T)).toBe(60)
    expect(segundosHasta(MANANA, MANANA - 1)).toBe(1)
    expect(segundosHasta(MANANA, MANANA)).toBe(1)
    expect(segundosHasta(MANANA, MANANA + 5000)).toBe(1)
  })
})

describe('decidirCuota', () => {
  it('bajo el límite: permite e incrementa', () => {
    expect(decidirCuota(0, 3, T)).toEqual({
      permitido: true,
      nuevoN: 1,
      restante: 2,
      reiniciaEnMs: MANANA
    })
  })
  it('la última unidad deja restante 0', () => {
    expect(decidirCuota(2, 3, T)).toEqual({
      permitido: true,
      nuevoN: 3,
      restante: 0,
      reiniciaEnMs: MANANA
    })
  })
  it('en el límite: rechaza sin incrementar', () => {
    expect(decidirCuota(3, 3, T)).toEqual({
      permitido: false,
      nuevoN: 3,
      restante: 0,
      reiniciaEnMs: MANANA
    })
  })
  it('sobre el límite: rechaza sin incrementar', () => {
    expect(decidirCuota(7, 3, T)).toMatchObject({ permitido: false, nuevoN: 7, restante: 0 })
  })
  it('un límite inválido o no positivo rechaza (falla cerrado)', () => {
    expect(decidirCuota(0, 0, T).permitido).toBe(false)
    expect(decidirCuota(0, -5, T).permitido).toBe(false)
    expect(decidirCuota(0, Number.NaN, T).permitido).toBe(false)
  })
})

describe('agruparIp', () => {
  it('IPv6: agrupa por /64', () => {
    expect(agruparIp('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2::/64')
    expect(agruparIp('2001:db8:1:2:ffff:ffff:ffff:ffff')).toBe('2001:db8:1:2::/64')
  })
  it('IPv6: expande la abreviatura ::', () => {
    expect(agruparIp('2001:db8::1')).toBe('2001:db8:0:0::/64')
    expect(agruparIp('::1')).toBe('0:0:0:0::/64')
    expect(agruparIp('2001:db8:1::')).toBe('2001:db8:1:0::/64')
  })
  it('IPv6: normaliza mayúsculas y ceros a la izquierda', () => {
    expect(agruparIp('2001:0DB8:0001:0002::1')).toBe('2001:db8:1:2::/64')
  })
  it('IPv6 con IPv4 incrustada (::ffff:a.b.c.d) se trata como IPv4', () => {
    expect(agruparIp('::ffff:192.0.2.7')).toBe('192.0.2.7')
  })
  it('IPv4 se usa tal cual', () => {
    expect(agruparIp('203.0.113.9')).toBe('203.0.113.9')
  })
  it('sin header → desconocida', () => {
    expect(agruparIp(undefined)).toBe('desconocida')
    expect(agruparIp('')).toBe('desconocida')
  })
  it('valores mal formados caen en un único balde', () => {
    expect(agruparIp('1.2.3.4, 5.6.7.8')).toBe('invalida')
    expect(agruparIp('2001:db8::1::2')).toBe('invalida')
    expect(agruparIp('2001:db8:zz::1')).toBe('invalida')
    expect(agruparIp('999.1.1.1')).toBe('invalida')
    expect(agruparIp('1:2:3:4:5:6:7:8:9')).toBe('invalida')
  })
})
