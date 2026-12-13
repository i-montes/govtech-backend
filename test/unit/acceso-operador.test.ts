import { describe, expect, it } from 'vitest'
import {
  codigoAleatorio,
  anclarSolicitud,
  contadorDe,
  elegirJornada,
  falloSinFila,
  restantesD1,
  mensajeCodigo,
  solicitudCaducada,
  operadorHabilitado
} from '../../src/services/acceso-operador.ts'

const j = (id: string, horaInicio: string, horaFin: string, estado = 'abierta', fecha = '2026-12-12') => ({
  id,
  fecha,
  horaInicio,
  horaFin,
  estado
})

// 2026-12-12 10:00 en Colombia = 15:00Z.
const DIEZ_AM = Date.UTC(2026, 11, 12, 15, 0)

describe('elegirJornada (reloj inyectado)', () => {
  it('elige la jornada en curso y vence en su hora_fin', () => {
    const r = elegirJornada([j('tarde', '13:00', '18:00'), j('manana', '07:00', '12:00')], DIEZ_AM)
    expect(r.jornadaId).toBe('manana')
    expect(r.expiraEn).toBe('2026-12-12T17:00:00.000Z')
  })

  it('sin ninguna en curso, elige la próxima de hoy con hora_inicio más temprana', () => {
    const r = elegirJornada(
      [j('noche', '18:00', '22:00'), j('tarde', '13:00', '17:00'), j('pasada', '06:00', '09:00')],
      DIEZ_AM
    )
    expect(r.jornadaId).toBe('tarde')
    expect(r.expiraEn).toBe('2026-12-12T22:00:00.000Z')
  })

  it('todas terminadas: sin jornada y vence a las 23:59 de hoy en Colombia', () => {
    const r = elegirJornada([j('a', '06:00', '08:00'), j('b', '08:00', '09:59')], DIEZ_AM)
    expect(r.jornadaId).toBeNull()
    expect(r.expiraEn).toBe('2026-12-13T04:59:59.000Z')
  })

  it('ignora una jornada cerrada aunque esté en su horario', () => {
    const r = elegirJornada([j('cerrada', '07:00', '12:00', 'cerrada'), j('luego', '14:00', '16:00')], DIEZ_AM)
    expect(r.jornadaId).toBe('luego')
    const sola = elegirJornada([j('cerrada', '07:00', '12:00', 'cerrada')], DIEZ_AM)
    expect(sola.jornadaId).toBeNull()
  })

  it('a las 21:00 de Colombia (02:00Z del día siguiente) "hoy" sigue siendo el día de Colombia', () => {
    const nueveNoche = Date.UTC(2026, 11, 13, 2, 0)
    const r = elegirJornada([j('noche', '20:00', '23:59')], nueveNoche)
    expect(r.jornadaId).toBe('noche')
    expect(r.expiraEn).toBe('2026-12-13T04:59:00.000Z')
    // Una jornada del 13 (fecha UTC) no es de hoy en Colombia.
    const otra = elegirJornada([j('manana', '07:00', '12:00', 'abierta', '2026-12-13')], nueveNoche)
    expect(otra.jornadaId).toBeNull()
    expect(otra.expiraEn).toBe('2026-12-13T04:59:59.000Z')
  })

  it('la jornada de ejemplo (00:00 a 23:59) está en curso a cualquier hora del día', () => {
    expect(elegirJornada([j('demo', '00:00', '23:59')], Date.UTC(2026, 11, 12, 5, 0)).jornadaId).toBe('demo')
    expect(elegirJornada([j('demo', '00:00', '23:59')], Date.UTC(2026, 11, 13, 4, 58)).jornadaId).toBe('demo')
  })
})

describe('codigoAleatorio', () => {
  it('siempre 4 dígitos', () => {
    for (let i = 0; i < 200; i++) expect(codigoAleatorio()).toMatch(/^\d{4}$/)
  })
})

describe('mensajeCodigo', () => {
  it('usa el texto acordado', () => {
    expect(mensajeCodigo('4821')).toBe(
      'Verídia: tu código para iniciar la jornada es 4821. Vence en 5 minutos. No lo compartas con nadie.'
    )
  })
})

describe('operadorHabilitado', () => {
  const ahora = '2026-12-12T15:00:00.000Z'
  const base = {
    rol: 'operador',
    estado: 'activo',
    bloqueadoHasta: null as string | null,
    fechaExpedicionHash: 'abc'
  }
  it('operador activo, no bloqueado y con fecha correcta', () => {
    expect(operadorHabilitado(base, 'abc', ahora)).toBe(true)
  })
  it('rechaza inexistente, fecha incorrecta, desactivado, otro rol y bloqueado vigente', () => {
    expect(operadorHabilitado(null, 'abc', ahora)).toBe(false)
    expect(operadorHabilitado(base, 'abd', ahora)).toBe(false)
    expect(operadorHabilitado({ ...base, estado: 'desactivado' }, 'abc', ahora)).toBe(false)
    expect(operadorHabilitado({ ...base, rol: 'funcionario' }, 'abc', ahora)).toBe(false)
    expect(operadorHabilitado({ ...base, bloqueadoHasta: '2026-12-12T16:00:00.000Z' }, 'abc', ahora)).toBe(false)
  })
  it('un bloqueo ya vencido no cuenta', () => {
    expect(operadorHabilitado({ ...base, bloqueadoHasta: '2026-12-12T14:00:00.000Z' }, 'abc', ahora)).toBe(true)
  })
})

