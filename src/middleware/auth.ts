import type { MiddlewareHandler } from 'hono'
import { ApiError } from '../lib/errors.ts'
import { parsearToken, verificarToken, type Scope } from '../services/tokens.ts'
import type { AppEnv } from '../types.ts'

/** Un único error para todo token ausente, mal formado, desconocido o revocado. */
export const tokenInvalido = () =>
  new ApiError(401, 'token_invalido', 'Token ausente o inválido.', {
    'WWW-Authenticate': 'Bearer'
  })

/** `Authorization: Bearer <token>` → `<token>`; null si falta o tiene otra forma. */
export function extraerBearer(header: string | undefined): string | null {
  const m = /^Bearer ([^\s]+)$/i.exec(header?.trim() ?? '')
  return m ? m[1]! : null
}

export function requireToken(scope: Scope): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const raw = extraerBearer(c.req.header('authorization'))
    // Formato inválido: se rechaza sin tocar KV ni D1.
    if (!raw || !parsearToken(raw)) throw tokenInvalido()
    const t = await verificarToken(c.env, raw)
    if (!t) throw tokenInvalido()
    if (!t.scopes.includes(scope)) {
      throw new ApiError(403, 'scope_insuficiente', 'El token no tiene permiso para este recurso.')
    }
    c.set('tokenId', t.tokenId)
    c.set('consumidor', { id: t.consumidorId, scopes: t.scopes, cuotaDiaria: t.cuotaDiaria })
    await next()
  }
}
