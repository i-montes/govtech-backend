import type { ErrorHandler } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { AppEnv } from '../types.ts'

export class ApiError extends Error {
  constructor(
    public status: number,
    public codigo: string,
    public mensaje: string
  ) {
    super(mensaje)
  }
}

export const errorHandler: ErrorHandler<AppEnv> = (err, c) => {
  if (err instanceof ApiError) {
    return c.json(
      { error: { codigo: err.codigo, mensaje: err.mensaje } },
      err.status as ContentfulStatusCode
    )
  }
  console.error(err)
  return c.json({ error: { codigo: 'error_interno', mensaje: 'Error interno del servidor.' } }, 500)
}
