import {
  contarDuplicadosPendientes,
  guardarBeneficiario,
  registrarPosiblesDuplicados,
  vecinosParaDuplicado
} from '../db/queries.ts'
import { hmacHex } from '../lib/crypto.ts'
import { idProtegido } from './identity.ts'
import { candidatosDuplicado, normalizarNombre } from './matching.ts'

/** Solo dígitos: `+57 300 123 4567` → `573001234567`. */
export const normalizarTelefono = (telefono: string): string => telefono.replace(/\D/g, '')

/** `hmac(HMAC_SECRET, "tel:" + dígitos)`. El prefijo separa este dominio del de `id_protegido`. */
export function hashTelefono(env: Pick<Env, 'HMAC_SECRET'>, telefono: string): Promise<string> {
  return hmacHex(env.HMAC_SECRET, `tel:${normalizarTelefono(telefono)}`)
}

export type NuevoBeneficiario = {
  tipo_doc: string
  documento: string
  nombre: string
  municipio: string
  comuna?: string
  telefono?: string
}

/**
 * Alta idempotente por documento. Ni el documento, ni el nombre en claro, ni el teléfono se
 * guardan ni se registran: solo `id_protegido`, `nombre_normalizado` y `telefono_hash`.
 */
export async function registrarBeneficiario(env: Env, d: NuevoBeneficiario) {
  const id = await idProtegido(env, d.tipo_doc, d.documento)
  const telefonoHash = d.telefono === undefined ? null : await hashTelefono(env, d.telefono)
  const { creado, perfil } = await guardarBeneficiario(env, {
    idProtegido: id,
    nombreNormalizado: normalizarNombre(d.nombre),
    municipio: d.municipio,
    comuna: d.comuna ?? null,
    telefonoHash
  })
  const vecinos = await vecinosParaDuplicado(env, perfil)
  await registrarPosiblesDuplicados(env, id, candidatosDuplicado(perfil, vecinos))
  return { creado, idProtegido: id, posiblesDuplicados: await contarDuplicadosPendientes(env, id) }
}
