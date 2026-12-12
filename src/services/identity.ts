import { hmacHex } from '../lib/crypto.ts'

/** HMAC de `${tipoDoc}:${doc}` con mayúsculas y sin puntos, espacios ni guiones. */
export async function idProtegido(
  env: Pick<Env, 'HMAC_SECRET'>,
  tipoDoc: string,
  documento: string
): Promise<string> {
  const tipo = tipoDoc.trim().toUpperCase()
  const doc = documento.toUpperCase().replace(/[.\s-]/g, '')
  return hmacHex(env.HMAC_SECRET, `${tipo}:${doc}`)
}
