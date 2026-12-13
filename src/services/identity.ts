import { exigirSecreto, hmacHex } from '../lib/crypto.ts'

/** Tipo en mayúsculas y documento en mayúsculas sin puntos, espacios ni guiones. */
export function normalizarDocumento(
  tipoDoc: string,
  documento: string
): { tipo: string; documento: string } {
  return {
    tipo: tipoDoc.trim().toUpperCase(),
    documento: documento.toUpperCase().replace(/[.\s-]/g, '')
  }
}

/** HMAC de `${tipoDoc}:${doc}` con mayúsculas y sin puntos, espacios ni guiones. */
export async function idProtegido(
  env: Pick<Env, 'HMAC_SECRET'>,
  tipoDoc: string,
  documento: string
): Promise<string> {
  const secreto = exigirSecreto(env.HMAC_SECRET)
  const n = normalizarDocumento(tipoDoc, documento)
  return hmacHex(secreto, `${n.tipo}:${n.documento}`)
}
