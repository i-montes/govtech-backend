import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { insertarAyuda, referenciasEntregaValidas } from '../db/queries.ts'
import { randomToken } from '../lib/crypto.ts'
import { ApiError } from '../lib/errors.ts'
import { alFallar, entregaSchema } from '../lib/validators.ts'
import { conTokenInterno } from '../middleware/rate-limit.ts'
import type { AppEnv } from '../types.ts'

export const entregasRouter = new Hono<AppEnv>()

/** Registra una ayuda `reportada`. Las referencias se validan antes de insertar, sin repetirlas. */
entregasRouter.post('/', ...conTokenInterno(), zValidator('json', entregaSchema, alFallar()), async (c) => {
  const e = c.req.valid('json')
  const ok = await referenciasEntregaValidas(c.env, {
    entidadId: e.entidad_id,
    programaId: e.programa_id,
    idProtegido: e.id_protegido
  })
  if (!ok) {
    throw new ApiError(400, 'referencia_invalida', 'La entidad, el programa o el beneficiario indicado no existe.')
  }
  const id = `ayu_${randomToken(12)}`
  await insertarAyuda(c.env, {
    id,
    idProtegido: e.id_protegido ?? null,
    entidadId: e.entidad_id,
    programaId: e.programa_id ?? null,
    monto: e.monto,
    tipo: e.tipo,
    fecha: e.fecha,
    fuente: e.fuente,
    estado: 'reportada',
    municipio: e.municipio ?? null,
    comuna: e.comuna ?? null,
    esAgregada: e.es_agregada,
    nBeneficiarios: e.n_beneficiarios ?? null
  })
  return c.json({ id }, 201)
})
