import { datosAlertaAyuda, datosAlertaContrato, insertarAlertasNuevas } from '../db/queries.ts'

export type Severidad = 'baja' | 'media' | 'alta'

/**
 * Alerta por insertar. `detalle` puede salir por `/v1` (alertas de contrato), así que solo lleva
 * hechos del contrato o de la ayuda: montos, porcentajes y categorías de documentos. Nunca
 * nombres, teléfonos, conteos de beneficiarios ni lo que reportó una persona.
 */
export type NuevaAlerta = {
  contratoId: string | null
  ayudaId: string | null
  tipo: string
  severidad: Severidad
  detalle: string
}

export type ContratoEval = {
  idContrato: string
  valor: number | null
  valorPagado: number | null
  valorTablero: number | null
}
export type PagoEval = { valorAPagar: number | null; pagoConfirmado: number | null }
export type DocumentoEval = { categoria: string | null }

export type AyudaEval = { id: string; monto: number | null }
export type ConfirmacionEval = {
  id: number
  respuesta: string
  montoReportado: number | null
  fecha: string
}

const UMBRAL_TABLERO = 0.05
const UMBRAL_MENOS = 0.9

const monto = (n: number): string => String(Math.round(n))

/** `valor_pagado` del contrato o, si falta, la suma de los pagos confirmados. */
function valorPagado(contrato: ContratoEval, pagos: PagoEval[]): number {
  if (contrato.valorPagado !== null) return contrato.valorPagado
  return pagos
    .filter((p) => p.pagoConfirmado === 1)
    .reduce((s, p) => s + (p.valorAPagar ?? 0), 0)
}

/** Reglas de contrato. Pura. Orden fijo: pagado_sin_informe, diferencia_tablero, pago_sobre_valor. */
export function evaluarContrato(
  contrato: ContratoEval,
  pagos: PagoEval[],
  documentos: DocumentoEval[]
): NuevaAlerta[] {
  const base = { contratoId: contrato.idContrato, ayudaId: null }
  const out: NuevaAlerta[] = []
  const pagado = valorPagado(contrato, pagos)
  const { valor, valorTablero } = contrato

  if (pagado > 0 && !documentos.some((d) => d.categoria === 'informe_contratista')) {
    out.push({
      ...base,
      tipo: 'pagado_sin_informe',
      severidad: 'alta',
      detalle: `Valor pagado ${monto(pagado)} sin documentos de categoría informe_contratista.`
    })
  }
  if (valor !== null && valor > 0 && valorTablero !== null) {
    const dif = Math.abs(valor - valorTablero) / valor
    if (dif > UMBRAL_TABLERO) {
      out.push({
        ...base,
        tipo: 'diferencia_tablero',
        severidad: 'media',
        detalle: `Diferencia de ${(dif * 100).toFixed(1)}% entre el valor del contrato (${monto(valor)}) y el valor del tablero (${monto(valorTablero)}).`
      })
    }
  }
  if (valor !== null && pagado > valor) {
    out.push({
      ...base,
      tipo: 'pago_sobre_valor',
      severidad: 'alta',
      detalle: `Valor pagado (${monto(pagado)}) supera el valor del contrato (${monto(valor)}).`
    })
  }
  return out
}

/** Última confirmación: `fecha` mayor y, a igual fecha, `id` mayor (como el semáforo). */
function ultima(confirmaciones: ConfirmacionEval[]): ConfirmacionEval | undefined {
  let u: ConfirmacionEval | undefined
  for (const c of confirmaciones) {
    if (!u || c.fecha > u.fecha || (c.fecha === u.fecha && c.id > u.id)) u = c
  }
  return u
}

/**
 * Reglas de ayuda sobre la última confirmación. Pura. Estas alertas llevan `ayuda_id` y nunca se
 * publican (R11); aun así el detalle solo trae la regla y el monto de la ayuda, no lo reportado.
 */
export function evaluarAyuda(ayuda: AyudaEval, confirmaciones: ConfirmacionEval[]): NuevaAlerta[] {
  const base = { contratoId: null, ayudaId: ayuda.id }
  const u = ultima(confirmaciones)
  const montoAyuda = ayuda.monto === null ? 'sin monto' : monto(ayuda.monto)
  if (u?.respuesta === 'nada') {
    return [
      {
        ...base,
        tipo: 'confirmacion_nada',
        severidad: 'alta',
        detalle: `Regla confirmacion_nada: la confirmación indica que no se recibió la ayuda de monto ${montoAyuda}.`
      }
    ]
  }
  if (
    u?.respuesta === 'menos' &&
    u.montoReportado !== null &&
    ayuda.monto !== null &&
    u.montoReportado < ayuda.monto * UMBRAL_MENOS
  ) {
    return [
      {
        ...base,
        tipo: 'confirmacion_menos',
        severidad: 'media',
        detalle: `Regla confirmacion_menos: la confirmación indica menos del 90% del monto de la ayuda (${montoAyuda}).`
      }
    ]
  }
  return []
}

/** Evalúa el contrato e inserta las alertas nuevas. null si el contrato no existe. */
export async function generarAlertasContrato(env: Env, contratoId: string): Promise<number | null> {
  const d = await datosAlertaContrato(env, contratoId)
  if (!d) return null
  return insertarAlertasNuevas(env, evaluarContrato(d.contrato, d.pagos, d.documentos))
}

/** Evalúa la ayuda e inserta las alertas nuevas. 0 si la ayuda no existe. */
export async function generarAlertasAyuda(env: Env, ayudaId: string): Promise<number> {
  const d = await datosAlertaAyuda(env, ayudaId)
  if (!d) return 0
  return insertarAlertasNuevas(env, evaluarAyuda(d.ayuda, d.confirmaciones))
}
