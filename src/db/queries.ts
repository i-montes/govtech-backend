import { and, eq, gt, isNull, sql } from 'drizzle-orm'
import { getDb } from './client.ts'
import { apiConsumidores, apiTokens, apiVerificaciones } from './schema.ts'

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

/** Marca el token como revocado. Devuelve false si no existía o ya estaba revocado. */
export async function marcarTokenRevocado(env: Env, tokenId: string): Promise<boolean> {
  const rows = await getDb(env)
    .update(apiTokens)
    .set({ revocadoEn: sql`CURRENT_TIMESTAMP` })
    .where(and(eq(apiTokens.id, tokenId), isNull(apiTokens.revocadoEn)))
    .returning({ id: apiTokens.id })
  return rows.length > 0
}

/** Nombre y scopes (JSON) de un token, para emitir su reemplazo al rotar. */
export async function obtenerToken(env: Env, tokenId: string) {
  const rows = await getDb(env)
    .select({ nombre: apiTokens.nombre, consumidorId: apiTokens.consumidorId })
    .from(apiTokens)
    .where(eq(apiTokens.id, tokenId))
    .limit(1)
  return rows[0] ?? null
}

export async function idsTokensDeConsumidor(env: Env, consumidorId: string): Promise<string[]> {
  const rows = await getDb(env)
    .select({ id: apiTokens.id })
    .from(apiTokens)
    .where(eq(apiTokens.consumidorId, consumidorId))
  return rows.map((r) => r.id)
}

/** Tokens no revocados del consumidor. Nunca incluye el hash. */
export async function listarTokensActivos(env: Env, consumidorId: string) {
  return getDb(env)
    .select({
      id: apiTokens.id,
      nombre: apiTokens.nombre,
      creado_en: apiTokens.creadoEn,
      ultimo_uso: apiTokens.ultimoUso
    })
    .from(apiTokens)
    .where(and(eq(apiTokens.consumidorId, consumidorId), isNull(apiTokens.revocadoEn)))
    .orderBy(apiTokens.creadoEn, apiTokens.id)
}

// ------------------------------------------------------------ consumidores

export async function obtenerCuenta(env: Env, consumidorId: string) {
  const rows = await getDb(env)
    .select({
      nombre: apiConsumidores.nombre,
      correo: apiConsumidores.correo,
      organizacion: apiConsumidores.organizacion
    })
    .from(apiConsumidores)
    .where(eq(apiConsumidores.id, consumidorId))
    .limit(1)
  return rows[0] ?? null
}

export async function obtenerConsumidorPorCorreo(env: Env, correo: string) {
  const rows = await getDb(env)
    .select({ id: apiConsumidores.id, estado: apiConsumidores.estado })
    .from(apiConsumidores)
    .where(eq(apiConsumidores.correo, correo))
    .limit(1)
  return rows[0] ?? null
}

/**
 * Registro en un solo batch (transacción D1), con las mismas tres sentencias en todos los casos:
 * 1. crea el consumidor `pendiente` si el correo no existe;
 * 2. invalida los códigos sin usar que tuviera;
 * 3. guarda el código nuevo (30 min). Si `codigoInerte`, nace ya usado: el consumidor ya tiene
 *    acceso y no debe poder obtener otro token por esta vía.
 */
export async function prepararRegistro(
  env: Env,
  r: {
    idNuevo: string
    nombre: string
    correo: string
    organizacion?: string
    uso: string
    codigoHash: string
    codigoInerte: boolean
  }
): Promise<void> {
  const db = getDb(env)
  const idConsumidor = sql`(SELECT ${apiConsumidores.id} FROM ${apiConsumidores} WHERE ${apiConsumidores.correo} = ${r.correo})`
  await db.batch([
    db
      .insert(apiConsumidores)
      .values({
        id: r.idNuevo,
        nombre: r.nombre,
        correo: r.correo,
        organizacion: r.organizacion ?? null,
        usoDeclarado: r.uso,
        estado: 'pendiente'
      })
      .onConflictDoNothing({ target: apiConsumidores.correo }),
    db
      .update(apiVerificaciones)
      .set({ usadoEn: sql`CURRENT_TIMESTAMP` })
      .where(and(eq(apiVerificaciones.consumidorId, idConsumidor), isNull(apiVerificaciones.usadoEn))),
    db.insert(apiVerificaciones).values({
      codigoHash: r.codigoHash,
      consumidorId: idConsumidor,
      expiraEn: sql`datetime('now', '+30 minutes')`,
      usadoEn: r.codigoInerte ? sql`CURRENT_TIMESTAMP` : null
    })
  ])
}

/**
 * Marca el código como usado de forma atómica. Solo una de dos peticiones concurrentes
 * obtiene el consumidor; la otra recibe null.
 */
export async function consumirCodigo(env: Env, codigoHash: string): Promise<string | null> {
  const rows = await getDb(env)
    .update(apiVerificaciones)
    .set({ usadoEn: sql`CURRENT_TIMESTAMP` })
    .where(
      and(
        eq(apiVerificaciones.codigoHash, codigoHash),
        isNull(apiVerificaciones.usadoEn),
        gt(apiVerificaciones.expiraEn, sql`datetime('now')`)
      )
    )
    .returning({ consumidorId: apiVerificaciones.consumidorId })
  return rows[0]?.consumidorId ?? null
}

/** pendiente → activo. Devuelve false si el consumidor no estaba pendiente. */
export async function activarConsumidor(env: Env, consumidorId: string): Promise<boolean> {
  const rows = await getDb(env)
    .update(apiConsumidores)
    .set({ estado: 'activo', verificadoEn: sql`CURRENT_TIMESTAMP` })
    .where(and(eq(apiConsumidores.id, consumidorId), eq(apiConsumidores.estado, 'pendiente')))
    .returning({ id: apiConsumidores.id })
  return rows.length > 0
}

/** Crea el consumidor `activo` (alta por administrador) si el correo no existe; devuelve el actual. */
export async function crearConsumidorActivo(
  env: Env,
  c: { idNuevo: string; nombre: string; correo: string; organizacion?: string }
) {
  const db = getDb(env)
  await db
    .insert(apiConsumidores)
    .values({
      id: c.idNuevo,
      nombre: c.nombre,
      correo: c.correo,
      organizacion: c.organizacion ?? null,
      usoDeclarado: 'Alta por administrador',
      estado: 'activo',
      verificadoEn: sql`CURRENT_TIMESTAMP`
    })
    .onConflictDoNothing({ target: apiConsumidores.correo })
  return obtenerConsumidorPorCorreo(env, c.correo)
}
