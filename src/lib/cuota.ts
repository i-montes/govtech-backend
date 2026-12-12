/** Funciones puras de la cuota diaria: las usa el Durable Object `CuotaToken` y se prueban aparte. */

export const DIA_MS = 86_400_000

/** Días de historial que conserva el Durable Object (además del día en curso). */
export const DIAS_HISTORIAL = 7

/** `ms` → `YYYY-MM-DD` del día UTC. */
export function diaUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

/** Medianoche UTC siguiente a `ms`, en ms. */
export function inicioSiguienteDiaUtc(ms: number): number {
  return (Math.floor(ms / DIA_MS) + 1) * DIA_MS
}

/** Segundos enteros desde `ahoraMs` hasta `hastaMs`, redondeados hacia arriba y como mínimo 1. */
export function segundosHasta(hastaMs: number, ahoraMs: number): number {
  return Math.max(1, Math.ceil((hastaMs - ahoraMs) / 1000))
}

export type DecisionCuota = {
  permitido: boolean
  nuevoN: number
  restante: number
  reiniciaEnMs: number
}

/**
 * Decide si se permite una llamada más. Si ya se alcanzó el límite rechaza sin incrementar,
 * para que las llamadas rechazadas no hagan crecer el contador. Un límite que no sea un número
 * finito positivo rechaza siempre.
 */
export function decidirCuota(nActual: number, limite: number, ahoraMs: number): DecisionCuota {
  const reiniciaEnMs = inicioSiguienteDiaUtc(ahoraMs)
  const tope = Number.isFinite(limite) ? Math.floor(limite) : 0
  if (!(nActual < tope)) {
    return { permitido: false, nuevoN: nActual, restante: 0, reiniciaEnMs }
  }
  const nuevoN = nActual + 1
  return { permitido: true, nuevoN, restante: tope - nuevoN, reiniciaEnMs }
}
