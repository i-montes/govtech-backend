import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { solicitarCodigoPanel, verificarCodigoPanel } from '../services/acceso-panel.ts'
import type { AppEnv } from '../types.ts'
import { datosInvalidos, errorDeLogin, limiteSesion, origenDe } from './login-comun.ts'

export const panel = new Hono<AppEnv>()

panel.onError(errorDeLogin)

const codigoSchema = z.object({ correo: z.string().trim().max(254).email() })

const verificarSchema = z.object({
  solicitud: z.string().regex(/^[a-z0-9]{16}$/),
  codigo: z.string().regex(/^\d{6}$/)
})

const FALLO = { codigo: 'codigo_invalido', mensaje: 'Correo o código incorrectos.' }

panel.post('/sesion/codigo', zValidator('json', codigoSchema, datosInvalidos), limiteSesion, async (c) => {
  const origen = await origenDe(c)
  const r = await solicitarCodigoPanel(c.env, c.executionCtx, { correo: c.req.valid('json').correo, origen })
  return c.json(r, 202)
})

panel.post('/sesion/verificar', zValidator('json', verificarSchema, datosInvalidos), limiteSesion, async (c) => {
  const origen = await origenDe(c)
  const r = await verificarCodigoPanel(c.env, c.executionCtx, { ...c.req.valid('json'), origen })
  if (!r.ok) return c.json({ error: FALLO, intentos_restantes: r.intentosRestantes }, 401)
  return c.json({ token: r.token, expira_en: r.expiraEn, usuario: r.usuario }, 200)
})
