import { z } from 'zod'
import { normalizarTelefono } from '../services/beneficiarios.ts'
import { SCOPES } from '../services/tokens.ts'
import { ApiError } from './errors.ts'

export const normalizarCorreo = (correo: string): string => correo.trim().toLowerCase()

export const correo = z.string().max(320).transform(normalizarCorreo).pipe(z.email().max(254))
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

// ------------------------------------------------------------ rutas internas (Fase B)

/** `id_protegido`: HMAC-SHA256 en hex minúscula. */
export const ID_PROTEGIDO = /^[0-9a-f]{64}$/

export const TIPOS_DOC = ['CC', 'CE', 'TI', 'PEP', 'PPT', 'NIT', 'PA'] as const

/** Teléfono: dígitos con `+ ( ) - .` o espacios; entre 7 y 15 dígitos ya canonicalizado. */
export const telefono = z
  .string()
  .regex(/^[0-9+().\- ]{7,30}$/)
  .refine((t) => {
    const n = normalizarTelefono(t).length
    return n >= 7 && n <= 15
  })

/** `YYYY-MM-DD` que además sea una fecha real (no `2026-02-30`). */
const fecha = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((f) => {
    const d = new Date(`${f}T00:00:00Z`)
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === f
  })

/** Fecha de expedición de un documento: real, desde 1900 y no futura. */
export const fechaExpedicion = fecha.refine((f) => f >= '1900-01-01' && f <= new Date().toISOString().slice(0, 10))

export const beneficiarioSchema = z.object({
  tipo_doc: z.enum(TIPOS_DOC),
  documento: z.string().regex(/^[0-9A-Za-z.\- ]{3,20}$/),
  nombre: z.string().trim().min(2).max(120),
  municipio: z.string().trim().min(2).max(80),
  comuna: texto(40).optional(),
  telefono: telefono.optional(),
  // con el documento, es lo que se pide para consultar las ayudas por WhatsApp
  fecha_expedicion: fechaExpedicion.optional()
})

export const FUENTES_AYUDA = ['resolucion', 'csv', 'api', 'secop', 'agregado', 'whatsapp'] as const

export const entregaSchema = z
  .object({
    id_protegido: z.string().regex(ID_PROTEGIDO).optional(),
    entidad_id: texto(100),
    programa_id: texto(100).optional(),
    monto: z.number().finite().min(0),
    tipo: texto(60),
    fecha,
    fuente: z.enum(FUENTES_AYUDA),
    municipio: texto(80).optional(),
    departamento: texto(80).optional(),
    divipola: z.string().regex(/^\d{5}$/, 'divipola: código DANE de 5 dígitos').optional(),
    comuna: texto(40).optional(),
    es_agregada: z.union([z.literal(0), z.literal(1)]).default(0),
    n_beneficiarios: z.number().int().min(1).max(1_000_000).optional(),
    // 1: dato de demostración (p. ej. la prueba del jurado): sólo sale en el portal con demo=1, nunca con los reales
    sintetico: z.union([z.literal(0), z.literal(1)]).default(0)
  })
  .superRefine((e, ctx) => {
    // Agregada: cuenta personas sin identificarlas. Individual: siempre de un beneficiario.
    const ok =
      e.es_agregada === 1
        ? e.n_beneficiarios !== undefined && e.id_protegido === undefined
        : e.id_protegido !== undefined && e.n_beneficiarios === undefined
    if (!ok) ctx.addIssue({ code: 'custom', message: 'es_agregada', path: ['es_agregada'] })
  })

export const CANALES_REPORTE = ['web', 'sms', 'whatsapp'] as const

/**
 * Reporte ciudadano. `texto` se guarda tal cual (sin recortar); el mínimo de 5 cuenta sin los
 * espacios de los bordes. El teléfono solo se usa para calcular `telefono_hash`.
 */
export const reporteSchema = z.object({
  canal: z.enum(CANALES_REPORTE),
  municipio: texto(80).optional(),
  comuna: texto(40).optional(),
  programa_id: texto(100).optional(),
  ayuda_id: texto(100).optional(),
  texto: z
    .string()
    .max(2000)
    .refine((t) => t.trim().length >= 5),
  telefono: telefono.optional()
})
