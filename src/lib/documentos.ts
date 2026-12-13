/**
 * Números de documento de contratistas y entidades (cédula, NIT): un solo formato en todo el sistema.
 * El pipeline (pipeline/comun.py: normalizar_documento, es_persona_natural) aplica exactamente lo mismo.
 *
 * Fuente: Orden Administrativa DIAN 0004 de 1989
 * (https://normograma.dian.gov.co/dian/compilacion/docs/orden_administrativa_dian_0004_1989.htm):
 * - el NIT de una persona jurídica va de 800.000.000 a 999.999.999 (9 dígitos);
 * - el de una persona natural es su cédula; los rangos 600.000.000–799.999.999 también eran de personas naturales;
 * - el dígito de verificación es módulo 11 con pesos 3, 7, 13, 17, 19, 23, 29, 37, 41, 43, 47, 53, 59, 67, 71
 *   desde el último dígito.
 */

const PESOS_DV = [3, 7, 13, 17, 19, 23, 29, 37, 41, 43, 47, 53, 59, 67, 71]

/** Dígito de verificación de la DIAN para una base de sólo dígitos (hasta 15). */
export function digitoVerificacion(base: string): number {
  let suma = 0
  const digitos = [...base].reverse()
  for (let i = 0; i < digitos.length; i++) suma += Number(digitos[i]) * PESOS_DV[i]!
  const r = suma % 11
  return r > 1 ? 11 - r : r
}

/**
 * Forma única de un número de documento:
 * - sin puntos, comas, espacios ni signos (`16.123.456` → `16123456`, `12345678.` → `12345678`);
 * - sin el dígito de verificación cuando viene con guion (`899999466-8` → `899999466`) o pegado a un NIT de
 *   9 dígitos que empieza por 8 o 9 y el dígito cuadra (`8903990295` → `890399029`);
 * - sin ceros a la izquierda; letras en mayúscula (pasaportes);
 * - null si no trae ningún dígito (`No Definido`, vacío).
 */
export function normalizarDocumento(valor: unknown): string | null {
  let s = String(valor ?? '').trim().toUpperCase()
  if (!/\d/.test(s)) return null
  const conGuion = /^([\d.,\s]+?)\s*-\s*(\d)$/.exec(s)
  if (conGuion) s = conGuion[1]!
  s = s.replace(/[^0-9A-Z]/g, '')
  if (/^\d+$/.test(s)) {
    s = s.replace(/^0+/, '')
    if (s.length === 10 && /^[89]/.test(s) && digitoVerificacion(s.slice(0, 9)) === Number(s[9])) s = s.slice(0, 9)
  }
  return s || null
}

/** ¿NIT de persona jurídica? 9 dígitos que empiezan por 8 o 9, ya normalizado. */
export const esNitPersonaJuridica = (doc: string | null) => doc !== null && /^[89]\d{8}$/.test(doc)

/**
 * ¿Documento de persona natural? Todo número que, normalizado, no es un NIT de persona jurídica: cédulas, cédulas
 * con dígito de verificación, pasaportes y los rangos de NIT de personas naturales. Ante la duda, persona: su
 * número no se guarda y su nombre no se publica.
 */
export function esPersonaNatural(valor: unknown): boolean {
  const n = normalizarDocumento(valor)
  return n !== null && !esNitPersonaJuridica(n)
}

/** Lo que se guarda como documento de un contratista: el NIT normalizado de una empresa, o null. */
export const documentoContratistaGuardable = (valor: unknown): string | null => {
  const n = normalizarDocumento(valor)
  return n !== null && esNitPersonaJuridica(n) ? n : null
}
