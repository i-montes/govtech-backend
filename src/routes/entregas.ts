import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { insertarAyuda, referenciasEntregaValidas } from '../db/queries.ts'
import { randomToken } from '../lib/crypto.ts'
import { ApiError, resumenError } from '../lib/errors.ts'
import { alFallar, entregaSchema } from '../lib/validators.ts'
import { conTokenInterno } from '../middleware/rate-limit.ts'
import { enviarAviso, registrarAviso } from '../services/avisos.ts'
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
    departamento: e.departamento ?? null,
    divipola: e.divipola ?? null,
    comuna: e.comuna ?? null,
    esAgregada: e.es_agregada,
    nBeneficiarios: e.n_beneficiarios ?? null,
    sintetico: e.sintetico
  })
  // aviso por WhatsApp: no demora la respuesta; respeta la franja de 9 p. m. a 5 a. m.
  if (e.es_agregada === 0) {
    c.executionCtx.waitUntil(
      registrarAviso(c.env, id)
        .then((estado) => (estado === 'pendiente' ? enviarAviso(c.env, id) : null))
        .then(() => undefined)
        .catch((err) => console.error('entregas: aviso', resumenError(err)))
    )
  }
  return c.json({ id }, 201)
})
