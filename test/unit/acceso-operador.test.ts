import { describe, expect, it } from 'vitest'
import {
  codigoAleatorio,
  anclarSolicitud,
  contadorDe,
  elegirJornada,
  falloSinFila,
  restantesCodigo,
  mensajeCodigo,
  solicitudCaducada,
  operadorHabilitado
} from '../../src/services/acceso-operador.ts'
import { SQL_ANCLAR_CONTADOR, SQL_FALLO_CONTADOR, SQL_PURGAR_CONTADORES } from '../../src/db/operador.ts'
import { d1Sobre, nuevaBase } from './base-sqlite.ts'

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

/** D1 sobre `node:sqlite` con las migraciones reales: la misma SQL que corre en producción. */
function d1Real() {
  const db = nuevaBase()
  const fila = (id: string) =>
    db.prepare('SELECT intentos, expira_en FROM contadores_solicitud WHERE id = ?').get(id) as
      | { intentos: number; expira_en: string }
      | undefined
  return { env: d1Sobre(db), db, fila }
}

const T0 = Date.UTC(2026, 11, 12, 15, 0)
const HORA = 60 * 60 * 1000
const iso = (ms: number) => new Date(ms).toISOString()

describe('contador de solicitudes sin fila en D1 (R7, R10, reloj inyectado)', () => {
  it('sin fila arranca en 1 con 24 h desde la primera falla, y no se reinicia a los 5 minutos', async () => {
    const { env, fila } = d1Real()
    expect((await falloSinFila(env, 'abcdefghijklmnop', T0)).intentos_restantes).toBe(2)
    expect(fila('abcdefghijklmnop')).toEqual({ intentos: 1, expira_en: iso(T0 + 24 * HORA) })
    expect((await falloSinFila(env, 'abcdefghijklmnop', T0 + 10 * 60 * 1000)).intentos_restantes).toBe(1)
    expect((await falloSinFila(env, 'abcdefghijklmnop', T0 + 23 * HORA)).intentos_restantes).toBe(0)
    // Tope en 3 (CHECK 0..3): una cuarta falla sigue en 0 y no cambia el vencimiento.
    expect((await falloSinFila(env, 'abcdefghijklmnop', T0 + 23 * HORA)).intentos_restantes).toBe(0)
    expect(fila('abcdefghijklmnop')).toEqual({ intentos: 3, expira_en: iso(T0 + 24 * HORA) })
  })

  it('una solicitud real de 24 h o más se trata como desconocida', () => {
    const creado = iso(T0)
    expect(solicitudCaducada(creado, T0 + 5 * 60 * 1000)).toBe(false)
    expect(solicitudCaducada(creado, T0 + 24 * HORA - 1)).toBe(false)
    expect(solicitudCaducada(creado, T0 + 24 * HORA)).toBe(true)
    expect(solicitudCaducada('no-es-fecha', T0)).toBe(true)
  })

  it('el ancla no pisa un contador existente (ON CONFLICT DO NOTHING)', async () => {
    const { env, fila } = d1Real()
    await anclarSolicitud(env, 'abcdefghijklmnop', T0)
    await falloSinFila(env, 'abcdefghijklmnop', T0 + HORA)
    await anclarSolicitud(env, 'abcdefghijklmnop', T0 + 2 * HORA)
    expect(fila('abcdefghijklmnop')).toEqual({ intentos: 1, expira_en: iso(T0 + 24 * HORA) })
  })

  it('una ráfaga simultánea da 2, 1, 0 en una falsa, como en una real (R10)', async () => {
    const { env } = d1Real()
    await anclarSolicitud(env, 'falsa00000000000', T0)
    const r = await Promise.all([0, 1, 2].map(() => falloSinFila(env, 'falsa00000000000', T0 + HORA)))
    expect(r.map((x) => x.intentos_restantes).sort()).toEqual([0, 1, 2])
  })

  it('SQL_FALLO_CONTADOR: sin fila, vigente, en el tope y vencida', () => {
    const { db } = d1Real()
    const fallo = (id: string, ahora: number) =>
      (db.prepare(SQL_FALLO_CONTADOR).get(id, iso(ahora + 24 * HORA), iso(ahora)) as { intentos: number }).intentos
    db.prepare(SQL_ANCLAR_CONTADOR).run('s', iso(T0 + 24 * HORA))
    expect(fallo('s', T0 + HORA)).toBe(1)
    expect(fallo('s', T0 + HORA)).toBe(2)
    expect(fallo('s', T0 + HORA)).toBe(3)
    expect(fallo('s', T0 + HORA)).toBe(3)
    // Justo en expira_en cuenta como vencida: vuelve a 1 con 24 h nuevas.
    expect(fallo('s', T0 + 24 * HORA)).toBe(1)
    const f = db.prepare('SELECT intentos, expira_en FROM contadores_solicitud WHERE id = ?').get('s')
    expect(f).toEqual({ intentos: 1, expira_en: iso(T0 + 48 * HORA) })
    expect(fallo('nueva', T0)).toBe(1)
  })

  it('SQL_PURGAR_CONTADORES borra solo las vencidas', () => {
    const { db, fila } = d1Real()
    db.prepare(SQL_ANCLAR_CONTADOR).run('vieja', iso(T0))
    db.prepare(SQL_ANCLAR_CONTADOR).run('viva', iso(T0 + HORA))
    db.prepare(SQL_PURGAR_CONTADORES).run(iso(T0))
    expect(fila('vieja')).toBeUndefined()
    expect(fila('viva')).toBeDefined()
  })
})

