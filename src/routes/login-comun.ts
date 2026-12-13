import { cors } from 'hono/cors'
import { z } from 'zod'
import { HTTPException } from 'hono/http-exception'
import type { Context, MiddlewareHandler } from 'hono'
import { exigirSecreto, hmacHex } from '../lib/crypto.ts'
import { ApiError, errorHandler } from '../lib/errors.ts'
import { claveIp, limiteEstricto } from '../middleware/rate-limit.ts'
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

/**
 * 5 por minuto por IP, exacto (Durable Object `LimiteEstricto`), después del validador. Si el DO falla cae a
 * `RL_REGISTRO`, que es aproximado.
 */
export const limiteSesion: MiddlewareHandler<AppEnv> = limiteEstricto({
  capa: 'sesion',
  limite: 5,
  codigo: 'limite_sesion',
  mensaje: 'Demasiados intentos. Intenta de nuevo en un minuto.',
  respaldo: (env) => env.RL_REGISTRO
})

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

const fechaValida = (f: string) => {
  const d = new Date(`${f}T00:00:00.000Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === f
}

/** Campos del documento y la fecha de expedición, iguales en el login del operador y el alta del panel. */
export const camposDocumento = {
  tipo_documento: z.enum(['CC', 'PPT', 'PA']),
  numero: z.string(),
  fecha_expedicion: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(fechaValida)
}

/** Refinamiento del número según el tipo: `CC` solo dígitos; `PPT` y `PA`, 3 a 20 alfanuméricos. */
export const numeroDocumentoValido = (d: { tipo_documento: string; numero: string }): boolean =>
  (d.tipo_documento === 'CC' ? /^\d{3,20}$/ : /^[A-Za-z0-9]{3,20}$/).test(d.numero)

/** Lista de orígenes permitidos desde el binding `CORS_ORIGENES` (separados por comas). */
export function origenesPermitidos(valor: string | undefined): string[] {
  return (valor ?? '').split(',').map((o) => o.trim().replace(/\/+$/, '')).filter(Boolean)
}

/**
 * CORS de `/panel` y `/operador`: solo los orígenes de `CORS_ORIGENES` (tokens Bearer, sin cookies).
 * Se registra antes que todo lo demás: responde el preflight `OPTIONS` y pone
 * `Access-Control-Allow-Origin` también en las respuestas de error.
 */
export const corsSesion = cors({
  origin: (origen, c) => (origenesPermitidos(c.env.CORS_ORIGENES).includes(origen) ? origen : null),
  allowMethods: ['GET', 'POST', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization'],
  exposeHeaders: ['Retry-After'],
  maxAge: 600
})
