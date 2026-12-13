/**
 * Consultas a datos.gov.co (Socrata) para los workers de seguimiento. Mismos filtros que el paso p02 del
 * pipeline histórico (pipeline/p02_secop.py), para que el worker traiga los contratos nuevos que el histórico
 * habría traído.
 *
 *  - contratos SECOP II  jbjy-vk9h
 *  - archivos SECOP II   dmgg-8hin (lista de documentos por proceso)
 *  - facturas SECOP II   ibyt-yi2f
 */
import { normalizarDocumento } from '../../lib/documentos.ts'
import { normalizar } from './documentos.ts'

export const DS = {
  contratos: 'jbjy-vk9h',
  archivos: 'dmgg-8hin',
  facturas: 'ibyt-yi2f'
} as const

const BASE = 'https://www.datos.gov.co/resource'
// Sin datos de quien opera: un nombre de cliente genérico.
const CABECERAS = { accept: 'application/json', 'user-agent': 'veridia-workers/1.0' }

const lit = (v: string) => `'${v.replaceAll("'", "''")}'`
const TEXTO = ['upper(objeto_del_contrato)', 'upper(descripcion_del_proceso)'] as const
const cualquiera = (patrones: readonly string[]) =>
  '(' + TEXTO.flatMap((c) => patrones.map((p) => `${c} like ${lit(p)}`)).join(' OR ') + ')'

const SISMO = ['%SISMO%', '%TERREMOTO%', '%10 DE AGOSTO%', '%URGENCIA MANIFIESTA%', '%CALAMIDAD P_BLICA%']
const MENCIONA_CALI = ['%SANTIAGO DE CALI%', '%DE CALI%', '% CALI %', '% CALI,%', '% CALI.%', '% CALI;%']
const VALLE = ['%VALLE DEL CAUCA%']
const APOYOS = [
  '%APOYO ECON%', '%APOYOS ECON%', '%AYUDA HUMANITARIA%', '%ASISTENCIA HUMANITARIA%', '%TRANSFERENCIA%MONETARIA%',
  '%DISPERSI%', '%SUBSIDIO%', '%ARRIENDO%', '%ARRENDAMIENTO TEMPORAL%', '%SEGURIDAD ALIMENTARIA%', '%BONO%',
  '%AUXILIO%', '%GIROS%', '%FAMILIAS AFECTADAS%', '%FAMILIAS DAMNIFICADAS%', '%REACTIVACI_N ECON%', '%COMERCIANTES%',
  '%UNIDADES PRODUCTIVAS%'
]
const DE_CALI = "(ciudad = 'Cali' OR upper(nombre_entidad) like '%SANTIAGO DE CALI%')"
const ENTIDADES_APOYO_NACION =
  "(upper(nombre_entidad) like '%GESTI_N DEL RIESGO DE DESASTRES%' OR upper(nombre_entidad) like '%FONDO NACIONAL DE GESTI%' " +
  "OR upper(nombre_entidad) like '%PROSPERIDAD SOCIAL%' OR upper(nombre_entidad) like '%FONVIVIENDA%' " +
  "OR upper(nombre_entidad) like '%FONDO NACIONAL DE VIVIENDA%')"

/** Los filtros de p02, en orden de prioridad (un contrato queda con el primero que lo trae). */
export function filtrosContratos(desde: string): Record<string, string> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(desde)) throw new RangeError('desde debe ser YYYY-MM-DD')
  const D = `fecha_de_firma >= ${lit(desde)}`
  return {
    entidad_cali: `${D} AND ${cualquiera(SISMO)} AND ${DE_CALI}`,
    menciona_cali: `${D} AND ${cualquiera(SISMO)} AND ${cualquiera(MENCIONA_CALI)}`,
    nacional_valle: `${D} AND ${cualquiera(SISMO)} AND orden = 'Nacional' AND ${cualquiera(VALLE)}`,
    nacional_apoyos:
      `${D} AND orden = 'Nacional' AND ((${cualquiera(SISMO)} AND ${cualquiera(APOYOS)}) OR ` +
      `(${ENTIDADES_APOYO_NACION} AND (${cualquiera(SISMO)} OR ${cualquiera(APOYOS)})))`,
    apoyos_cali: `${D} AND ${cualquiera(APOYOS)} AND ${DE_CALI} AND tipo_de_contrato != 'Prestación de servicios'`,
    fondo_milagro:
      `${D} AND (upper(nombre_entidad) like '%FONDO MILAGRO%' OR upper(proveedor_adjudicado) like '%FONDO MILAGRO%' ` +
      `OR ${cualquiera(['%FONDO MILAGRO%'])})`,
    dispersion_apoyo:
      `${D} AND ${cualquiera(['%DISPERSI%'])} AND ${cualquiera(['%APOYO ECON_MICO TEMPORAL%', '%SOLUCI_N TEMPORAL DE VIVIENDA%'])}`
  }
}

export function urlSoql(ds: string, params: Record<string, string>): string {
  const u = new URL(`${BASE}/${ds}.json`)
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v)
  return u.toString()
}

