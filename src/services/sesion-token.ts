import { hmacHex, exigirSecreto } from '../lib/crypto.ts'
import { normalizarDocumento } from './identity.ts'

export type PrefijoSesion = 'vso' | 'vsp'

const SESION_RE = {
  vso: /^vso_([a-z0-9]{16})_([A-Za-z0-9_-]{43})$/,
  vsp: /^vsp_([a-z0-9]{16})_([A-Za-z0-9_-]{43})$/
}

export function formatoSesion(id: string, secreto: string, prefijo: PrefijoSesion = 'vso'): string {
  return `${prefijo}_${id}_${secreto}`
}

export function parsearSesion(raw: string, prefijo: PrefijoSesion = 'vso'): { id: string; secreto: string } | null {
  const m = SESION_RE[prefijo].exec(raw)
  return m ? { id: m[1]!, secreto: m[2]! } : null
}

/** Correo normalizado: trim y minúsculas. */
export function normalizarCorreo(correo: string): string {
  return correo.trim().toLowerCase()
}

/** Primer carácter + `*****` + `@dominio`: no revela el largo del usuario. "n*****@cali.gov.co". */
export function correoEnmascarado(correo: string): string {
  const c = normalizarCorreo(correo)
  const i = c.lastIndexOf('@')
  const local = i < 0 ? c : c.slice(0, i)
  return `${[...local][0] ?? ''}*****${i < 0 ? '' : c.slice(i)}`
}

/** `***` + últimos 4 caracteres del teléfono. */
export function celularEnmascarado(tel: string): string {
  return `***${tel.slice(-4)}`
}

/** Celular falso estable por documento: `***` + 4 dígitos derivados de un HMAC. */
export async function celularFalso(
  env: Pick<Env, 'HMAC_SECRET'>,
  documentoHash: string
): Promise<string> {
  const hex = await hmacHex(exigirSecreto(env.HMAC_SECRET), `mask:${documentoHash}`)
  const n = parseInt(hex.slice(0, 8), 16) % 10000
  return `***${String(n).padStart(4, '0')}`
}

/** HMAC(claveJornada, "TIPO:NUMERO") con la misma normalización que `idProtegido`. */
export async function claveLista(
  claveJornada: string,
  tipo: string,
  numero: string
): Promise<string> {
  const n = normalizarDocumento(tipo, numero)
  return hmacHex(exigirSecreto(claveJornada), `${n.tipo}:${n.documento}`)
}

/**
 * Enmascarado de largo fijo: la primera palabra queda en sus 3 primeros caracteres más `**`; cada
 * una de las demás, en su primer carácter más `***`. "María López" → "Mar** L***".
 */
export function nombreEnmascarado(nombre: string): string {
  return nombre
    .trim()
    .split(/\s+/)
    .map((palabra, i) =>
      i === 0 ? [...palabra].slice(0, 3).join('') + '**' : [...palabra].slice(0, 1).join('') + '***'
    )
    .join(' ')
}

/** "1000000001" → "****0001". */
export function documentoEnmascarado(numero: string): string {
  return `****${numero.slice(-4)}`
}

/**
 * Historial público de una entrada de la lista: solo `{ tipo_apoyo, entidad, fecha }`, todos texto.
 * Lo demás (un monto futuro, por ejemplo) se descarta; una entrada que no sea objeto o no tenga los
 * tres campos se omite.
 */
export function historialPublico(json: string): { tipo_apoyo: string; entidad: string; fecha: string }[] {
  let v: unknown
  try {
    v = JSON.parse(json)
  } catch {
    return []
  }
  if (!Array.isArray(v)) return []
  return v.flatMap((e) => {
    if (typeof e !== 'object' || e === null) return []
    const { tipo_apoyo, entidad, fecha } = e as Record<string, unknown>
    return typeof tipo_apoyo === 'string' && typeof entidad === 'string' && typeof fecha === 'string'
      ? [{ tipo_apoyo, entidad, fecha }]
      : []
  })
}