/** KV en memoria que registra el TTL de cada put y, con reloj, deja vencer las llaves. */
function kvFalso(reloj: () => number = () => 0) {
  const datos = new Map<string, { v: string; vence: number }>()
  const ttls: number[] = []
  const CACHE = {
    async get(k: string, tipo?: string) {
      const e = datos.get(k)
      if (!e || reloj() >= e.vence) return null
      return tipo === 'json' ? JSON.parse(e.v) : e.v
    },
    async put(k: string, v: string, o: { expirationTtl: number }) {
      datos.set(k, { v, vence: reloj() + o.expirationTtl * 1000 })
      ttls.push(o.expirationTtl)
    }
  }
  return { env: { CACHE } as unknown as Env, ttls }
}

describe('contador de solicitudes sin fila (R7, reloj inyectado)', () => {
  const T0 = Date.UTC(2026, 11, 12, 15, 0)
  const HORA = 60 * 60 * 1000

  it('el contador en KV dura 24 h desde la primera falla y no se reinicia a los 5 minutos', async () => {
    const { env, ttls } = kvFalso()
    expect((await falloSinFila(env, 'abcdefghijklmnop', T0)).intentos_restantes).toBe(2)
    expect(ttls[0]).toBe(24 * 60 * 60)
    // 10 minutos después sigue contando (antes expiraba a los 300 s).
    expect((await falloSinFila(env, 'abcdefghijklmnop', T0 + 10 * 60 * 1000)).intentos_restantes).toBe(1)
    expect(ttls[1]).toBe(24 * 60 * 60 - 10 * 60)
    expect((await falloSinFila(env, 'abcdefghijklmnop', T0 + 23 * HORA)).intentos_restantes).toBe(0)
    expect((await falloSinFila(env, 'abcdefghijklmnop', T0 + 23 * HORA)).intentos_restantes).toBe(0)
    expect(ttls[3]).toBe(60 * 60)
  })

  it('una solicitud real de 24 h o más se trata como desconocida', () => {
    const creado = new Date(T0).toISOString()
    expect(solicitudCaducada(creado, T0 + 5 * 60 * 1000)).toBe(false)
    expect(solicitudCaducada(creado, T0 + 24 * HORA - 1)).toBe(false)
    expect(solicitudCaducada(creado, T0 + 24 * HORA)).toBe(true)
    expect(solicitudCaducada('no-es-fecha', T0)).toBe(true)
  })
})

describe('R7: un solo ancla, el momento de emisión (reloj inyectado)', () => {
  const T0 = Date.UTC(2026, 11, 12, 15, 0)
  const HORA = 60 * 60 * 1000
  const SOL = 'abcdefghijklmnop'

  it('una solicitud falsa anclada al emitirse vuelve a 3 en emisión + 24 h, no en primera falla + 24 h', async () => {
    let ahora = T0
    const { env, ttls } = kvFalso(() => ahora)
    await anclarSolicitud(env, SOL, T0)
    expect(ttls[0]).toBe(24 * 60 * 60)
    // Primera falla una hora después de emitir: no mueve el vencimiento.
    ahora = T0 + HORA
    expect((await falloSinFila(env, SOL, ahora)).intentos_restantes).toBe(2)
    expect(ttls[1]).toBe(23 * 60 * 60)
    ahora = T0 + 23 * HORA
    expect((await falloSinFila(env, SOL, ahora)).intentos_restantes).toBe(1)
    // A las 24 h de emitir (aunque solo van 23 h desde la primera falla) arranca de nuevo.
    ahora = T0 + 24 * HORA
    expect((await falloSinFila(env, SOL, ahora)).intentos_restantes).toBe(2)
  })

  it('una real con los 3 intentos gastados lee 0 antes de 24 h y 3→2 después, igual que una falsa', async () => {
    let ahora = T0
    const { env } = kvFalso(() => ahora)
    const real = { creadoEn: new Date(T0).toISOString() }
    await anclarSolicitud(env, 'falsa00000000000', T0)
    ahora = T0 + HORA
    for (let i = 0; i < 3; i++) await falloSinFila(env, 'falsa00000000000', ahora)

    // Antes de las 24 h: la real usa D1 (sin intentos: registrarIntentoFallido da null) → 0.
    ahora = T0 + 23 * HORA
    expect(contadorDe(real, ahora)).toBe('d1')
    expect(restantesD1(null)).toBe(0)
    expect((await falloSinFila(env, 'falsa00000000000', ahora)).intentos_restantes).toBe(0)

    // Desde emisión + 24 h: las dos usan KV y empiezan de nuevo, 2 tras la primera falla.
    ahora = T0 + 24 * HORA
    expect(contadorDe(real, ahora)).toBe('kv')
    expect((await falloSinFila(env, 'real000000000000', ahora)).intentos_restantes).toBe(2)
    expect((await falloSinFila(env, 'falsa00000000000', ahora)).intentos_restantes).toBe(2)
  })

  it('sin fila siempre es KV; una fila real reciente es D1', () => {
    expect(contadorDe(null, T0)).toBe('kv')
    expect(contadorDe({ creadoEn: new Date(T0).toISOString() }, T0 + HORA)).toBe('d1')
    expect(restantesD1(1)).toBe(2)
    expect(restantesD1(3)).toBe(0)
  })
})
