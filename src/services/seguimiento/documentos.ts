/**
 * Clasificación de documentos de SECOP por su nombre de archivo. Es la misma tabla de reglas del paso p03 del
 * pipeline histórico (pipeline/p03_clasificar.py): el orden importa y gana la primera que coincide.
 * Los workers la usan para los documentos nuevos; el pipeline después puede afinarla con el texto del PDF.
 */

/** Mayúsculas, sin tildes y espacios simples (como `comun.norm` del pipeline). */
export function normalizar(texto: string | null | undefined): string {
  if (!texto) return ''
  return texto
    .normalize('NFD')
    .replace(/\p{Mn}/gu, '')
    .toUpperCase()
    .split(/\s+/)
    .filter(Boolean)
    .join(' ')
}

/** Nombre de archivo listo para las reglas: guiones y guiones bajos como espacios. */
export function normalizarNombre(nombre: string | null | undefined): string {
  return normalizar(normalizar(nombre).replace(/[_-]+|\.(?=[A-Z])/g, ' '))
}

type Regla = readonly [etapa: string, categoria: string, confianza: number, rx: RegExp]

export const REGLAS: readonly Regla[] = [
  ['precontractual', 'verificacion_requisitos', 0.95, /VERIFICACION.*REQUISITOS/],
  ['cierre', 'acta_cierre', 0.95, /ACTA (DE )?(TERMINACION|LIQUIDACION|CIERRE)|LIQUIDACION|TERMINACION|PAZ Y SALVO/],
  ['modificacion', 'modificacion', 0.9, /OTRO ?SI|ADICION|PRORROGA|MODIFICACION|SUSPENSION|CESION/],
  ['ejecucion', 'informe_supervision', 0.95, /I?NFORME (DE )?SUPERVISI|INFORME (DEL )?SUPERVISOR|CERTIFICA(DO|CION) DE CUMPLIMIENTO|RECIBIDO A SATISFACCION|RECIBO A SATISFACCION/],
  ['ejecucion', 'informe_contratista', 0.9, /INFORME (DE )?(ACTIVIDADES|EJECUCION|MENSUAL|GESTION|DEL CONTRATISTA|CONTRATISTA|FINAL|PARCIAL)/],
  ['ejecucion', 'cuenta_cobro', 0.9, /CUENTA (DE )?COBRO|FACTURA|\bCOBRO\b/],
  ['ejecucion', 'seguridad_social', 0.9, /PLANILLA|\bPILA\b|SEGURIDAD SOCIAL|APORTES|PARAFISCAL/],
  ['ejecucion', 'orden_pago', 0.85, /ORDEN DE PAGO|\bOP\b|COMPROBANTE DE EGRESO|REL(ACION)? (DE )?PAGO/],
  ['ejecucion', 'informe_contratista', 0.6, /\bINFORME\b/],
  ['contractual', 'designacion_supervisor', 0.6, /^SUPERVISION\b/],
  ['contractual', 'designacion_supervisor', 0.95, /DESIGNACION.*SUPERVIS|SUPERVISOR DESIGNADO/],
  ['contractual', 'acta_inicio', 0.95, /ACTA (DE )?INICIO/],
  ['contractual', 'poliza', 0.9, /POLIZA|GARANTIA/],
  ['contractual', 'registro_presupuestal', 0.9, /\bRPC?\b|REGISTRO PRESUPUESTAL/],
  ['contractual', 'arl', 0.85, /\bARL\b|AFILIACION/],
  ['contractual', 'contrato', 0.95, /PCCNTR.*(FIRMADO|EJECUCION|CERRADO|TERMINADO)|CONTRATO ELECTRONICO|^COMPLEMENTO|COMPLEMENTO ?(AL |DEL )?CONTRATO|\bCONTRATO\b|MINUTA/],
  ['precontractual', 'estudios_previos', 0.9, /ESTUDIOS? PREVIOS?|^EP[- ]|\bEP\b/],
  ['precontractual', 'analisis_sector', 0.9, /ANALISIS (DEL )?SECTOR/],
  ['precontractual', 'cdp', 0.9, /\bCDP\b|DISPONIBILIDAD PRESUPUESTAL/],
  ['precontractual', 'matriz_riesgo', 0.9, /MATRIZ/],
  ['precontractual', 'idoneidad', 0.9, /IDONEIDAD|EXPERIENCIA/],
  ['precontractual', 'insuficiencia_personal', 0.9, /INSUFICIENCIA|INEXISTENCIA/],
  ['precontractual', 'ficha_proyecto', 0.85, /FICHA|\bEBI\b|\bBP-?\d/],
  ['precontractual', 'designacion_estructurador', 0.9, /ESTRUCTURADOR/],
  ['precontractual', 'invitacion', 0.9, /INVITACION/],
  ['contractual', 'paquete_contractual', 0.6, /^CONTRACTUAL|EXPEDIENTE/],
  ['precontractual', 'documentos_contratista', 0.8, /PROPUESTA|DOCUMENTOS|HOJA DE VIDA|\bRUT\b|CEDULA|ANTECEDENTES|CERTIFICADO|DECLARACION (DE )?RENTA|LIBRETA MILITAR|DIPLOMA|ACTA DE GRADO|TARJETA PROFESIONAL/],
  ['precontractual', 'acto_administrativo', 0.85, /DECRETO|RESOLUCION|\bRES\b|CIRCULAR|LINEAMIENTOS|DELEGACION|JUSTIFICACION|ACTO ADMINISTRATIVO|AJUSTADO A DERECHO/]
]

export type ClaseDocumento = { etapa: string; categoria: string; confianza: number }

/** Etapa y categoría según el nombre; `otro` con confianza 0 si ninguna regla coincide. */
export function clasificarNombre(nombre: string | null | undefined): ClaseDocumento {
  const t = normalizarNombre(nombre)
  for (const [etapa, categoria, confianza, rx] of REGLAS) {
    if (rx.test(t)) return { etapa, categoria, confianza }
  }
  return { etapa: 'otro', categoria: 'otro', confianza: 0 }
}

/** Documentos que muestran ejecución: los que cuentan en el eslabón «ejecución» de un programa. */
export const ETAPAS_EJECUCION = new Set(['ejecucion', 'cierre'])
