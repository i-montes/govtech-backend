import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { errorHandler } from '../../src/lib/errors.ts'
import { decidirVentana } from '../../src/lib/limite.ts'
import { limiteEstricto } from '../../src/middleware/rate-limit.ts'
import type { AppEnv } from '../../src/types.ts'

describe('decidirVentana', () => {
  const V = 60_000
  it('cuenta hasta el límite y rechaza el siguiente sin incrementar', () => {
    let previa: { inicio: number; n: number } | null = null
    for (let i = 0; i < 5; i++) {
      const d = decidirVentana(previa, 5, V, 1_000 + i)
      expect(d.permitido).toBe(true)
      previa = { inicio: d.inicio, n: d.n }
    }
    const sexta = decidirVentana(previa, 5, V, 2_000)
    expect(sexta).toMatchObject({ permitido: false, n: 5, inicio: 1_000, reiniciaEnMs: 61_000 })
  })

  it('una ráfaga no lo supera: 100 llamadas seguidas con límite 5 dejan pasar exactamente 5', () => {
    let previa: { inicio: number; n: number } | null = null
    let pasaron = 0
    for (let i = 0; i < 100; i++) {
      const d = decidirVentana(previa, 5, V, 10_000 + i)
      if (d.permitido) pasaron++
      previa = { inicio: d.inicio, n: d.n }
    }
    expect(pasaron).toBe(5)
  })

  it('al vencer la ventana empieza una nueva', () => {
    const d = decidirVentana({ inicio: 0, n: 5 }, 5, V, V)
    expect(d).toMatchObject({ permitido: true, inicio: V, n: 1 })
  })

  it('un reloj que va hacia atrás no deja la ventana abierta para siempre', () => {
    expect(decidirVentana({ inicio: 10_000, n: 5 }, 5, V, 5_000)).toMatchObject({ permitido: true, inicio: 5_000, n: 1 })
  })

  it('un límite inválido rechaza siempre', () => {
    expect(decidirVentana(null, Number.NaN, V, 0).permitido).toBe(false)
    expect(decidirVentana(null, 0, V, 0).permitido).toBe(false)
  })
})

describe('limiteEstricto', () => {
  const app = (consumir: () => Promise<{ permitido: boolean; reiniciaEnMs: number }>, respaldo?: boolean) => {
    const a = new Hono<AppEnv>()
    a.onError(errorHandler)
    a.use(
      '*',
      limiteEstricto({
        capa: 'prueba',
        limite: 5,
        codigo: 'limite_prueba',
        mensaje: 'Demasiados intentos.',
        respaldo: respaldo === undefined ? undefined : () => ({ limit: async () => ({ success: respaldo }) }) as unknown as RateLimit
      })
    )
    a.get('/x', (c) => c.text('ok'))
    const llaves: string[] = []
    const ctx = {
      waitUntil() {},
      passThroughOnException() {},
      props: {},
      exports: { LimiteEstricto: { getByName: (k: string) => (llaves.push(k), { consumir }) } }
    }
    const pedir = () => a.request('/x', { headers: { 'cf-connecting-ip': '203.0.113.9' } }, {}, ctx as never)
    return { pedir, llaves }
  }

  it('deja pasar mientras el Durable Object lo permite, con una llave por capa e IP', async () => {
    const { pedir, llaves } = app(async () => ({ permitido: true, reiniciaEnMs: Date.now() + 60_000 }))
    expect((await pedir()).status).toBe(200)
    expect(llaves).toEqual(['prueba:ip:203.0.113.9'])
  })

  it('responde 429 con su código y Retry-After cuando el Durable Object rechaza', async () => {
    const { pedir } = app(async () => ({ permitido: false, reiniciaEnMs: Date.now() + 30_000 }))
    const res = await pedir()
    expect(res.status).toBe(429)
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThanOrEqual(29)
    expect(await res.json()).toMatchObject({ error: { codigo: 'limite_prueba' } })
  })

  it('si el Durable Object falla usa el respaldo: rechaza si el respaldo rechaza', async () => {
    const falla = async () => {
      throw new Error('do caído')
    }
    expect((await app(falla, false).pedir()).status).toBe(429)
    expect((await app(falla, true).pedir()).status).toBe(200)
  })
})