describe('R7: un solo ancla, el momento de emisión (reloj inyectado)', () => {
  const SOL = 'abcdefghijklmnop'

  it('una solicitud falsa anclada al emitirse vuelve a 3 en emisión + 24 h, no en primera falla + 24 h', async () => {
    const { env, fila } = d1Real()
    await anclarSolicitud(env, SOL, T0)
    expect(fila(SOL)).toEqual({ intentos: 0, expira_en: iso(T0 + 24 * HORA) })
    // Primera falla una hora después de emitir: no mueve el vencimiento.
    expect((await falloSinFila(env, SOL, T0 + HORA)).intentos_restantes).toBe(2)
    expect(fila(SOL)?.expira_en).toBe(iso(T0 + 24 * HORA))
    expect((await falloSinFila(env, SOL, T0 + 23 * HORA)).intentos_restantes).toBe(1)
    // A las 24 h de emitir (aunque solo van 23 h desde la primera falla) arranca de nuevo.
    expect((await falloSinFila(env, SOL, T0 + 24 * HORA)).intentos_restantes).toBe(2)
  })

  it('una real con los 3 intentos gastados lee 0 antes de 24 h y 3→2 después, igual que una falsa', async () => {
    const { env } = d1Real()
    const real = { creadoEn: iso(T0) }
    await anclarSolicitud(env, 'falsa00000000000', T0)
    for (let i = 0; i < 3; i++) await falloSinFila(env, 'falsa00000000000', T0 + HORA)

    // Antes de las 24 h: la real usa codigos_acceso (sin intentos: registrarIntentoFallido da null) → 0.
    expect(contadorDe(real, T0 + 23 * HORA)).toBe('codigo')
    expect(restantesCodigo(null)).toBe(0)
    expect((await falloSinFila(env, 'falsa00000000000', T0 + 23 * HORA)).intentos_restantes).toBe(0)

    // Desde emisión + 24 h: las dos usan contadores_solicitud y empiezan de nuevo, 2 tras la primera falla.
    expect(contadorDe(real, T0 + 24 * HORA)).toBe('solicitud')
    expect((await falloSinFila(env, 'real000000000000', T0 + 24 * HORA)).intentos_restantes).toBe(2)
    expect((await falloSinFila(env, 'falsa00000000000', T0 + 24 * HORA)).intentos_restantes).toBe(2)
  })

  it('sin fila siempre es contadores_solicitud; una fila real reciente es codigos_acceso', () => {
    expect(contadorDe(null, T0)).toBe('solicitud')
    expect(contadorDe({ creadoEn: iso(T0) }, T0 + HORA)).toBe('codigo')
    expect(restantesCodigo(1)).toBe(2)
    expect(restantesCodigo(3)).toBe(0)
  })
})
