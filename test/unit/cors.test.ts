import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { describe, expect, it } from 'vitest'
import { corsSesion, origenesPermitidos } from '../../src/routes/login-comun.ts'

describe('origenesPermitidos', () => {
  it('separa por comas, quita espacios y barras finales', () => {
    expect(origenesPermitidos(' http://localhost:4321 , https://panel.example/ ,')).toEqual([
      'http://localhost:4321',
      'https://panel.example'
    ])
  })
  it('vacío o ausente: ningún origen', () => {
    expect(origenesPermitidos('')).toEqual([])
    expect(origenesPermitidos(undefined)).toEqual([])
  })
})

describe('corsSesion', () => {
  const app = new Hono<{ Bindings: { CORS_ORIGENES: string } }>()
  app.use('*', corsSesion)
  app.get('/panel/sesion', () => {
    throw new HTTPException(401, { message: 'sin sesión' })
  })
  const env = { CORS_ORIGENES: 'http://localhost:4321,https://panel.example' }
  const preflight = (origen: string) =>
    app.request(
      '/panel/sesion/codigo',
      {
        method: 'OPTIONS',
        headers: { Origin: origen, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type,authorization' }
      },
      env
    )

  it('responde el preflight a un origen permitido', async () => {
    const res = await preflight('https://panel.example')
    expect(res.status).toBe(204)
    expect(res.headers.get('access-control-allow-origin')).toBe('https://panel.example')
    expect(res.headers.get('access-control-allow-methods')).toBe('GET,POST,OPTIONS')
    expect(res.headers.get('access-control-allow-headers')?.toLowerCase()).toContain('authorization')
  })

  it('no autoriza un origen ajeno', async () => {
    const res = await preflight('https://malicioso.example')
    expect(res.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('pone el origen también en las respuestas de error', async () => {
    const res = await app.request('/panel/sesion', { headers: { Origin: 'http://localhost:4321' } }, env)
    expect(res.status).toBe(401)
    expect(res.headers.get('access-control-allow-origin')).toBe('http://localhost:4321')
  })
})
