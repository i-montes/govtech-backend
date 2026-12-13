import { describe, expect, it } from 'vitest'
import { errorHandler } from '../../src/lib/errors.ts'
import { publico } from '../../src/routes/public.ts'
import { ESTADOS_ENTREGA, K, REFERENCIA, referenciaDe } from '../../src/services/portal.ts'
import { Hono } from 'hono'
import type { AppEnv } from '../../src/types.ts'

describe('referencia pública de alertas', () => {
  it('es REC- más el id con al menos 4 dígitos', () => {
    expect(referenciaDe(2)).toBe('REC-0002')
    expect(referenciaDe(248)).toBe('REC-0248')
    expect(referenciaDe(1000248)).toBe('REC-1000248')
    expect(REFERENCIA.test('REC-0248')).toBe(true)
    expect(REFERENCIA.test('rec-0248')).toBe(false)
    expect(REFERENCIA.test('REC-')).toBe(false)
    expect(REFERENCIA.test("REC-1' OR 1=1")).toBe(false)
  })

  it('k-anonimato en 5 y tres estados de entrega', () => {
    expect(K).toBe(5)
    expect(ESTADOS_ENTREGA).toEqual(['autorizada', 'con_alerta', 'bloqueada'])
  })
})

describe('rutas /public del portal: validación antes de tocar D1 o la caché', () => {
  const app = new Hono<AppEnv>()
  app.onError(errorHandler)
  app.route('/public', publico)
  // Sin DB ni CACHE: si una de estas peticiones llegara a consultar, fallaría con 500.
  const env = {} as Env
  const pedir = (path: string) => app.request(path, {}, env)

  it.each([
    ['/public/panorama?mes=2026-13', 'solicitud_invalida'],
    ['/public/panorama?mes=2026-9', 'solicitud_invalida'],
    ['/public/panorama?demo=2', 'solicitud_invalida'],
    ['/public/panorama?municipio=Cali', 'parametro_invalido'],
    ['/public/consulta?programa=a%20b', 'solicitud_invalida'],
    ['/public/catalogos/comunas', 'solicitud_invalida'],
    ['/public/alertas/buscar?referencia=REC-x', 'solicitud_invalida'],
    ['/public/alertas/buscar?por_pagina=500', 'solicitud_invalida'],
    ['/public/alertas/REC-12a', 'solicitud_invalida']
  ])('%s → 400 %s', async (path, codigo) => {
    const res = await pedir(path)
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: { codigo: string } }).error.codigo).toBe(codigo)
  })
})

describe('OpenAPI del portal y la administración', () => {
  it('documenta las rutas nuevas con sus parámetros', async () => {
    const { docs } = await import('../../src/routes/docs.ts')
    const res = await docs.request('/v1/openapi.json', {}, { BASE_URL: 'https://veridia.example' } as Env)
    expect(res.status).toBe(200)
    const doc = (await res.json()) as { paths: Record<string, Record<string, { tags: string[]; parameters?: { name: string }[] }>> }
    for (const p of [
      '/public/panorama',
      '/public/panorama/ciudad/{municipio}',
      '/public/territorio',
      '/public/impacto',
      '/public/consulta',
      '/public/catalogos/ciudades',
      '/public/catalogos/comunas',
      '/public/catalogos/programas',
      '/public/catalogos/periodos',
      '/public/alertas/buscar',
      '/public/alertas/{referencia}'
    ]) {
      expect(doc.paths[p]?.get?.tags).toEqual(['Portal (público)'])
    }
    expect(doc.paths['/public/consulta']!.get!.parameters!.map((x) => x.name)).toEqual(
      expect.arrayContaining(['ciudad', 'comuna', 'mes', 'programa', 'demo'])
    )
    for (const [p, m] of [
      ['/negocios', 'post'],
      ['/elegibilidad', 'post'],
      ['/elegibilidad', 'get'],
      ['/verificaciones', 'post'],
      ['/auditorias', 'post'],
      ['/consentimientos', 'post'],
      ['/alertas/{id}', 'patch'],
      ['/alertas/{id}/historial', 'post']
    ] as const) {
      expect(doc.paths[p]?.[m]?.tags).toEqual(['Administración (interno)'])
    }
  })
})
