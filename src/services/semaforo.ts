export type Color = 'verde' | 'amarillo' | 'rojo'

export type AyudaSemaforo = { id: string; estado: string; fecha: string | null }
export type ConfirmacionSemaforo = { ayudaId: string; respuesta: string }
export type AlertaSemaforo = { severidad: string; estado: string }
export type Semaforo = { color: Color; razones: string[] }

export const RAZONES = {
  alertaAlta: 'Alerta abierta de severidad alta',
  confirmacionNada: 'El beneficiario confirmó que no recibió nada',
  confirmacionMenos: 'El beneficiario confirmó que recibió menos',
  enDisputa: 'Ayuda en disputa',
  duplicados: 'Posibles duplicados pendientes',
  sinConfirmar: 'Reportada hace más de 30 días sin confirmar'
} as const

const DIA_MS = 86_400_000
const PLAZO_CONFIRMACION_MS = 30 * DIA_MS

/** Fecha `YYYY-MM-DD` (o ISO) en ms UTC; NaN si no se puede leer. */
function fechaMs(fecha: string): number {
  return Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(fecha) ? `${fecha}T00:00:00Z` : fecha)
}

/**
 * Semáforo de un beneficiario. Pura: no lee reloj ni base.
 * - rojo: alerta `abierta` de severidad `alta`, o alguna confirmación `nada`.
 * - amarillo: confirmación `menos`, ayuda `en_disputa`, duplicados pendientes, o ayuda
 *   `reportada` sin confirmaciones con `fecha` de hace más de 30 días.
 * - verde: el resto.
 * `razones` lista cada regla que se cumplió una vez: primero las rojas, luego las amarillas.
 */
export function calcularSemaforo(
  ayudas: AyudaSemaforo[],
  confirmaciones: ConfirmacionSemaforo[],
  alertas: AlertaSemaforo[],
  duplicadosPendientes: number,
  ahoraMs: number
): Semaforo {
  const respuestas = new Set(confirmaciones.map((c) => c.respuesta))
  const confirmadas = new Set(confirmaciones.map((c) => c.ayudaId))

  const rojas: string[] = []
  if (alertas.some((a) => a.estado === 'abierta' && a.severidad === 'alta')) rojas.push(RAZONES.alertaAlta)
  if (respuestas.has('nada')) rojas.push(RAZONES.confirmacionNada)

  const amarillas: string[] = []
  if (respuestas.has('menos')) amarillas.push(RAZONES.confirmacionMenos)
  if (ayudas.some((a) => a.estado === 'en_disputa')) amarillas.push(RAZONES.enDisputa)
  if (duplicadosPendientes > 0) amarillas.push(RAZONES.duplicados)
  const sinConfirmar = ayudas.some(
    (a) =>
      a.estado === 'reportada' &&
      !confirmadas.has(a.id) &&
      a.fecha !== null &&
      ahoraMs - fechaMs(a.fecha) > PLAZO_CONFIRMACION_MS
  )
  if (sinConfirmar) amarillas.push(RAZONES.sinConfirmar)

  const color: Color = rojas.length > 0 ? 'rojo' : amarillas.length > 0 ? 'amarillo' : 'verde'
  return { color, razones: [...rojas, ...amarillas] }
}
