import { normalizarDocumento } from '../lib/documentos.ts'
import type { contratos } from '../db/schema.ts'

/** Contratos electrónicos de SECOP II en datos.gov.co. */
export const SECOP_URL = 'https://www.datos.gov.co/resource/jbjy-vk9h.json'

const LIMITE_DEFECTO = 1000
const LIMITE_MAX = 50000

export type NewContrato = typeof contratos.$inferInsert

/** Fila cruda del dataset `jbjy-vk9h`. Socrata entrega los números como texto. */
export type ContratoSecop = {
  id_contrato: string
  referencia_del_contrato?: string
  proceso_de_compra?: string
  nombre_entidad?: string
  nit_entidad?: string
  proveedor_adjudicado?: string
  documento_proveedor?: string
  tipo_de_contrato?: string
  modalidad_de_contratacion?: string
  objeto_del_contrato?: string
  valor_del_contrato?: string
  valor_facturado?: string
  valor_pagado?: string
  fecha_de_firma?: string
  fecha_de_inicio_del_contrato?: string
  fecha_de_fin_del_contrato?: string
  estado_contrato?: string
  ciudad?: string
  departamento?: string
  urlproceso?: string | { url?: string }
  [campo: string]: unknown
}

export type ParamsContratos = {
  desde: string
  municipio?: string
  limite?: number
  offset?: number
}

/** Literal de texto SoQL: comillas simples duplicadas. */
const literal = (v: string) => `'${v.replaceAll("'", "''")}'`

function fechaValida(v: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v)
  if (!m) return false
  const d = new Date(`${v}T00:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v
}

/** URL SoQL de contratos firmados desde `desde` (YYYY-MM-DD), opcionalmente en un municipio. */
export function consultaContratos(p: ParamsContratos): URL {
  if (!fechaValida(p.desde)) throw new RangeError('desde debe ser una fecha YYYY-MM-DD.')
  const limite = p.limite ?? LIMITE_DEFECTO
  if (!Number.isInteger(limite) || limite < 1 || limite > LIMITE_MAX) {
    throw new RangeError(`limite debe ser un entero entre 1 y ${LIMITE_MAX}.`)
  }
  const offset = p.offset ?? 0
  if (!Number.isInteger(offset) || offset < 0) {
    throw new RangeError('offset debe ser un entero mayor o igual a 0.')
  }

  const condiciones = [`fecha_de_firma >= ${literal(p.desde)}`]
  if (p.municipio !== undefined) condiciones.push(`ciudad = ${literal(p.municipio)}`)

  const url = new URL(SECOP_URL)
  url.searchParams.set('$where', condiciones.join(' AND '))
  url.searchParams.set('$limit', String(limite))
  url.searchParams.set('$offset', String(offset))
  // Orden estable para paginar con $offset.
  url.searchParams.set('$order', 'id_contrato')
  return url
}

/** Trae una página de contratos de SECOP II. `fetcher` se inyecta en las pruebas. */
export async function traerContratos(
  params: ParamsContratos,
  fetcher: typeof fetch = fetch
): Promise<ContratoSecop[]> {
  const url = consultaContratos(params)
  const res = await fetcher(url.toString(), { headers: { accept: 'application/json' } })
  if (!res.ok) throw new Error(`datos.gov.co respondió ${res.status}`)
  const datos: unknown = await res.json()
  if (!Array.isArray(datos)) throw new Error('datos.gov.co no devolvió un arreglo')
  return datos as ContratoSecop[]
}

const texto = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : null

const numero = (v: unknown): number | null => {
  const t = typeof v === 'number' ? String(v) : texto(v)
  if (t === null) return null
  const n = Number(t)
  return Number.isFinite(n) ? n : null
}

/** `2026-09-15T00:00:00.000` → `2026-09-15`. */
const fecha = (v: unknown): string | null => {
  const t = texto(v)
  if (t === null) return null
  const d = t.slice(0, 10)
  return fechaValida(d) ? d : null
}

const urlDe = (v: ContratoSecop['urlproceso']): string | null =>
  typeof v === 'object' && v !== null ? texto(v.url) : texto(v)

/** Fila de SECOP II → fila de `contratos`. Sin `entidad_id`: se asigna al cruzar con entidades. */
export function mapearContrato(row: ContratoSecop): NewContrato {
  const idContrato = texto(row.id_contrato)
  if (!idContrato) throw new Error('La fila de SECOP no trae id_contrato.')
  return {
    idContrato,
    referencia: texto(row.referencia_del_contrato),
    proceso: texto(row.proceso_de_compra),
    contratista: texto(row.proveedor_adjudicado),
    documentoContratista: normalizarDocumento(row.documento_proveedor),
    tipoContrato: texto(row.tipo_de_contrato),
    modalidad: texto(row.modalidad_de_contratacion),
    objeto: texto(row.objeto_del_contrato),
    valor: numero(row.valor_del_contrato),
    valorFacturado: numero(row.valor_facturado),
    valorPagado: numero(row.valor_pagado),
    fechaFirma: fecha(row.fecha_de_firma),
    fechaInicio: fecha(row.fecha_de_inicio_del_contrato),
    fechaFin: fecha(row.fecha_de_fin_del_contrato),
    estado: texto(row.estado_contrato),
    municipio: texto(row.ciudad),
    departamento: texto(row.departamento),
    urlProceso: urlDe(row.urlproceso),
    origen: 'palabra_clave'
  }
}
