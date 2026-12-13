import type { MiddlewareHandler } from 'hono'
import { verificarSesionPanel } from '../services/acceso-panel.ts'
import { parsearSesion } from '../services/sesion-token.ts'
import type { AppEnv } from '../types.ts'
import { extraerBearer } from './auth.ts'
import { sesionInvalida } from './sesion.ts'

export const requireSesionPanel: MiddlewareHandler<AppEnv> = async (c, next) => {
  const raw = extraerBearer(c.req.header('authorization'))
  // Formato inválido (incluidos `vso_` y `vrd_`): se rechaza sin tocar KV ni D1.
  if (!raw || !parsearSesion(raw, 'vsp')) throw sesionInvalida()
  const s = await verificarSesionPanel(c.env, raw)
  if (!s) throw sesionInvalida()
  c.set('sesionPanel', s)
  await next()
}
