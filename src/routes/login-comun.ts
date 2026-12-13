import { HTTPException } from 'hono/http-exception'
import type { Context, MiddlewareHandler } from 'hono'
import { exigirSecreto, hmacHex } from '../lib/crypto.ts'
import { ApiError, errorHandler } from '../lib/errors.ts'
import { claveIp } from '../middleware/rate-limit.ts'
import type { AppEnv } from '../types.ts'

// Piezas comunes de los logins de `/operador` y `/panel`: mismas respuestas, mismo límite por IP.

export const errorDatosInvalidos = () => new ApiError(400, 'datos_invalidos', 'Los datos enviados no son válidos.')

/** Un cuerpo inválido es un error de formato, no de identidad: no dice qué dato no corresponde. */
export const datosInvalidos = (r: { success: boolean }): void => {
  if (!r.success) throw errorDatosInvalidos()
}

/**
 * Un JSON mal formado lo rechaza el validador de Hono con un HTTPException 400 antes del hook:
 * en estos routers también es `datos_invalidos` (docs/api.md), no el `solicitud_invalida` general.
 */
export const errorDeLogin = (err: Error, c: Context): Response | Promise<Response> =>
  errorHandler(err instanceof HTTPException && err.status === 400 ? errorDatosInvalidos() : err, c)

/** `RL_REGISTRO` (5 por minuto) por IP, después del validador. */
export const limiteSesion: MiddlewareHandler<AppEnv> = async (c, next) => {
  const { success } = await c.env.RL_REGISTRO.limit({ key: claveIp(c) })
  if (!success) {
    throw new ApiError(429, 'limite_sesion', 'Demasiados intentos. Intenta de nuevo en un minuto.', {
      'Retry-After': '60'
    })
  }
  await next()
}

/**
 * Origen = HMAC de la IP agrupada: no se guarda la IP en claro y, a diferencia de un sha256, no se
 * puede revertir enumerando las IPv4.
 */
export const origenDe = (c: Context<AppEnv>): Promise<string> =>
  hmacHex(exigirSecreto(c.env.HMAC_SECRET), claveIp(c))

/** Nunca se guarda en caché una respuesta de login, tampoco sus errores: el header va sobre la final. */
export const sinCache: MiddlewareHandler = async (c, next) => {
  await next()
  c.header('Cache-Control', 'no-store')
}
