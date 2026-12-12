import type { ErrorHandler } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { routePath } from 'hono/route'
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

const CODIGO_SQLITE = /\bSQLITE_[A-Z_]+\b/
const CODIGO_D1 = /\bD1_[A-Z_]+\b/
const CODIGO_PROPIO = /^[A-Z][A-Z0-9_]{1,40}$/

/**
 * Resumen de un error para el log: solo su nombre y, si se reconoce, un código SQLite/D1.
 * Nunca el mensaje, la causa, la consulta ni los parámetros: un error de D1/Drizzle trae los
 * valores enlazados (p. ej. `nombre_normalizado` o `telefono_hash`). Del texto solo se extrae el
 * token que coincide con el patrón del código.
 */
export function resumenError(err: unknown): { name: string; code: string | undefined } {
  const name = err instanceof Error ? err.name : typeof err
  const cadena: unknown[] = []
  for (let e: unknown = err, i = 0; e instanceof Error && i < 5; e = e.cause, i++) cadena.push(e)
  let code: string | undefined
  for (const e of cadena) {
    const propio = (e as { code?: unknown }).code
    if (typeof propio === 'string' && CODIGO_PROPIO.test(propio)) {
      code = propio
      break
    }
  }
  const textos = cadena.map((e) => (e as Error).message)
  code ??=
    textos.map((t) => CODIGO_SQLITE.exec(t)?.[0]).find(Boolean) ??
    textos.map((t) => CODIGO_D1.exec(t)?.[0]).find(Boolean)
  return { name, code }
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
  // Patrón de la ruta (`/semaforo/:id_protegido`), no la URL: la URL puede llevar un id_protegido.
  console.error('error_interno', { ...resumenError(err), ruta: routePath(c), metodo: c.req.method })
  return c.json({ error: { codigo: 'error_interno', mensaje: 'Error interno del servidor.' } }, 500)
}
