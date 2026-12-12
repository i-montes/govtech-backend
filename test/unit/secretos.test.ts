import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import { errorHandler } from '../../src/lib/errors.ts'
import { hashTelefono } from '../../src/services/beneficiarios.ts'
import { idProtegido } from '../../src/services/identity.ts'
import { emitirToken, verificarToken } from '../../src/services/tokens.ts'
import type { AppEnv } from '../../src/types.ts'

/** Un env cuyo DB/CACHE falla si se toca: el guardia va antes de cualquier acceso. */
const prohibido = new Proxy(
  {},
  {
    get() {
      throw new Error('no debía tocar bindings')
    }
  }
)
const env = (vars: Partial<Env>) => ({ DB: prohibido, CACHE: prohibido, ...vars }) as unknown as Env
const TOKEN = `vrd_abcdefghij012345_${'a'.repeat(43)}`

describe('secretos vacíos', () => {
  for (const vacio of ['', undefined]) {
    it(`HMAC_SECRET ${JSON.stringify(vacio)}: idProtegido y hashTelefono lanzan "secreto no configurado"`, async () => {
      const e = env({ HMAC_SECRET: vacio as string })
      await expect(idProtegido(e, 'CC', '123')).rejects.toThrow(/^secreto no configurado$/)
      await expect(hashTelefono(e, '3005550101')).rejects.toThrow(/^secreto no configurado$/)
    })
    it(`TOKEN_PEPPER ${JSON.stringify(vacio)}: emitirToken y verificarToken lanzan antes de tocar D1/KV`, async () => {
      const e = env({ TOKEN_PEPPER: vacio as string })
      await expect(emitirToken(e, 'cons_x', ['publico'])).rejects.toThrow(/^secreto no configurado$/)
      await expect(verificarToken(e, TOKEN)).rejects.toThrow(/^secreto no configurado$/)
    })
  }

  it('el errorHandler lo convierte en 500 error_interno sin filtrar el mensaje', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const app = new Hono<AppEnv>()
    app.onError(errorHandler)
    app.post('/beneficiarios', (c) => idProtegido({ HMAC_SECRET: '' }, 'CC', '123').then((id) => c.text(id)))
    const res = await app.request('/beneficiarios', { method: 'POST' })
    expect(res.status).toBe(500)
    const cuerpo = await res.text()
    expect(JSON.parse(cuerpo)).toEqual({
      error: { codigo: 'error_interno', mensaje: 'Error interno del servidor.' }
    })
    expect(cuerpo).not.toContain('secreto')
    spy.mockRestore()
  })
})
