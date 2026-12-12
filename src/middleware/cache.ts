import type { MiddlewareHandler } from 'hono'
import type { AppEnv } from '../types.ts'

/** `cache:<path>?<query ordenada por clave y luego por valor>`. */
export function claveCache(url: URL): string {
  const pares = [...url.searchParams.entries()].sort(([ka, va], [kb, vb]) =>
    ka < kb ? -1 : ka > kb ? 1 : va < vb ? -1 : va > vb ? 1 : 0
  )
  return `cache:${url.pathname}?${new URLSearchParams(pares).toString()}`
}

const JSON_HEADERS = { 'content-type': 'application/json' }

/**
 * Caché KV para respuestas GET 200 JSON. Si KV falla, sirve sin caché.
 *
 * Solo para rutas `/public` agregadas y sin autenticación: la llave no incluye al consumidor, así
 * que una respuesta por usuario quedaría servida a otros. Por eso, si la petición trae
 * `Authorization`, no lee ni escribe la caché (`X-Cache: BYPASS`). Montarla después de `cors()`
 * para que un HIT también lleve los headers CORS, y después de validar los parámetros de la
 * query contra una lista cerrada, para que parámetros basura no llenen KV.
 */
export function kvCache(ttlSeg: number): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (c.req.method !== 'GET') return next()
    if (c.req.header('authorization') !== undefined) {
      await next()
      c.res.headers.set('X-Cache', 'BYPASS')
      return
    }
    const key = claveCache(new URL(c.req.url))

    try {
      const hit = await c.env.CACHE.get(key)
      if (hit !== null) {
        // `c.body` conserva los headers que ya pusieron los middleware anteriores (CORS).
        return c.body(hit, 200, { ...JSON_HEADERS, 'X-Cache': 'HIT' })
      }
    } catch (err) {
      console.error('kvCache: lectura fallida', err)
    }

    await next()
    c.res.headers.set('X-Cache', 'MISS')

    const res = c.res
    const cc = (res.headers.get('cache-control') ?? '').toLowerCase()
    const cacheable =
      res.status === 200 &&
      (res.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json') &&
      !res.headers.has('set-cookie') &&
      !/\b(no-store|private)\b/.test(cc)
    if (!cacheable) return

    try {
      const body = await res.clone().text()
      c.executionCtx.waitUntil(
        c.env.CACHE.put(key, body, { expirationTtl: Math.max(60, ttlSeg) }).catch((err) =>
          console.error('kvCache: escritura fallida', err)
        )
      )
    } catch (err) {
      console.error('kvCache: escritura fallida', err)
    }
  }
}
