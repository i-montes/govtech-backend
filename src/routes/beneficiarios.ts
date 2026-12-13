import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { datosSemaforo, obtenerBeneficiario } from '../db/queries.ts'
import { ApiError } from '../lib/errors.ts'
import { ID_PROTEGIDO, alFallar, beneficiarioSchema } from '../lib/validators.ts'
import { conTokenInterno } from '../middleware/rate-limit.ts'
import { resumenError } from '../lib/errors.ts'
import { registrarBeneficiario } from '../services/beneficiarios.ts'
import { enviarBienvenida } from '../services/bienvenida.ts'
import { calcularSemaforo } from '../services/semaforo.ts'
import type { AppEnv } from '../types.ts'

export const beneficiariosRouter = new Hono<AppEnv>()

/** 400 sin repetir el valor recibido. */
export function validarIdProtegido(id: string): string {
  if (!ID_PROTEGIDO.test(id)) {
    throw new ApiError(400, 'solicitud_invalida', 'El identificador protegido no es válido.')
  }
  return id
}

export const beneficiarioNoEncontrado = () =>
  new ApiError(404, 'no_encontrado', 'Beneficiario no encontrado.')

/**
 * Alta idempotente: el mismo documento da el mismo `id_protegido` (201 la primera vez, 200 después).
 * La respuesta no repite documento, nombre ni teléfono.
 */
beneficiariosRouter.post('/', ...conTokenInterno(), zValidator('json', beneficiarioSchema, alFallar()), async (c) => {
  const r = await registrarBeneficiario(c.env, c.req.valid('json'))
  // bienvenida por WhatsApp: no demora la respuesta; respeta la franja de 9 p. m. a 5 a. m. (si no, la manda el cron)
  if (r.creado) {
    c.executionCtx.waitUntil(
      enviarBienvenida(c.env, r.idProtegido).then(() => undefined)
        .catch((err) => console.error('beneficiarios: bienvenida', resumenError(err)))
    )
  }
  return c.json(
    { id_protegido: r.idProtegido, posibles_duplicados: r.posiblesDuplicados },
    r.creado ? 201 : 200
  )
})

/** Municipio, comuna, ayudas y semáforo. Nunca `nombre_normalizado` ni `telefono_hash`. */
beneficiariosRouter.get('/:id/estado', ...conTokenInterno(), async (c) => {
  const id = validarIdProtegido(c.req.param('id'))
  const benef = await obtenerBeneficiario(c.env, id)
  if (!benef) throw beneficiarioNoEncontrado()
  const d = await datosSemaforo(c.env, id)
  return c.json({
    id_protegido: id,
    municipio: benef.municipio,
    comuna: benef.comuna,
    ayudas: d.ayudas,
    semaforo: calcularSemaforo(d.ayudas, d.confirmaciones, d.alertas, d.duplicadosPendientes, Date.now())
  })
})
