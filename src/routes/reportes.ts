import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { insertarReporte, referenciasReporteValidas } from '../db/queries.ts'
import { ApiError } from '../lib/errors.ts'
import { alFallar, reporteSchema } from '../lib/validators.ts'
import { conTokenInterno } from '../middleware/rate-limit.ts'
import { hashTelefono } from '../services/beneficiarios.ts'
import type { AppEnv } from '../types.ts'

export const reportesRouter = new Hono<AppEnv>()

/**
 * Crea un reporte ciudadano `nuevo`. El teléfono solo se guarda como `telefono_hash`; el texto se
 * guarda tal cual y no se registra ni se devuelve. Las referencias se validan sin repetirlas.
 */
reportesRouter.post('/', ...conTokenInterno(), zValidator('json', reporteSchema, alFallar()), async (c) => {
  const r = c.req.valid('json')
  if (!(await referenciasReporteValidas(c.env, { programaId: r.programa_id, ayudaId: r.ayuda_id }))) {
    throw new ApiError(400, 'referencia_invalida', 'El programa o la ayuda indicada no existe.')
  }
  const id = await insertarReporte(c.env, {
    canal: r.canal,
    municipio: r.municipio ?? null,
    comuna: r.comuna ?? null,
    programaId: r.programa_id ?? null,
    ayudaId: r.ayuda_id ?? null,
    texto: r.texto,
    telefonoHash: r.telefono === undefined ? null : await hashTelefono(c.env, r.telefono)
  })
  return c.json({ id }, 201)
})
