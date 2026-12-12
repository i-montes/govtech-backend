import { z } from 'zod'
import { SCOPES } from '../services/tokens.ts'
import { ApiError } from './errors.ts'

export const normalizarCorreo = (correo: string): string => correo.trim().toLowerCase()

const correo = z.string().max(320).transform(normalizarCorreo).pipe(z.email().max(254))
const texto = (max: number) => z.string().trim().min(1).max(max)

export const registroSchema = z.object({
  nombre: texto(200),
  correo,
  organizacion: texto(200).optional(),
  uso: texto(2000),
  // Los tokens de Turnstile miden como máximo 2048 caracteres.
  turnstile: z.string().min(1).max(2048)
})

export const adminTokenSchema = z.object({
  nombre: texto(200),
  correo,
  organizacion: texto(200).optional(),
  scopes: z.array(z.enum(SCOPES as [string, ...string[]])).min(1).max(SCOPES.length)
})

/** El código de verificación es `randomToken(24)`: 32 caracteres base64url. */
export const codigoValido = (codigo: string | undefined): codigo is string =>
  typeof codigo === 'string' && /^[A-Za-z0-9_-]{32}$/.test(codigo)

type ResultadoValidacion = {
  success: boolean
  error?: { issues: readonly { path: readonly PropertyKey[] }[] }
}

/**
 * Hook para `zValidator`: convierte el fallo en `ApiError` 400. `porCampo` asigna un código
 * propio a un campo (p. ej. `turnstile` → `turnstile_invalido`); el resto es `solicitud_invalida`.
 */
export function alFallar(porCampo: Record<string, [codigo: string, mensaje: string]> = {}) {
  return (r: ResultadoValidacion): void => {
    if (r.success) return
    for (const issue of r.error?.issues ?? []) {
      const especial = porCampo[String(issue.path[0])]
      if (especial) throw new ApiError(400, especial[0], especial[1])
    }
    throw new ApiError(400, 'solicitud_invalida', 'La solicitud no es válida.')
  }
}
