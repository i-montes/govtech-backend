/**
 * Cuándo se puede enviar un mensaje de WhatsApp: nunca entre las 9:00 p. m. y las 5:00 a. m. de Colombia (UTC−5 fijo).
 * Un envío que caiga en esa franja se corre al borde más cercano: 10:00 p. m. → 9:00 p. m.; 4:00 a. m. → 5:00 a. m.
 * Si el borde más cercano ya pasó (p. ej. son las 10:30 p. m. y el envío era para ya), sale a las 5:00 a. m.
 */
const HORA_MS = 3_600_000
const DIA_MS = 24 * HORA_MS
const DESFASE_MS = 5 * HORA_MS
export const NOCHE_DESDE = 21
export const NOCHE_HASTA = 5
/** Tolerancia del cron: un envío de las 9:00 p. m. que sale a las 9:10 p. m. todavía vale. */
export const GRACIA_MS = 10 * 60_000

/** Milisegundos desde la medianoche de Colombia para el instante `ms`. */
const enElDia = (ms: number) => (((ms - DESFASE_MS) % DIA_MS) + DIA_MS) % DIA_MS

/** true si `ms` cae entre las 9:00 p. m. (exclusivo, más la gracia) y las 5:00 a. m. (exclusivo). */
export function enFranjaProhibida(ms: number, graciaMs = 0): boolean {
  const t = enElDia(ms)
  return t > NOCHE_DESDE * HORA_MS + graciaMs || t < NOCHE_HASTA * HORA_MS
}

/** Instante permitido más cercano a `objetivoMs`, nunca antes de `ahoraMs`. */
export function momentoPermitido(objetivoMs: number, ahoraMs: number): number {
  const objetivo = Math.max(objetivoMs, ahoraMs)
  if (!enFranjaProhibida(objetivo)) return objetivo
  const t = enElDia(objetivo)
  const inicioDia = objetivo - t
  // franja que empieza a las 9 p. m.: si son las 2 a. m., empezó la noche anterior
  const noche = t >= NOCHE_DESDE * HORA_MS ? inicioDia + NOCHE_DESDE * HORA_MS : inicioDia - DIA_MS + NOCHE_DESDE * HORA_MS
  const manana = noche + (24 - NOCHE_DESDE + NOCHE_HASTA) * HORA_MS
  const alBordeDeLaNoche = objetivoMs - noche <= manana - objetivoMs
  return alBordeDeLaNoche && noche >= ahoraMs ? noche : manana
}

/** Próximo recordatorio: 24 h después del aviso anterior, corrido si cae de noche. */
export const proximoAviso = (ultimoAvisoMs: number, ahoraMs: number) => momentoPermitido(ultimoAvisoMs + DIA_MS, ahoraMs)
