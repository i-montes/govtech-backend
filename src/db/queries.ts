import { eq } from 'drizzle-orm'
import { getDb } from './client.ts'
import { apiConsumidores, apiTokens } from './schema.ts'

export async function insertarToken(
  env: Env,
  t: { id: string; consumidorId: string; hash: string; scopes: string[]; nombre?: string }
): Promise<void> {
  await getDb(env)
    .insert(apiTokens)
    .values({
      id: t.id,
      consumidorId: t.consumidorId,
      hash: t.hash,
      scopes: JSON.stringify(t.scopes),
      nombre: t.nombre ?? null
    })
}

/** Token unido a su consumidor, o null si el tokenId no existe. */
export async function obtenerTokenConConsumidor(env: Env, tokenId: string) {
  const rows = await getDb(env)
    .select({
      hash: apiTokens.hash,
      consumidorId: apiTokens.consumidorId,
      scopes: apiTokens.scopes,
      revocadoEn: apiTokens.revocadoEn,
      expiraEn: apiTokens.expiraEn,
      estado: apiConsumidores.estado,
      cuotaDiaria: apiConsumidores.cuotaDiaria
    })
    .from(apiTokens)
    .innerJoin(apiConsumidores, eq(apiTokens.consumidorId, apiConsumidores.id))
    .where(eq(apiTokens.id, tokenId))
    .limit(1)
  return rows[0] ?? null
}

export async function marcarTokenRevocado(env: Env, tokenId: string): Promise<void> {
  await getDb(env)
    .update(apiTokens)
    .set({ revocadoEn: new Date().toISOString() })
    .where(eq(apiTokens.id, tokenId))
}
