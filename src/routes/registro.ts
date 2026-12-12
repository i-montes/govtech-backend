import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { ApiError } from '../lib/errors.ts'
import { alFallar, registroSchema } from '../lib/validators.ts'
import { AVISO_TOKEN, MENSAJE_REGISTRO, registrar, verificarCodigo } from '../services/registro.ts'
import { validarTurnstile } from '../services/turnstile.ts'
import type { AppEnv } from '../types.ts'

export const registro = new Hono<AppEnv>()

registro.post(
  '/',
  async (c, next) => {
    // Solo cf-connecting-ip: X-Forwarded-For lo controla el cliente.
    const ip = c.req.header('cf-connecting-ip') ?? 'desconocida'
    const { success } = await c.env.RL_REGISTRO.limit({ key: ip })
    if (!success) {
      throw new ApiError(
        429,
        'limite_registro',
        'Demasiadas solicitudes de registro. Intenta de nuevo en un minuto.',
        { 'Retry-After': '60' }
      )
    }
    await next()
  },
  zValidator(
    'json',
    registroSchema,
    alFallar({ turnstile: ['turnstile_invalido', 'La verificación anti-bots no es válida.'] })
  ),
  async (c) => {
    const d = c.req.valid('json')
    await validarTurnstile(c.env, d.turnstile, c.req.header('cf-connecting-ip'))
    await registrar(c.env, {
      nombre: d.nombre,
      correo: d.correo,
      organizacion: d.organizacion,
      uso: d.uso
    })
    return c.json({ mensaje: MENSAJE_REGISTRO }, 202)
  }
)

registro.get('/verificar', async (c) => {
  const { token } = await verificarCodigo(c.env, c.req.query('codigo'))
  c.header('Cache-Control', 'no-store')
  return c.json({ token, aviso: AVISO_TOKEN }, 200)
})
