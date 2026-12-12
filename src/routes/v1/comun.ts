import { OpenAPIHono, z, type RouteConfig } from '@hono/zod-openapi'
import { alFallar } from '../../lib/validators.ts'
import { conToken } from '../../middleware/rate-limit.ts'
import type { AppEnv } from '../../types.ts'

/** Routers OpenAPI con el mismo error de validación que el resto de la API (`solicitud_invalida`). */
export const nuevoRouter = () => new OpenAPIHono<AppEnv>({ defaultHook: alFallar() })

export const ErrorSchema = z
  .object({ error: z.object({ codigo: z.string(), mensaje: z.string() }) })
  .openapi('Error')

const errorJson = (description: string) => ({
  description,
  content: { 'application/json': { schema: ErrorSchema } }
})

export const json = <T extends z.ZodType>(schema: T, description = 'OK') => ({
  description,
  content: { 'application/json': { schema } }
})

/** Respuestas de error comunes de toda ruta con token. */
export const erroresToken = {
  400: errorJson('Parámetros inválidos (`solicitud_invalida`).'),
  401: errorJson('Token ausente o inválido (`token_invalido`).'),
  403: errorJson('El token no tiene el scope `publico` (`scope_insuficiente`).'),
  429: errorJson(
    'Límite por IP, por token o cuota diaria (`limite_ip`, `limite_token`, `cuota_agotada`).'
  )
} as const

export const noEncontrado = { 404: errorJson('No existe (`no_encontrado`).') } as const

const entero = (min: number, max: number | undefined, porDefecto: number) =>
  z
    .string()
    .regex(/^\d{1,9}$/)
    .default(String(porDefecto))
    .transform(Number)
    .pipe(max === undefined ? z.number().int().min(min) : z.number().int().min(min).max(max))

/** `pagina` ≥ 1 (1 por defecto) y `por_pagina` de 1 a 200 (50 por defecto). */
export const PaginacionQuery = z.object({
  pagina: entero(1, undefined, 1).openapi({
    param: { description: 'Página, desde 1.' },
    type: 'integer'
  }),
  por_pagina: entero(1, 200, 50).openapi({
    param: { description: 'Filas por página, de 1 a 200.' },
    type: 'integer'
  })
})

export const pag = (q: { pagina: number; por_pagina: number }) => ({
  pagina: q.pagina,
  porPagina: q.por_pagina
})

export const Paginado = <T extends z.ZodType>(item: T, nombre: string) =>
  z
    .object({
      datos: z.array(item),
      pagina: z.number().int(),
      por_pagina: z.number().int(),
      total: z.number().int()
    })
    .openapi(nombre)

export const paginado = <T>(
  r: { datos: T[]; total: number },
  q: { pagina: number; por_pagina: number }
) => ({ datos: r.datos, pagina: q.pagina, por_pagina: q.por_pagina, total: r.total })

/**
 * Toda ruta de datos pasa por `conToken('publico')` (auth → límite por token → cuota) y declara
 * la seguridad bearer en el OpenAPI. Así ninguna ruta puede saltarse la cuota.
 */
export const rutaDatos = <R extends Omit<RouteConfig, 'middleware' | 'security' | 'method'>>(
  r: R
) => ({
  ...r,
  method: 'get' as const,
  security: [{ bearer: [] }],
  middleware: [...conToken('publico')]
})

export const texto = z.string().nullable()
export const numero = z.number().nullable()
export const entera = z.number().int().nullable()
