import { Hono } from 'hono'
import { ApiError } from '../lib/errors.ts'
import { conTokenInterno } from '../middleware/rate-limit.ts'
import { generarAlertasContrato } from '../services/alerts.ts'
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
