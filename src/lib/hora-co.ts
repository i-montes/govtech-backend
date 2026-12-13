/** Colombia es UTC−5 fijo (sin horario de verano). */
const DESFASE_MS = 5 * 60 * 60 * 1000

/** `AAAA-MM-DD` en hora de Colombia para el instante `ms` (epoch ms). */
export function fechaCo(ms: number): string {
  return new Date(ms - DESFASE_MS).toISOString().slice(0, 10)
}

/** ISO UTC (con `Z`) de `fecha` (`AAAA-MM-DD`) y `hora` (`HH:MM`) en hora de Colombia. */
export function instanteCo(fecha: string, hora: string): string {
  return new Date(Date.parse(`${fecha}T${hora}:00.000Z`) + DESFASE_MS).toISOString()
}

/** ISO UTC de las 23:59:59 del día de Colombia que contiene `ms`. */
export function finDelDiaCo(ms: number): string {
  return new Date(Date.parse(`${fechaCo(ms)}T23:59:59.000Z`) + DESFASE_MS).toISOString()
}
