import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import { randomToken } from '../lib/crypto.ts'
import { ApiError } from '../lib/errors.ts'
import { alFallar, ID_PROTEGIDO } from '../lib/validators.ts'
import { conTokenInterno } from '../middleware/rate-limit.ts'
import type { AppEnv } from '../types.ts'

/**
 * Vista 1 (administración, Diseño parte 1): lo que registran los funcionarios. Todas con scope `interno`.
 * Ninguna recibe ni devuelve documento, nombre o teléfono: sólo `id_protegido`.
 */

const texto = (max: number) => z.string().trim().min(1).max(max)
const idProtegido = z.string().regex(ID_PROTEGIDO)
const idPrograma = z.string().regex(/^[A-Za-z0-9._-]{1,120}$/)
const hoy = () => new Date().toISOString().slice(0, 10)
const fecha = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((f) => {
    const d = new Date(`${f}T00:00:00Z`)
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === f
  })

const noExiste = (que: string) => new ApiError(400, 'referencia_invalida', `${que} indicado no existe.`)

async function existe(db: D1Database, tabla: 'beneficiarios' | 'programas' | 'ayudas', id: string): Promise<boolean> {
  const col = tabla === 'beneficiarios' ? 'id_protegido' : 'id'
  return (await db.prepare(`SELECT 1 FROM ${tabla} WHERE ${col} = ?`).bind(id).first()) !== null
}

async function exigir(db: D1Database, refs: { beneficiario?: string; programa?: string; ayuda?: string }) {
  if (refs.beneficiario !== undefined && !(await existe(db, 'beneficiarios', refs.beneficiario))) throw noExiste('El beneficiario')
  if (refs.programa !== undefined && !(await existe(db, 'programas', refs.programa))) throw noExiste('El programa')
  if (refs.ayuda !== undefined && !(await existe(db, 'ayudas', refs.ayuda))) throw noExiste('La ayuda')
}

// ------------------------------------------------------------ negocios

export const negociosRouter = new Hono<AppEnv>()

const negocioSchema = z.object({
  id_protegido: idProtegido,
  municipio: texto(80),
  comuna: texto(40).optional(),
  sector: texto(80).optional(),
  es_informal: z.union([z.literal(0), z.literal(1)]).optional(),
  tipo_puesto: z.enum(['fijo', 'semifijo', 'vivienda_con_actividad', 'movil']).optional(),
  nivel_afectacion: texto(40).optional(),
  estado: z.enum(['activo', 'cerrado', 'reubicado']).optional()
})

/** Registra el negocio (unidad productiva) de un beneficiario. */
negociosRouter.post('/', ...conTokenInterno(), zValidator('json', negocioSchema, alFallar()), async (c) => {
  const b = c.req.valid('json')
  await exigir(c.env.DB, { beneficiario: b.id_protegido })
  const id = `neg_${randomToken(12)}`
  await c.env.DB.prepare(
    `INSERT INTO unidades_productivas (id, id_protegido, municipio, comuna, sector, es_informal, tipo_puesto,
       nivel_afectacion, estado) VALUES (?,?,?,?,?,?,?,?,?)`
  )
    .bind(id, b.id_protegido, b.municipio, b.comuna ?? null, b.sector ?? null, b.es_informal ?? null,
      b.tipo_puesto ?? null, b.nivel_afectacion ?? null, b.estado ?? 'activo')
    .run()
  return c.json({ id }, 201)
})

// ------------------------------------------------------------ elegibilidad

export const elegibilidadRouter = new Hono<AppEnv>()

const ESTADOS_ELEGIBILIDAD = ['elegible', 'no_elegible', 'pendiente'] as const

const elegibilidadSchema = z.object({
  id_protegido: idProtegido,
  programa_id: idPrograma,
  estado: z.enum(ESTADOS_ELEGIBILIDAD),
  motivo: texto(500).optional(),
  fecha_evaluacion: fecha.optional()
})

