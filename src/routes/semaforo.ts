import { Hono } from 'hono'
import { datosSemaforo, obtenerBeneficiario } from '../db/queries.ts'
import { conTokenInterno } from '../middleware/rate-limit.ts'
import { calcularSemaforo } from '../services/semaforo.ts'
import type { AppEnv } from '../types.ts'
import { beneficiarioNoEncontrado, validarIdProtegido } from './beneficiarios.ts'

export const semaforoRouter = new Hono<AppEnv>()

/** `{ color, razones }` y nada más: sin montos ni nombres. */
semaforoRouter.get('/:id_protegido', ...conTokenInterno(), async (c) => {
  const id = validarIdProtegido(c.req.param('id_protegido'))
  if (!(await obtenerBeneficiario(c.env, id))) throw beneficiarioNoEncontrado()
  const d = await datosSemaforo(c.env, id)
  const { color, razones } = calcularSemaforo(
    d.ayudas,
    d.confirmaciones,
    d.alertas,
    d.duplicadosPendientes,
    Date.now()
  )
  return c.json({ color, razones })
})