export async function soda<T = Record<string, unknown>>(
  ds: string,
  params: Record<string, string>,
  fetcher: typeof fetch = fetch
): Promise<T[]> {
  const res = await fetcher(urlSoql(ds, params), { headers: CABECERAS })
  if (!res.ok) throw new Error(`datos.gov.co ${ds} respondió ${res.status}`)
  const datos: unknown = await res.json()
  if (!Array.isArray(datos)) throw new Error(`datos.gov.co ${ds} no devolvió un arreglo`)
  return datos as T[]
}

/** `IN (...)` de SoQL para una lista de ids. */
export const enLista = (col: string, ids: string[]) => `${col} in (${ids.map(lit).join(', ')})`

export type FilaContratoSecop = Record<string, unknown> & { id_contrato?: string }

const txt = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)
const num = (v: unknown): number | null => {
  const t = typeof v === 'number' ? String(v) : txt(v)
  const n = t === null ? NaN : Number(t)
  return Number.isFinite(n) ? n : null
}
const fec = (v: unknown): string | null => {
  const t = txt(v)
  return t && /^\d{4}-\d{2}-\d{2}/.test(t) ? t.slice(0, 10) : null
}
const url = (v: unknown): string | null =>
  typeof v === 'object' && v !== null ? txt((v as { url?: unknown }).url) : txt(v)

/** Tipo de entidad como `comun.tipo_entidad` del pipeline. */
export function tipoEntidad(nombre: string | null, orden: string | null): string {
  const n = normalizar(nombre)
  if (n.includes('CAMARA DE COMERCIO')) return 'camara_comercio'
  if (orden && normalizar(orden) === 'NACIONAL') return 'nacion'
  if (n.includes('GOBERNACION') || n.includes('DEPARTAMENTO DEL VALLE')) return 'gobernacion'
  if (['SANTIAGO DE CALI', 'ALCALDIA', 'MUNICIPIO DE', 'DISTRITO'].some((k) => n.includes(k))) return 'alcaldia'
  return 'otro_publico'
}

/** Fila de SECOP II → contrato y su entidad (id `secop_<codigo>` como en el pipeline). */
export function mapearContratoSecop(c: FilaContratoSecop, origen: string) {
  const id = txt(c.id_contrato)
  if (!id) throw new Error('fila de SECOP sin id_contrato')
  const entidadId = `secop_${txt(c.codigo_entidad) ?? txt(c.nit_entidad) ?? 'sin_codigo'}`
  return {
    entidad: {
      id: entidadId,
      nombre: txt(c.nombre_entidad) ?? entidadId,
      tipo: tipoEntidad(txt(c.nombre_entidad), txt(c.orden)),
      nit: normalizarDocumento(c.nit_entidad),
      municipio: txt(c.ciudad),
      departamento: txt(c.departamento),
      orden: txt(c.orden)
    },
    contrato: {
      id_contrato: id,
      referencia: txt(c.referencia_del_contrato),
      proceso: txt(c.proceso_de_compra),
      entidad_id: entidadId,
      contratista: txt(c.proveedor_adjudicado),
      // normalizado; si es de una persona natural no se guarda (seguimiento.ts), pero las reglas de alcance lo usan
      documento_contratista: normalizarDocumento(c.documento_proveedor),
      tipo_contrato: txt(c.tipo_de_contrato),
      modalidad: txt(c.modalidad_de_contratacion),
      justificacion_modalidad: txt(c.justificacion_modalidad_de),
      objeto: txt(c.objeto_del_contrato) ?? txt(c.descripcion_del_proceso),
      valor: num(c.valor_del_contrato),
      valor_facturado: num(c.valor_facturado),
      valor_pagado: num(c.valor_pagado),
      fecha_firma: fec(c.fecha_de_firma),
      fecha_inicio: fec(c.fecha_de_inicio_del_contrato),
      fecha_fin: fec(c.fecha_de_fin_del_contrato),
      estado: txt(c.estado_contrato),
      municipio: txt(c.ciudad),
      departamento: txt(c.departamento),
      url_proceso: url(c.urlproceso),
      origen
    }
  }
}

/** Fila de archivos (dmgg-8hin) → documento. */
export function mapearArchivo(d: Record<string, unknown>) {
  const id = txt(d.id_documento)
  if (!id) return null
  return {
    id_documento: id,
    contrato_numero: txt(d.n_mero_de_contrato),
    proceso: txt(d.proceso),
    nombre_archivo: txt(d.nombre_archivo),
    extension: (txt(d.extensi_n) ?? '').toLowerCase() || null,
    tamano: num(d.tamanno_archivo),
    fecha_carga: fec(d.fecha_carga),
    url: url(d.url_descarga_documento)
  }
}

/** Fila de facturas (ibyt-yi2f) → pago. */
export function mapearFactura(f: Record<string, unknown>) {
  const contrato = txt(f.id_contrato)
  const idPago = txt(f.id_pago)
  if (!contrato || !idPago) return null
  return {
    contrato_id: contrato,
    id_pago: idPago,
    numero_factura: txt(f.numero_de_factura),
    fecha_factura: fec(f.fecha_factura),
    valor_total: num(f.valor_total),
    valor_a_pagar: num(f.valor_a_pagar),
    estado: txt(f.estado),
    pago_confirmado: f.pago_confirmado === true || f.pago_confirmado === 'true' ? 1 : 0,
    fecha_estimada_pago: fec(f.fecha_estiamda_de_pago)
  }
}
