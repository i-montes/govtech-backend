import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { getDb } from '../db/client.ts'
import { fuentes } from '../db/schema.ts'
import { ApiError } from '../lib/errors.ts'
import { alFallar } from '../lib/validators.ts'
import { conTokenInterno } from '../middleware/rate-limit.ts'
import {
  MAX_CUERPO,
  TIPOS_IMPORT,
  extDeContenido,
  importarCuerpo,
  leerCuerpo
} from '../services/importar.ts'
import type { AppEnv } from '../types.ts'

export const importRouter = new Hono<AppEnv>()

const importQuery = z.object({
  tipo: z.enum(TIPOS_IMPORT),
  fuente_id: z.string().trim().min(1).max(200)
})

/**
 * Importa entidades, programas, ayudas o contratos desde CSV o JSON. Rechaza columnas ajenas a la tabla,
 * JSON anidado y más de 500 filas antes de guardar nada; luego guarda el crudo en R2, marca la fuente como
 * descargada y hace upsert por PK. Las filas inválidas no abortan.
 */
importRouter.post('/', ...conTokenInterno(), zValidator('query', importQuery, alFallar()), async (c) => {
  const { tipo, fuente_id: fuenteId } = c.req.valid('query')
  const contentType = c.req.header('content-type')
  extDeContenido(contentType)

  const db = getDb(c.env)
  const fuente = await db.select({ id: fuentes.id }).from(fuentes).where(eq(fuentes.id, fuenteId)).get()
  if (!fuente) throw new ApiError(400, 'fuente_desconocida', 'La fuente indicada no existe.')

  const cuerpo = await leerCuerpo(c.req.raw, MAX_CUERPO)
  return c.json(await importarCuerpo(c.env, { tipo, fuenteId, contentType, cuerpo }), 200)
})
