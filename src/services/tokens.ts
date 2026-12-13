import { exigirSecreto, hmacHex, randomToken, timingSafeEqual } from '../lib/crypto.ts'
import {
  idsTokensDeConsumidor,
  idsTokensVigentesDeConsumidor,
  insertarToken,
  marcarTokenRevocado,
  obtenerTokenConConsumidor
} from '../db/queries.ts'

export type Scope = 'publico' | 'interno' | 'admin'

export const SCOPES: readonly Scope[] = ['publico', 'interno', 'admin']

/** Scopes guardados en D1 como JSON. Descarta los desconocidos; null si no queda ninguno. */
export function filtrarScopes(json: string): Scope[] | null {
  let valor: unknown
  try {
    valor = JSON.parse(json)
  } catch {
    return null
  }
  if (!Array.isArray(valor)) return null
  const scopes = valor.filter((s): s is Scope => SCOPES.includes(s as Scope))
  return scopes.length > 0 ? scopes : null
}

export type TokenValido = {
  tokenId: string
  consumidorId: string
  scopes: Scope[]
  cuotaDiaria: number
}

type TokenCacheado = {
  hash: string
  consumidorId: string
  scopes: Scope[]
  cuotaDiaria: number
  estado: string
  revocado: boolean
  expiraEn: string | null
}

const TOKEN_RE = /^vrd_([a-z0-9]{16})_([A-Za-z0-9_-]{43})$/
const ALFABETO = 'abcdefghijklmnopqrstuvwxyz0123456789'

export function formatoToken(tokenId: string, secreto: string): string {
  return `vrd_${tokenId}_${secreto}`
}

export function parsearToken(raw: string): { tokenId: string; secreto: string } | null {
  const m = TOKEN_RE.exec(raw)
  return m ? { tokenId: m[1]!, secreto: m[2]! } : null
}

/** 16 caracteres [a-z0-9], con rechazo para no sesgar el módulo. */
export function nuevoTokenId(): string {
  let id = ''
  while (id.length < 16) {
    for (const b of crypto.getRandomValues(new Uint8Array(32))) {
      if (b < 252 && id.length < 16) id += ALFABETO[b % 36]
    }
  }
  return id
}

/** D1 guarda CURRENT_TIMESTAMP como "YYYY-MM-DD HH:MM:SS" en UTC. */
export function expirado(expiraEn: string | null): boolean {
  if (!expiraEn) return false
  const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(expiraEn) ? expiraEn : `${expiraEn.replace(' ', 'T')}Z`
  const t = Date.parse(iso)
  return Number.isNaN(t) || t <= Date.now()
}

export async function emitirToken(
  env: Env,
  consumidorId: string,
  scopes: Scope[],
  nombre?: string
): Promise<{ token: string; tokenId: string }> {
  const pepper = exigirSecreto(env.TOKEN_PEPPER)
  const tokenId = nuevoTokenId()
  const secreto = randomToken(32)
  const hash = await hmacHex(pepper, secreto)
  await insertarToken(env, { id: tokenId, consumidorId, hash, scopes, nombre })
  return { token: formatoToken(tokenId, secreto), tokenId }
}

export async function verificarToken(env: Env, raw: string): Promise<TokenValido | null> {
  const pepper = exigirSecreto(env.TOKEN_PEPPER)
  const parsed = parsearToken(raw)
  if (!parsed) return null
  const { tokenId, secreto } = parsed
  const clave = `tok:${tokenId}`

  // Lápida de revocación: gana sobre una recarga concurrente de la caché.
  if ((await env.CACHE.get(`rev:${tokenId}`)) !== null) return null

  let datos = await env.CACHE.get<TokenCacheado>(clave, 'json')
  if (!datos) {
    const fila = await obtenerTokenConConsumidor(env, tokenId)
    if (!fila) return null
    const scopes = filtrarScopes(fila.scopes)
    if (!scopes) return null
    datos = {
      hash: fila.hash,
      consumidorId: fila.consumidorId,
      scopes,
      cuotaDiaria: fila.cuotaDiaria ?? Number(env.CUOTA_DIARIA_DEFAULT),
      estado: fila.estado,
      revocado: fila.revocadoEn !== null,
      expiraEn: fila.expiraEn
    }
    await env.CACHE.put(clave, JSON.stringify(datos), { expirationTtl: 300 })
  }

  const hash = await hmacHex(pepper, secreto)
  if (!timingSafeEqual(hash, datos.hash)) return null
  if (datos.revocado || datos.estado !== 'activo' || expirado(datos.expiraEn)) return null
  return {
    tokenId,
    consumidorId: datos.consumidorId,
    scopes: datos.scopes,
    cuotaDiaria: datos.cuotaDiaria
  }
}

/**
 * Revoca el token. Escribe primero la lápida `rev:<id>` (TTL 600 > TTL 300 de `tok:`) para que
 * una verificación concurrente que rellene la caché con datos viejos no lo resucite.
 * Devuelve false si el token ya estaba revocado (o no existe).
 */
export async function revocarToken(env: Env, tokenId: string): Promise<boolean> {
  await env.CACHE.put(`rev:${tokenId}`, '1', { expirationTtl: 600 })
  const revocado = await marcarTokenRevocado(env, tokenId)
  await env.CACHE.delete(`tok:${tokenId}`)
  return revocado
}

/**
 * Borra de KV la entrada `tok:<id>` de todos los tokens del consumidor (revocados o no), para que
 * la próxima verificación lea de D1 el estado actual del consumidor (p. ej. `suspendido`).
 */
export async function invalidarTokensDeConsumidor(env: Env, consumidorId: string): Promise<void> {
  const ids = await idsTokensDeConsumidor(env, consumidorId)
  await Promise.all(ids.map((id) => env.CACHE.delete(`tok:${id}`)))
}

/** Revoca con `revocarToken` (lápida + D1 + caché) cada token vigente del consumidor. */
export async function revocarTokensDeConsumidor(env: Env, consumidorId: string): Promise<number> {
  const ids = await idsTokensVigentesDeConsumidor(env, consumidorId)
  for (const id of ids) await revocarToken(env, id)
  return ids.length
}
