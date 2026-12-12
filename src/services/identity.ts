import { exigirSecreto, hmacHex } from '../lib/crypto.ts'

/** HMAC de `${tipoDoc}:${doc}` con mayúsculas y sin puntos, espacios ni guiones. */
export async function idProtegido(
  env: Pick<Env, 'HMAC_SECRET'>,
  tipoDoc: string,
  documento: string
): Promise<string> {
  const secreto = exigirSecreto(env.HMAC_SECRET)
  const tipo = tipoDoc.trim().toUpperCase()
  const doc = documento.toUpperCase().replace(/[.\s-]/g, '')
  return hmacHex(secreto, `${tipo}:${doc}`)
}
