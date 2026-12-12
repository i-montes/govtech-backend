import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import { kvCache } from '../../src/middleware/cache.ts'
import { claveIp, excluidaDeLimiteIp } from '../../src/middleware/rate-limit.ts'
import { errorHandler } from '../../src/lib/errors.ts'
import { soloParametros } from '../../src/routes/public.ts'
import { llaveArchivoDocumento, tipoContenido } from '../../src/services/archivos.ts'
import type { AppEnv } from '../../src/types.ts'

describe('claveIp', () => {
  it('usa cf-connecting-ip e ignora X-Forwarded-For', async () => {
    const app = new Hono<AppEnv>()
    app.get('/', (c) => c.text(claveIp(c)))
    const res = await app.request('/', {
      headers: { 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '198.51.100.1' }
    })
    expect(await res.text()).toBe('ip:203.0.113.7')
    const soloXff = await app.request('/', { headers: { 'x-forwarded-for': '198.51.100.1' } })
    expect(await soloXff.text()).toBe('ip:desconocida')
  })
})

describe('excluidaDeLimiteIp', () => {
  it('solo excluye /v1/registro exacto y /v1/openapi.json', () => {
    expect(excluidaDeLimiteIp('/v1/registro')).toBe(true)
    expect(excluidaDeLimiteIp('/v1/openapi.json')).toBe(true)
    expect(excluidaDeLimiteIp('/v1/registro/verificar')).toBe(false)
    expect(excluidaDeLimiteIp('/v1/registro/')).toBe(false)
    expect(excluidaDeLimiteIp('/v1/contratos')).toBe(false)
  })
})

function appConCache() {
  const cache = { get: vi.fn(async () => null), put: vi.fn(async () => {}) }
  const app = new Hono<AppEnv>()
  app.onError(errorHandler)
  app.get('/p', soloParametros('a'), kvCache(300), (c) => c.json({ ok: true }))
  const env = { CACHE: cache } as unknown as Env
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} }
  const pedir = (path: string, headers: Record<string, string> = {}) =>
    app.request(path, { headers }, env, ctx as unknown as ExecutionContext)
  return { cache, pedir }
}

describe('kvCache', () => {
  it('con Authorization no lee ni escribe la caché', async () => {
    const { cache, pedir } = appConCache()
    const res = await pedir('/p', { authorization: 'Bearer x' })
    expect(res.status).toBe(200)
    expect(res.headers.get('x-cache')).toBe('BYPASS')
    expect(cache.get).not.toHaveBeenCalled()
    expect(cache.put).not.toHaveBeenCalled()
  })
  it('sin Authorization lee y escribe', async () => {
    const { cache, pedir } = appConCache()
    const res = await pedir('/p?a=1')
    expect(res.headers.get('x-cache')).toBe('MISS')
    expect(cache.get).toHaveBeenCalledOnce()
    expect(cache.put).toHaveBeenCalledOnce()
  })
})

describe('soloParametros', () => {
  it('rechaza parámetros fuera de la lista sin tocar la caché', async () => {
    const { cache, pedir } = appConCache()
    const res = await pedir('/p?a=1&basura=2')
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: { codigo: 'parametro_invalido' } })
    expect(cache.get).not.toHaveBeenCalled()
  })
})

describe('llaveArchivoDocumento', () => {
  it('usa ruta_local si tiene el formato de llaveDocumento', () => {
    expect(llaveArchivoDocumento('d1', 'pdf', 'documentos/otro.pdf')).toBe('documentos/otro.pdf')
  })
  it('si ruta_local no es válida, deriva la llave del id y la extensión', () => {
    expect(llaveArchivoDocumento('d1', 'PDF', null)).toBe('documentos/d1.pdf')
    expect(llaveArchivoDocumento('d1', 'pdf', 'documentos/c/d1.pdf')).toBe('documentos/d1.pdf')
    expect(llaveArchivoDocumento('d1', 'pdf', 'documentos/../x.pdf')).toBe('documentos/d1.pdf')
    expect(llaveArchivoDocumento('d1', 'pdf', 'fuentes/x.pdf')).toBe('documentos/d1.pdf')
  })
  it('valida el id y la extensión aunque ruta_local sea válida', () => {
    expect(() => llaveArchivoDocumento('a"b', 'pdf', 'documentos/x.pdf')).toThrow()
    expect(() => llaveArchivoDocumento('d1', '../pdf', null)).toThrow()
  })
})

describe('tipoContenido', () => {
  it('solo PDF tiene tipo propio', () => {
    expect(tipoContenido('pdf')).toBe('application/pdf')
    expect(tipoContenido('PDF')).toBe('application/pdf')
    expect(tipoContenido('html')).toBe('application/octet-stream')
  })
})
