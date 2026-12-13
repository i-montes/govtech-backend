import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { alFallar } from '../lib/validators.ts'
import { conTokenInterno } from '../middleware/rate-limit.ts'
import type { AppEnv } from '../types.ts'
import { correrSeguimiento, TAREAS, type Tarea } from '../workers/seguimiento.ts'

export const seguimientoRouter = new Hono<AppEnv>()

const query = z.object({ tarea: z.enum([...(Object.keys(TAREAS) as [Tarea, ...Tarea[]]), 'todo']).default('todo') })

/**
 * Corre a mano los workers de seguimiento (lo mismo que el cron diario de las 5:00 a. m.): contratos nuevos de
 * SECOP y su programa, documentos nuevos y facturas. Responde con los conteos; los detalles quedan en
 * `sync_bitacora`. Scope `interno`.
 */
seguimientoRouter.post('/sincronizar', ...conTokenInterno(), zValidator('query', query, alFallar()), async (c) => {
  const { tarea } = c.req.valid('query')
  const tareas = tarea === 'todo' ? (Object.keys(TAREAS) as Tarea[]) : [tarea]
  const r = await correrSeguimiento(c.env, tareas, { limite: LIMITE_DIARIO })
  return c.json({ resultados: r.map(({ tarea, nuevos, actualizados, errores }) => ({ tarea, nuevos, actualizados, errores })) })
})

/** Última corrida de cada tarea (bitácora, sin datos de personas). */
seguimientoRouter.get('/estado', ...conTokenInterno(), async (c) => {
  const q = await c.env.DB.prepare(
    `SELECT tarea, inicio, fin, nuevos, actualizados, errores FROM sync_bitacora
     WHERE id IN (SELECT max(id) FROM sync_bitacora GROUP BY tarea) ORDER BY tarea`
  ).all()
  const marcas = await c.env.DB.prepare('SELECT clave, valor, actualizado_en FROM sync_estado ORDER BY clave').all()
  return c.json({ ultimas: q.results, marcas: marcas.results })
})

/** Una corrida diaria revisa todos los contratos (no por turnos). */
export const LIMITE_DIARIO = 5000
