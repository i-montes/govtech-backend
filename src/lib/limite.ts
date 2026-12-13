/** Funciones puras del límite estricto por IP: las usa el Durable Object `LimiteEstricto` y se prueban aparte. */

export type DecisionVentana = { permitido: boolean; inicio: number; n: number; reiniciaEnMs: number }

/**
 * Ventana fija: cuenta las llamadas desde `inicio` y, al pasar `ventanaMs`, empieza una nueva. Si ya se alcanzó el
 * límite rechaza sin incrementar, para que los rechazos no alarguen el bloqueo. Un límite inválido rechaza siempre.
 */
export function decidirVentana(
  previa: { inicio: number; n: number } | null,
  limite: number,
  ventanaMs: number,
  ahoraMs: number
): DecisionVentana {
  const vigente = previa !== null && ahoraMs - previa.inicio < ventanaMs && ahoraMs >= previa.inicio
  const inicio = vigente ? previa.inicio : ahoraMs
  const n = vigente ? previa.n : 0
  const tope = Number.isFinite(limite) ? Math.floor(limite) : 0
  const reiniciaEnMs = inicio + ventanaMs
  if (!(n < tope)) return { permitido: false, inicio, n, reiniciaEnMs }
  return { permitido: true, inicio, n: n + 1, reiniciaEnMs }
}
