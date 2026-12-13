import {
  contarDuplicadosPendientes,
  guardarBeneficiario,
  registrarPosiblesDuplicados,
  vecinosParaDuplicado
} from '../db/queries.ts'
import { programarBienvenida } from './bienvenida.ts'
import { cifrar } from '../lib/cifrado.ts'
import { exigirSecreto, hmacHex } from '../lib/crypto.ts'
import { idProtegido } from './identity.ts'
import { candidatosDuplicado, normalizarNombre } from './matching.ts'

/**
 * Forma canónica: solo dígitos, y un celular colombiano de 10 dígitos que empieza por 3 recibe el
 * prefijo 57. `+57 300 123 4567` y `3001234567` → `573001234567`.
 */
export function normalizarTelefono(telefono: string): string {
  // BSUID de WhatsApp (quien escribe con nombre de usuario, sin número): se conserva entero, con sus letras
  if (/^[A-Z]{2}\.[A-Za-z0-9]{1,128}$/.test(telefono)) return telefono
  const d = telefono.replace(/\D/g, '')
  return d.length === 10 && d.startsWith('3') ? `57${d}` : d
}

/** `hmac(HMAC_SECRET, "tel:" + dígitos)`. El prefijo separa este dominio del de `id_protegido`. */
export async function hashTelefono(env: Pick<Env, 'HMAC_SECRET'>, telefono: string): Promise<string> {
  return hmacHex(exigirSecreto(env.HMAC_SECRET), `tel:${normalizarTelefono(telefono)}`)
}

export type NuevoBeneficiario = {
  tipo_doc: string
  documento: string
  nombre: string
  municipio: string
  comuna?: string
  telefono?: string
  /** `AAAA-MM-DD`. Sólo se guarda su HMAC (`fecha_expedicion_hash`). */
  fecha_expedicion?: string
}

/** HMAC de la fecha de expedición atado al documento (mismo esquema que las cuentas del panel). */
export async function hashFechaExpedicion(env: Pick<Env, 'HMAC_SECRET'>, idProt: string, fecha: string): Promise<string> {
  return hmacHex(exigirSecreto(env.HMAC_SECRET), `fexp:${idProt}:${fecha}`)
}

/**
 * Alta idempotente por documento. Ni el documento ni el nombre en claro se guardan ni se registran: solo
 * `id_protegido`, `nombre_normalizado`, `telefono_hash` (para reconocer a quien escribe) y el teléfono cifrado con
 * `TELEFONO_CLAVE` (para enviarle los avisos de WhatsApp; nunca sale por la API).
 */
export async function registrarBeneficiario(env: Env, d: NuevoBeneficiario) {
  const id = await idProtegido(env, d.tipo_doc, d.documento)
  const telefonoHash = d.telefono === undefined ? null : await hashTelefono(env, d.telefono)
  const telefonoCifrado =
    d.telefono === undefined || !env.TELEFONO_CLAVE ? null : await cifrar(env.TELEFONO_CLAVE, normalizarTelefono(d.telefono))
  const { creado, perfil } = await guardarBeneficiario(env, {
    telefonoCifrado,
    idProtegido: id,
    nombreNormalizado: normalizarNombre(d.nombre),
    municipio: d.municipio,
    comuna: d.comuna ?? null,
    telefonoHash,
    fechaExpedicionHash: d.fecha_expedicion === undefined ? null : await hashFechaExpedicion(env, id, d.fecha_expedicion)
  })
  // bienvenida por WhatsApp sólo a quien se inscribe por primera vez con teléfono
  if (creado && telefonoCifrado) await programarBienvenida(env, id)
  const vecinos = await vecinosParaDuplicado(env, perfil)
  await registrarPosiblesDuplicados(env, id, candidatosDuplicado(perfil, vecinos))
  return { creado, idProtegido: id, posiblesDuplicados: await contarDuplicadosPendientes(env, id) }
}
