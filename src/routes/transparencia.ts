import { zValidator } from '@hono/zod-validator'
import { Hono } from 'hono'
import { z } from 'zod'
import { ApiError } from '../lib/errors.ts'
import { alFallar } from '../lib/validators.ts'
import { kvCache } from '../middleware/cache.ts'
import {
  beneficiarios,
  cifrasOficiales,
  contratos,
  detalleContrato,
  control,
  FOCOS,
  fuentes,
  listaContratos,
  programa,
  programas,
  resumen,
  rutaDelDinero,
  subsidiosContratacion,
  territorioComunas,
  territorios
} from '../services/transparencia.ts'
import type { AppEnv } from '../types.ts'
import { soloParametros } from './public.ts'

/**
 * `/public/transparencia/*` (Diseño parte 2): el observatorio «Verídia Transparencia». Sin token, sólo agregados.
 * Se monta antes de `/public` en `index.ts`, así que hereda `cors()` y `rateLimitIp` de `/public/*`. En cada ruta:
 * lista cerrada de parámetros, zod y luego la caché KV de 5 minutos.
 *
 * Programas, contratos y plata son reales. Las rutas que cuentan personas (`territorio`, `beneficiarios`) siguen la
 * parte 1: `demo=1` lee sólo lo sintético y `origen_datos` lo dice.
 */
export const transparencia = new Hono<AppEnv>()

const LUGAR = z.string().trim().min(1).max(80)
const DEMO = z.enum(['0', '1']).optional()
const ID_PROGRAMA = z.string().regex(/^[A-Za-z0-9._-]{1,120}$/)
const TERRITORIO = { departamento: LUGAR.optional(), ciudad: LUGAR.optional() }

const consulta = <T extends z.ZodRawShape>(forma: T) => zValidator('query', z.object(forma), alFallar())

transparencia.get('/territorios', soloParametros(), kvCache(300), async (c) => c.json(await territorios(c.env.DB)))

transparencia.get(
  '/resumen',
  soloParametros('departamento', 'ciudad', 'demo'),
  consulta({ ...TERRITORIO, demo: DEMO }),
  kvCache(300),
  async (c) => {
    const { demo, ...t } = c.req.valid('query')
    return c.json(await resumen(c.env.DB, t, demo === '1'))
  }
)

transparencia.get(
  '/programas',
  soloParametros('departamento', 'ciudad', 'foco'),
  consulta({ ...TERRITORIO, foco: z.enum(FOCOS).optional() }),
  kvCache(300),
  async (c) => {
    const { foco, ...t } = c.req.valid('query')
    return c.json(await programas(c.env.DB, t, foco))
  }
)

transparencia.get(
  '/programas/:id',
  soloParametros(),
  zValidator('param', z.object({ id: ID_PROGRAMA }), alFallar()),
  kvCache(300),
  async (c) => {
    const r = await programa(c.env.DB, c.req.valid('param').id)
    if (!r) throw new ApiError(404, 'no_encontrado', 'El programa no existe.')
    return c.json(r)
  }
)

transparencia.get(
  '/subsidios-contratacion',
  soloParametros('departamento', 'ciudad', 'demo'),
  consulta({ ...TERRITORIO, demo: DEMO }),
  kvCache(300),
  async (c) => {
    const { demo, ...t } = c.req.valid('query')
    return c.json(await subsidiosContratacion(c.env.DB, t, demo === '1'))
  }
)

transparencia.get(
  '/territorio',
  soloParametros('ciudad', 'demo'),
  consulta({ ciudad: LUGAR.optional(), demo: DEMO }),
  kvCache(300),
  async (c) => {
    const q = c.req.valid('query')
    return c.json(await territorioComunas(c.env.DB, q.ciudad, q.demo === '1'))
  }
)

transparencia.get(
  '/beneficiarios',
  soloParametros('ciudad', 'demo'),
  consulta({ ciudad: LUGAR.optional(), demo: DEMO }),
  kvCache(300),
  async (c) => {
    const q = c.req.valid('query')
    return c.json(await beneficiarios(c.env.DB, q.ciudad, q.demo === '1'))
  }
)

transparencia.get(
  '/contratos',
  soloParametros('departamento', 'ciudad'),
  consulta(TERRITORIO),
  kvCache(300),
  async (c) => c.json(await contratos(c.env.DB, c.req.valid('query')))
)

const PAGINA = z.coerce.number().int().min(1).max(10_000).default(1)

transparencia.get(
  '/contratos/lista',
  soloParametros('departamento', 'ciudad', 'alcance', 'programa', 'con_alertas', 'pagina', 'por_pagina'),
  consulta({
    ...TERRITORIO,
    alcance: z.string().regex(/^[a-z_]{1,40}$/).optional(),
    programa: ID_PROGRAMA.optional(),
    con_alertas: z.enum(['0', '1']).optional(),
    pagina: PAGINA,
    por_pagina: z.coerce.number().int().min(1).max(50).default(20)
  }),
  kvCache(300),
  async (c) => {
    const { con_alertas, por_pagina, ...q } = c.req.valid('query')
    return c.json(await listaContratos(c.env.DB, { ...q, conAlertas: con_alertas === '1', porPagina: por_pagina }))
  }
)

transparencia.get(
  '/contratos/:id',
  soloParametros(),
  zValidator('param', z.object({ id: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/) }), alFallar()),
  kvCache(300),
  async (c) => {
    const r = await detalleContrato(c.env.DB, c.req.valid('param').id)
    if (!r) throw new ApiError(404, 'no_encontrado', 'El contrato no existe.')
    return c.json(r)
  }
)

transparencia.get(
  '/cifras-oficiales',
  soloParametros('ciudad', 'demo'),
  consulta({ ciudad: LUGAR.optional(), demo: DEMO }),
  kvCache(300),
  async (c) => {
    const q = c.req.valid('query')
    return c.json(await cifrasOficiales(c.env.DB, q.ciudad, q.demo === '1'))
  }
)

transparencia.get(
  '/ruta-del-dinero',
  soloParametros('departamento', 'ciudad', 'programa'),
  consulta({ ...TERRITORIO, programa: ID_PROGRAMA.optional() }),
  kvCache(300),
  async (c) => {
    const { programa: id, ...t } = c.req.valid('query')
    const r = await rutaDelDinero(c.env.DB, t, id)
    if (!r) throw new ApiError(404, 'no_encontrado', 'El programa no existe.')
    return c.json(r)
  }
)

transparencia.get(
  '/control',
  soloParametros('departamento', 'ciudad', 'demo'),
  consulta({ ...TERRITORIO, demo: DEMO }),
  kvCache(300),
  async (c) => {
    const { demo, ...t } = c.req.valid('query')
    return c.json(await control(c.env.DB, t, demo === '1'))
  }
)

transparencia.get('/fuentes', soloParametros(), kvCache(300), async (c) => c.json(await fuentes(c.env.DB)))
