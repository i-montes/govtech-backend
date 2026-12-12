import { Hono, type MiddlewareHandler } from 'hono'
import { conteoAlertasPublicas, indicadoresPublicos } from '../db/queries.ts'
import { ApiError } from '../lib/errors.ts'
import { kvCache } from '../middleware/cache.ts'
import type { AppEnv } from '../types.ts'

/**
 * `/public/*`: sin token, solo agregados. `cors()` y `rateLimitIp` se aplican en `index.ts`
 * antes de este router; aquí van la lista cerrada de parámetros y luego la caché KV.
 */
export const publico = new Hono<AppEnv>()

/** Rechaza cualquier parámetro de query fuera de la lista: así no se crean llaves de caché basura. */
export function soloParametros(...permitidos: string[]): MiddlewareHandler<AppEnv> {
  const lista = new Set(permitidos)
  return async (c, next) => {
    for (const k of new URL(c.req.url).searchParams.keys()) {
      if (!lista.has(k)) {
        throw new ApiError(400, 'parametro_invalido', `Parámetro no admitido: ${k.slice(0, 50)}.`)
      }
    }
    await next()
  }
}

/**
 * Totales calculados solo con `v_publico_ayudas` y `v_publico_contratos`: las celdas de ayudas
 * con menos de 5 beneficiarios están suprimidas y no suman. En `por_municipio`, `ayudas` es null
 * si el municipio no tiene ninguna celda publicable.
 */
publico.get('/indicadores', soloParametros(), kvCache(300), async (c) => {
  const r = await indicadoresPublicos(c.env)
  const municipios = new Map<string, {
    municipio: string | null
    ayudas: { beneficiarios: number; monto: number } | null
    contratos: { total: number; valor: number } | null
  }>()
  const fila = (m: string | null) => {
    const k = m ?? ''
    let f = municipios.get(k)
    if (!f) municipios.set(k, (f = { municipio: m, ayudas: null, contratos: null }))
    return f
  }
  for (const a of r.ayudasPorMunicipio) {
    fila(a.municipio).ayudas = { beneficiarios: a.beneficiarios, monto: a.monto }
  }
  for (const k of r.contratosPorMunicipio) {
    fila(k.municipio).contratos = { total: k.total, valor: k.valor }
  }
  const por_municipio = [...municipios.values()].sort((a, b) =>
    (a.municipio ?? '').localeCompare(b.municipio ?? '', 'es')
  )
  return c.json({ ayudas: r.ayudas, contratos: r.contratos, por_municipio })
})

/** Alertas abiertas de contratos contadas por tipo y severidad. Nunca filas individuales. */
publico.get('/alertas', soloParametros(), kvCache(300), async (c) => {
  const grupos = await conteoAlertasPublicas(c.env)
  const total = grupos.reduce((s, g) => s + g.total, 0)
  return c.json({ total, grupos })
})
