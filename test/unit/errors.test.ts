import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { errorHandler, resumenError } from '../../src/lib/errors.ts'
import type { AppEnv } from '../../src/types.ts'

const NOMBRE = 'elvira paz quintero rosa'
const HASH = 'f00dbabe'.repeat(8)

/** Error con la forma de un DrizzleQueryError que envuelve un D1_ERROR con parámetros. */
function errorD1() {
  const causa = new Error(
    `D1_ERROR: UNIQUE constraint failed: beneficiarios.telefono_hash: SQLITE_CONSTRAINT (${NOMBRE}, ${HASH})`
  )
  const err = new Error(
    `Failed query: insert into "beneficiarios" values (?, ?)\nparams: ${NOMBRE},${HASH}`,
    { cause: causa }
  ) as Error & { query: string; params: unknown[] }
  err.name = 'DrizzleQueryError'
  err.query = 'insert into "beneficiarios" values (?, ?)'
  err.params = [NOMBRE, HASH]
  return err
}

afterEach(() => vi.restoreAllMocks())

describe('errorHandler', () => {
  it('no registra mensaje, causa, params ni consulta de un error inesperado', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const app = new Hono<AppEnv>()
    app.onError(errorHandler)
    app.post('/beneficiarios', () => {
      throw errorD1()
    })
    const res = await app.request('/beneficiarios', { method: 'POST' })
    expect(res.status).toBe(500)
    const cuerpo = await res.text()
    expect(spy).toHaveBeenCalledTimes(1)
    const registrado = JSON.stringify(spy.mock.calls[0], (_k, v) =>
      v instanceof Error ? { message: v.message, cause: String(v.cause), stack: v.stack } : v
    )
    for (const prohibida of [NOMBRE, HASH, 'insert into', 'params']) {
      expect(registrado).not.toContain(prohibida)
      expect(cuerpo).not.toContain(prohibida)
    }
    expect(spy.mock.calls[0]).toEqual([
      'error_interno',
      { name: 'DrizzleQueryError', code: 'SQLITE_CONSTRAINT', ruta: '/beneficiarios', metodo: 'POST' }
    ])
  })
})

describe('resumenError', () => {
  it('solo nombre y código; código undefined si no hay uno reconocible', () => {
    expect(resumenError(errorD1())).toEqual({ name: 'DrizzleQueryError', code: 'SQLITE_CONSTRAINT' })
    expect(resumenError(new TypeError(`algo con ${NOMBRE}`))).toEqual({ name: 'TypeError', code: undefined })
    expect(resumenError('texto suelto')).toEqual({ name: 'string', code: undefined })
  })
})