/** Guarda la evaluación (una por beneficiario y programa: la nueva reemplaza a la anterior). 201 nueva, 200 actualizada. */
elegibilidadRouter.post('/', ...conTokenInterno(), zValidator('json', elegibilidadSchema, alFallar()), async (c) => {
  const b = c.req.valid('json')
  await exigir(c.env.DB, { beneficiario: b.id_protegido, programa: b.programa_id })
  const antes = await c.env.DB.prepare('SELECT id FROM elegibilidad WHERE id_protegido = ? AND programa_id = ?')
    .bind(b.id_protegido, b.programa_id)
    .first<{ id: number }>()
  const r = await c.env.DB.prepare(
    `INSERT INTO elegibilidad (id_protegido, programa_id, estado, motivo, fecha_evaluacion) VALUES (?,?,?,?,?)
     ON CONFLICT (id_protegido, programa_id) DO UPDATE SET estado = excluded.estado, motivo = excluded.motivo,
       fecha_evaluacion = excluded.fecha_evaluacion
     RETURNING id`
  )
    .bind(b.id_protegido, b.programa_id, b.estado, b.motivo ?? null, b.fecha_evaluacion ?? hoy())
    .first<{ id: number }>()
  return c.json({ id: r?.id ?? antes?.id }, antes ? 200 : 201)
})

/** Evaluaciones registradas, filtradas por programa, estado y municipio; paginadas. */
elegibilidadRouter.get(
  '/',
  ...conTokenInterno(),
  zValidator(
    'query',
    z.object({
      programa: idPrograma.optional(),
      estado: z.enum(ESTADOS_ELEGIBILIDAD).optional(),
      municipio: texto(80).optional(),
      pagina: z.coerce.number().int().min(1).max(10_000).default(1),
      por_pagina: z.coerce.number().int().min(1).max(200).default(50)
    }),
    alFallar()
  ),
  async (c) => {
    const q = c.req.valid('query')
    const w = ['1 = 1']
    const args: (string | number)[] = []
    if (q.programa) (w.push('e.programa_id = ?'), args.push(q.programa))
    if (q.estado) (w.push('e.estado = ?'), args.push(q.estado))
    if (q.municipio) (w.push('upper(b.municipio) = upper(?)'), args.push(q.municipio))
    const desde = `FROM elegibilidad e JOIN beneficiarios b ON b.id_protegido = e.id_protegido WHERE ${w.join(' AND ')}`
    const [total, filas] = await Promise.all([
      c.env.DB.prepare(`SELECT COUNT(*) AS n ${desde}`).bind(...args).first<{ n: number }>(),
      c.env.DB.prepare(
        `SELECT e.id, e.id_protegido, e.programa_id, e.estado, e.motivo, e.fecha_evaluacion, b.municipio, b.comuna
         ${desde} ORDER BY e.id LIMIT ? OFFSET ?`
      )
        .bind(...args, q.por_pagina, (q.pagina - 1) * q.por_pagina)
        .all()
    ])
    return c.json({ pagina: q.pagina, por_pagina: q.por_pagina, total: total?.n ?? 0, datos: filas.results })
  }
)

// ------------------------------------------------------------ verificaciones antes de entregar

export const verificacionesRouter = new Hono<AppEnv>()

const verificacionSchema = z.object({
  id_protegido: idProtegido,
  programa_id: idPrograma,
  resultado: z.enum(['compatible', 'incompatible', 'duplicado', 'sin_info']),
  motivo: texto(500).optional(),
  bloqueo_validado: z.union([z.literal(0), z.literal(1)]).default(0)
})

/**
 * Registra el cruce antes de entregar. El resultado lo decide la entidad; la respuesta le da el contexto que
 * ya existe: los otros programas de los que el beneficiario tiene ayudas, en qué coinciden con éste
 * (`programa_pares`) y lo que dice el programa sobre otros apoyos (`condicion_otros_apoyos`).
 */
