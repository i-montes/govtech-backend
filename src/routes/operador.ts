import { Hono } from 'hono'
import type { MiddlewareHandler } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { exigirSecreto, hmacHex } from '../lib/crypto.ts'
import { ApiError } from '../lib/errors.ts'
import { claveIp } from '../middleware/rate-limit.ts'
import { solicitarCodigo, verificarCodigo } from '../services/acceso-operador.ts'
import type { AppEnv } from '../types.ts'

export const operador = new Hono<AppEnv>()

/** Un cuerpo inválido es un error de formato, no de identidad: no dice qué dato no corresponde. */
const datosInvalidos = (r: { success: boolean }): void => {
  if (!r.success) throw new ApiError(400, 'datos_invalidos', 'Los datos enviados no son válidos.')
}

const fechaValida = (f: string) => {
  const d = new Date(`${f}T00:00:00.000Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === f
}

const codigoSchema = z
  .object({
    tipo_documento: z.enum(['CC', 'PPT', 'PA']),
    numero: z.string(),
    fecha_expedicion: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(fechaValida)
  })
  .refine((d) => (d.tipo_documento === 'CC' ? /^\d{3,20}$/ : /^[A-Za-z0-9]{3,20}$/).test(d.numero))

const verificarSchema = z.object({
  solicitud: z.string().regex(/^[a-z0-9]{16}$/),
  codigo: z.string().regex(/^\d{4}$/),
  dispositivo: z.string().regex(/^[A-Za-z0-9_-]{22,64}$/)
})

/** `RL_REGISTRO` (5 por minuto) por IP, después del validador. */
const limiteSesion: MiddlewareHandler<AppEnv> = async (c, next) => {
  const { success } = await c.env.RL_REGISTRO.limit({ key: claveIp(c) })
  if (!success) {
    throw new ApiError(429, 'limite_sesion', 'Demasiados intentos. Intenta de nuevo en un minuto.', {
      'Retry-After': '60'
    })
  }
  await next()
}

const FALLO = { codigo: 'codigo_invalido', mensaje: 'Datos o código incorrectos.' }

operador.post('/sesion/codigo', zValidator('json', codigoSchema, datosInvalidos), limiteSesion, async (c) => {
  c.header('Cache-Control', 'no-store')
  // Origen = HMAC de la IP agrupada: no se guarda la IP en claro y, a diferencia de un sha256, no
  // se puede revertir enumerando las IPv4.
  const origen = await hmacHex(exigirSecreto(c.env.HMAC_SECRET), claveIp(c))
  const r = await solicitarCodigo(c.env, c.executionCtx, c.req.valid('json'), origen)
  return c.json(r, 202)
})

operador.post('/sesion/verificar', zValidator('json', verificarSchema, datosInvalidos), limiteSesion, async (c) => {
  c.header('Cache-Control', 'no-store')
  const r = await verificarCodigo(c.env, c.req.valid('json'))
  if (r.tipo === 'fallo') return c.json({ error: FALLO, intentos_restantes: r.intentos_restantes }, 401)
  if (r.tipo === 'pendiente') return c.json({ estado: 'pendiente_aprobacion' }, 202)
  const { tipo: _, ...sesion } = r
  return c.json(sesion, 200)
})
