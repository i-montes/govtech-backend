import type { ErrorHandler } from 'hono'
import { HTTPException } from 'hono/http-exception'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { AppEnv } from '../types.ts'

export class ApiError extends Error {
  constructor(
    public status: number,
    public codigo: string,
    public mensaje: string,
    public headers?: Record<string, string>
  ) {
    super(mensaje)
  }
}

export const errorHandler: ErrorHandler<AppEnv> = (err, c) => {
  if (err instanceof ApiError) {
    for (const [k, v] of Object.entries(err.headers ?? {})) c.header(k, v)
    return c.json(
      { error: { codigo: err.codigo, mensaje: err.mensaje } },
      err.status as ContentfulStatusCode
    )
  }
  // p. ej. JSON mal formado en el cuerpo: lo lanza el validador de Hono.
  if (err instanceof HTTPException && err.status === 400) {
    return c.json(
      { error: { codigo: 'solicitud_invalida', mensaje: 'La solicitud no es válida.' } },
      400
    )
  }
  console.error(err)
  return c.json({ error: { codigo: 'error_interno', mensaje: 'Error interno del servidor.' } }, 500)
}
