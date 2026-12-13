import type { MiddlewareHandler } from 'hono'
import { ApiError } from '../lib/errors.ts'
import { verificarSesion } from '../services/acceso-operador.ts'
import { parsearSesion } from '../services/sesion-token.ts'
import type { AppEnv } from '../types.ts'
import { extraerBearer } from './auth.ts'

/** Un único error para toda sesión ausente, mal formada (incluido `vrd_`), desconocida, vencida o revocada. */
export const sesionInvalida = () =>
  new ApiError(401, 'sesion_invalida', 'Sesión ausente o vencida.', { 'WWW-Authenticate': 'Bearer' })

export const requireSesionOperador: MiddlewareHandler<AppEnv> = async (c, next) => {
  const raw = extraerBearer(c.req.header('authorization'))
  // Formato inválido: se rechaza sin tocar KV ni D1.
  if (!raw || !parsearSesion(raw)) throw sesionInvalida()
  const s = await verificarSesion(c.env, raw)
  if (!s) throw sesionInvalida()
  c.set('operador', s)
  await next()
}
