import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { obtenerUsuarioPanelPorId, listarBitacora } from '../db/panel.ts'
import { requireSesionPanel } from '../middleware/sesion-panel.ts'
import { sesionInvalida } from '../middleware/sesion.ts'
import {
  revocarSesionesPanel,
  solicitarCodigoPanel,
  verificarCodigoPanel,
  type SesionPanelValida
} from '../services/acceso-panel.ts'
import { registrarAccesoDiferido } from '../services/acceso-operador.ts'
import { PaginacionQuery } from './v1/comun.ts'
import type { AppEnv } from '../types.ts'
import { datosInvalidos, errorDeLogin, limiteSesion, origenDe } from './login-comun.ts'

export const panel = new Hono<AppEnv>()

panel.onError(errorDeLogin)

const codigoSchema = z.object({ correo: z.string().trim().max(254).email() })

const verificarSchema = z.object({
  solicitud: z.string().regex(/^[a-z0-9]{16}$/),
  codigo: z.string().regex(/^\d{6}$/)
})

const FALLO = { codigo: 'codigo_invalido', mensaje: 'Correo o código incorrectos.' }

panel.post('/sesion/codigo', zValidator('json', codigoSchema, datosInvalidos), limiteSesion, async (c) => {
  const origen = await origenDe(c)
  const r = await solicitarCodigoPanel(c.env, c.executionCtx, { correo: c.req.valid('json').correo, origen })
  return c.json(r, 202)
})

panel.post('/sesion/verificar', zValidator('json', verificarSchema, datosInvalidos), limiteSesion, async (c) => {
  const origen = await origenDe(c)
  const r = await verificarCodigoPanel(c.env, c.executionCtx, { ...c.req.valid('json'), origen })
  if (!r.ok) return c.json({ error: FALLO, intentos_restantes: r.intentosRestantes }, 401)
  return c.json({ token: r.token, expira_en: r.expiraEn, usuario: r.usuario }, 200)
})

// Rutas con sesión (`vsp_…`).
const sesionActual = (c: { get(k: 'sesionPanel'): SesionPanelValida | undefined }): SesionPanelValida => {
  const s = c.get('sesionPanel')
  if (!s) throw sesionInvalida()
  return s
}

panel.get('/sesion', requireSesionPanel, async (c) => {
  const s = sesionActual(c)
  const u = await obtenerUsuarioPanelPorId(c.env, s.usuarioId)
  if (!u) throw sesionInvalida()
  return c.json({
    usuario: {
      nombre: u.nombre,
      rol: u.rol,
      entidad: u.entidadId ? { id: u.entidadId, nombre: u.entidadNombre ?? '', nit: u.entidadNit } : null
    },
    expira_en: s.expiraEn
  })
})

panel.post('/sesion/cerrar', requireSesionPanel, async (c) => {
  const s = sesionActual(c)
  await revocarSesionesPanel(c.env, [s.sesionId])
  registrarAccesoDiferido(c.env, c.executionCtx, 'cierre', s.usuarioId, await origenDe(c))
  return c.body(null, 204)
})

/** Un `veeduria` ve todo el registro; un `funcionario`, solo los eventos de las cuentas de su entidad. */
panel.get('/bitacora', requireSesionPanel, zValidator('query', PaginacionQuery, datosInvalidos), async (c) => {
  const s = sesionActual(c)
  const { pagina, por_pagina } = c.req.valid('query')
  const entidadId = s.rol === 'veeduria' ? null : s.entidadId
  // Un funcionario sin entidad no debería existir; si pasara, no se le abre todo el registro.
  if (s.rol !== 'veeduria' && entidadId === null) throw sesionInvalida()
  const eventos = await listarBitacora(c.env, { entidadId, pagina, porPagina: por_pagina, soloDemo: s.esDemo })
  return c.json({ eventos, pagina, por_pagina })
})
