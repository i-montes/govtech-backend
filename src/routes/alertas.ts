import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import { ApiError } from '../lib/errors.ts'
import { alFallar } from '../lib/validators.ts'
import { conTokenInterno } from '../middleware/rate-limit.ts'
import { generarAlertasContrato } from '../services/alerts.ts'
import { ESTADOS_ENTREGA, referenciaDe } from '../services/portal.ts'
import type { AppEnv } from '../types.ts'

export const alertasRouter = new Hono<AppEnv>()

const ID_CONTRATO = /^[A-Za-z0-9._-]{1,100}$/

/** Evalúa las reglas del contrato e inserta las alertas nuevas (idempotente). `{ nuevas }`. */
alertasRouter.post('/contratos/:id/evaluar', ...conTokenInterno(), async (c) => {
  const id = c.req.param('id')
  if (!ID_CONTRATO.test(id)) throw new ApiError(400, 'solicitud_invalida', 'El identificador no es válido.')
  const nuevas = await generarAlertasContrato(c.env, id)
  if (nuevas === null) throw new ApiError(404, 'no_encontrado', 'Contrato no encontrado.')
  return c.json({ nuevas })
})

// ------------------------------------------------------------ Diseño parte 1: revisión y publicación

const textoPublico = (max: number) => z.string().trim().min(1).max(max)

const revisionSchema = z
  .object({
    estado: z.enum(['abierta', 'en_revision', 'resuelta', 'descartada']).optional(),
    publicar: z.boolean().optional(),
    titulo: textoPublico(160).optional(),
    descripcion_publica: textoPublico(2000).optional(),
    estado_entrega: z.enum(ESTADOS_ENTREGA).optional(),
    proximo_paso: textoPublico(500).optional(),
    detalle_disponible: z.union([z.literal(0), z.literal(1)]).optional(),
    municipio: textoPublico(80).optional(),
    comuna: textoPublico(40).optional(),
    programa_id: z.string().regex(/^[A-Za-z0-9._-]{1,120}$/).optional()
  })
  .refine((b) => Object.keys(b).length > 0)

const COLUMNAS_REVISION = {
  estado: 'estado',
  titulo: 'titulo',
  descripcion_publica: 'descripcion_publica',
  estado_entrega: 'estado_entrega',
  proximo_paso: 'proximo_paso',
  detalle_disponible: 'detalle_disponible',
  municipio: 'municipio',
  comuna: 'comuna',
  programa_id: 'programa_id'
} as const

const idAlerta = (v: string) => {
  if (!/^\d{1,12}$/.test(v)) throw new ApiError(400, 'solicitud_invalida', 'El identificador no es válido.')
  return Number(v)
}

/**
 * Revisa una alerta: estado, texto público y estado de la entrega. `publicar: true` le asigna la referencia
 * pública (`REC-` + id) y desde ahí sale por `/public/alertas/buscar`. Lo que se escribe en los campos públicos lo
 * lee cualquiera: sin nombres ni documentos.
 */
alertasRouter.patch('/:id', ...conTokenInterno(), zValidator('json', revisionSchema, alFallar()), async (c) => {
  const id = idAlerta(c.req.param('id'))
  const b = c.req.valid('json')
  if (!(await c.env.DB.prepare('SELECT 1 FROM alertas WHERE id = ?').bind(id).first())) {
    throw new ApiError(404, 'no_encontrado', 'Alerta no encontrada.')
  }
  const sets: string[] = ['actualizada = ?']
  const args: (string | number | null)[] = [new Date().toISOString()]
  for (const [campo, col] of Object.entries(COLUMNAS_REVISION)) {
    const v = b[campo as keyof typeof COLUMNAS_REVISION]
    if (v !== undefined) (sets.push(`${col} = ?`), args.push(v))
  }
  if (b.publicar === true) (sets.push('referencia_publica = COALESCE(referencia_publica, ?)'), args.push(referenciaDe(id)))
  if (b.publicar === false) sets.push('referencia_publica = NULL')
  const r = await c.env.DB.prepare(
    `UPDATE alertas SET ${sets.join(', ')} WHERE id = ?
     RETURNING id, estado, referencia_publica, titulo, descripcion_publica, estado_entrega, proximo_paso,
       detalle_disponible, municipio, comuna, programa_id, actualizada`
  )
    .bind(...args, id)
    .first()
  return c.json(r)
})

const historialSchema = z.object({
  titulo: textoPublico(160),
  descripcion_publica: textoPublico(2000).optional(),
  fecha_evento: z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
})

/** Agrega un evento al recorrido público de la alerta. */
alertasRouter.post('/:id/historial', ...conTokenInterno(), zValidator('json', historialSchema, alFallar()), async (c) => {
  const id = idAlerta(c.req.param('id'))
  const b = c.req.valid('json')
  if (!(await c.env.DB.prepare('SELECT 1 FROM alertas WHERE id = ?').bind(id).first())) {
    throw new ApiError(404, 'no_encontrado', 'Alerta no encontrada.')
  }
  const r = await c.env.DB.prepare(
    `INSERT INTO alertas_historial (alerta_id, titulo, descripcion_publica, fecha_evento) VALUES (?,?,?,?) RETURNING id`
  )
    .bind(id, b.titulo, b.descripcion_publica ?? null, b.fecha_evento)
    .first<{ id: number }>()
  await c.env.DB.prepare('UPDATE alertas SET actualizada = ? WHERE id = ?').bind(new Date().toISOString(), id).run()
  return c.json({ id: r?.id }, 201)
})
