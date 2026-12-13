import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import { ApiError } from '../lib/errors.ts'
import { alFallar } from '../lib/validators.ts'
import { conTokenInterno } from '../middleware/rate-limit.ts'
import { enviarAviso, registrarAviso } from '../services/avisos.ts'
import type { AppEnv } from '../types.ts'

/** Avisos de WhatsApp y su seguimiento (scope `interno`). Nada aquí trae teléfonos ni textos. */
export const notificacionesRouter = new Hono<AppEnv>()
export const confirmacionesRouter = new Hono<AppEnv>()

const pag = {
  pagina: z.coerce.number().int().min(1).max(10_000).default(1),
  por_pagina: z.coerce.number().int().min(1).max(200).default(50)
}

/** Envía ya el aviso de una ayuda (o el recordatorio que le toque). Respeta la franja de 9 p. m. a 5 a. m. */
notificacionesRouter.post('/ayudas/:id', ...conTokenInterno(), async (c) => {
  const id = c.req.param('id')
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(id)) throw new ApiError(400, 'solicitud_invalida', 'El identificador no es válido.')
  const inicial = await registrarAviso(c.env, id)
  const s = await c.env.DB.prepare('SELECT estado FROM seguimiento_confirmacion WHERE ayuda_id = ?').bind(id).first<{ estado: string }>()
  if (!s) throw new ApiError(404, 'no_encontrado', 'La ayuda no existe o no es individual de un beneficiario real.')
  if (s.estado !== 'pendiente') return c.json({ ayuda_id: id, seguimiento: s.estado, envio: 'omitido' })
  const envio = await enviarAviso(c.env, id, Date.now(), { forzar: true })
  return c.json({ ayuda_id: id, seguimiento: inicial ?? s.estado, envio })
})

/** Mensajes enviados, filtrados por ayuda, tipo o estado. */
notificacionesRouter.get(
  '/',
  ...conTokenInterno(),
  zValidator(
    'query',
    z.object({
      ayuda_id: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/).optional(),
      tipo: z.enum(['pago_registrado', 'recordatorio', 'acuse', 'respuesta_consulta']).optional(),
      estado: z.enum(['en_cola', 'enviado', 'entregado', 'leido', 'fallido', 'simulado']).optional(),
      ...pag
    }),
    alFallar()
  ),
  async (c) => {
    const q = c.req.valid('query')
    const w = ['1 = 1']
    const args: (string | number)[] = []
    if (q.ayuda_id) (w.push('ayuda_id = ?'), args.push(q.ayuda_id))
    if (q.tipo) (w.push('tipo = ?'), args.push(q.tipo))
    if (q.estado) (w.push('estado = ?'), args.push(q.estado))
    const donde = `FROM notificaciones WHERE ${w.join(' AND ')}`
    const [total, filas] = await Promise.all([
      c.env.DB.prepare(`SELECT COUNT(*) AS n ${donde}`).bind(...args).first<{ n: number }>(),
      c.env.DB.prepare(
        `SELECT id, ayuda_id, id_protegido, tipo, plantilla, estado, error, creada_en, actualizada_en ${donde}
         ORDER BY id DESC LIMIT ? OFFSET ?`
      ).bind(...args, q.por_pagina, (q.pagina - 1) * q.por_pagina).all()
    ])
    return c.json({ pagina: q.pagina, por_pagina: q.por_pagina, total: total?.n ?? 0, datos: filas.results })
  }
)

/** Ayudas avisadas por estado de confirmación, con sus avisos y el próximo envío; más los totales por estado. */
confirmacionesRouter.get(
  '/seguimiento',
  ...conTokenInterno(),
  zValidator(
    'query',
    z.object({ estado: z.enum(['pendiente', 'confirmada', 'sin_respuesta', 'sin_telefono', 'revocado']).optional(), ...pag }),
    alFallar()
  ),
  async (c) => {
    const q = c.req.valid('query')
    const donde = q.estado ? 'WHERE s.estado = ?' : ''
    const args = q.estado ? [q.estado] : []
    const [conteos, total, filas] = await Promise.all([
      c.env.DB.prepare('SELECT estado, COUNT(*) AS n FROM seguimiento_confirmacion GROUP BY estado').all<{ estado: string; n: number }>(),
      c.env.DB.prepare(`SELECT COUNT(*) AS n FROM seguimiento_confirmacion s ${donde}`).bind(...args).first<{ n: number }>(),
      c.env.DB.prepare(
        `SELECT s.ayuda_id, s.estado, s.avisos, s.ultimo_aviso_en, s.proximo_aviso_en, s.cerrada_en,
                a.programa_id, a.monto, a.fecha, a.municipio
         FROM seguimiento_confirmacion s JOIN ayudas a ON a.id = s.ayuda_id ${donde}
         ORDER BY s.proximo_aviso_en IS NULL, s.proximo_aviso_en LIMIT ? OFFSET ?`
      ).bind(...args, q.por_pagina, (q.pagina - 1) * q.por_pagina).all()
    ])
    return c.json({
      por_estado: Object.fromEntries(conteos.results.map((r) => [r.estado, r.n])),
      pagina: q.pagina,
      por_pagina: q.por_pagina,
      total: total?.n ?? 0,
      datos: filas.results
    })
  }
)