verificacionesRouter.post('/', ...conTokenInterno(), zValidator('json', verificacionSchema, alFallar()), async (c) => {
  const b = c.req.valid('json')
  await exigir(c.env.DB, { beneficiario: b.id_protegido, programa: b.programa_id })
  const r = await c.env.DB.prepare(
    `INSERT INTO verificaciones_beneficiario (id_protegido, programa_id, resultado, motivo, bloqueo_validado, fecha)
     VALUES (?,?,?,?,?,?) RETURNING id`
  )
    .bind(b.id_protegido, b.programa_id, b.resultado, b.motivo ?? null, b.bloqueo_validado, hoy())
    .first<{ id: number }>()
  const [otros, condicion] = await Promise.all([
    c.env.DB.prepare(
      `SELECT a.programa_id, p.nombre AS programa, COUNT(*) AS ayudas, COALESCE(SUM(a.monto), 0) AS monto,
         pp.n_coincidencias, pp.misma_poblacion, pp.mismo_tipo_apoyo
       FROM ayudas a LEFT JOIN programas p ON p.id = a.programa_id
       LEFT JOIN programa_pares pp ON (pp.programa_a = a.programa_id AND pp.programa_b = ?1)
                                   OR (pp.programa_b = a.programa_id AND pp.programa_a = ?1)
       WHERE a.id_protegido = ?2 AND a.programa_id IS NOT NULL AND a.programa_id <> ?1
       GROUP BY a.programa_id`
    )
      .bind(b.programa_id, b.id_protegido)
      .all(),
    c.env.DB.prepare('SELECT condicion_otros_apoyos FROM programa_atributos WHERE programa_id = ?')
      .bind(b.programa_id)
      .first<{ condicion_otros_apoyos: string | null }>()
  ])
  return c.json(
    { id: r?.id, otros_programas: otros.results, condicion_otros_apoyos: condicion?.condicion_otros_apoyos ?? null },
    201
  )
})

// ------------------------------------------------------------ auditorías

export const auditoriasRouter = new Hono<AppEnv>()

const auditoriaSchema = z.object({
  ayuda_id: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/),
  monto_auditado: z.number().finite().min(0),
  resultado: z.enum(['conforme', 'con_diferencias', 'no_conforme']),
  auditor: texto(120).optional(),
  fecha_auditoria: fecha.optional()
})

/** Registra la auditoría de una ayuda. «Auditado» en el portal = ayudas con una auditoría `conforme`. */
auditoriasRouter.post('/', ...conTokenInterno(), zValidator('json', auditoriaSchema, alFallar()), async (c) => {
  const b = c.req.valid('json')
  await exigir(c.env.DB, { ayuda: b.ayuda_id })
  const r = await c.env.DB.prepare(
    `INSERT INTO auditorias (ayuda_id, monto_auditado, resultado, auditor, fecha_auditoria) VALUES (?,?,?,?,?) RETURNING id`
  )
    .bind(b.ayuda_id, b.monto_auditado, b.resultado, b.auditor ?? null, b.fecha_auditoria ?? hoy())
    .first<{ id: number }>()
  return c.json({ id: r?.id }, 201)
})

// ------------------------------------------------------------ consentimientos

export const consentimientosRouter = new Hono<AppEnv>()

const consentimientoSchema = z.object({
  id_protegido: idProtegido,
  autorizado: z.boolean(),
  finalidad: texto(300),
  version_politica: texto(40)
})

/** Guarda el consentimiento de tratamiento de datos (Ley 1581 de 2012). Cada cambio es una fila nueva. */
consentimientosRouter.post('/', ...conTokenInterno(), zValidator('json', consentimientoSchema, alFallar()), async (c) => {
  const b = c.req.valid('json')
  await exigir(c.env.DB, { beneficiario: b.id_protegido })
  const r = await c.env.DB.prepare(
    `INSERT INTO consentimientos (id_protegido, autorizado, finalidad, version_politica, fecha) VALUES (?,?,?,?,?) RETURNING id`
  )
    .bind(b.id_protegido, b.autorizado ? 1 : 0, b.finalidad, b.version_politica, new Date().toISOString())
    .first<{ id: number }>()
  return c.json({ id: r?.id }, 201)
})
