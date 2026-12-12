import { describe, expect, it, vi } from 'vitest'
import { hmacHex } from '../../src/lib/crypto.ts'
import {
  TTL_MENSAJE_S,
  desafioValido,
  enviarTexto,
  extraerMensajes,
  fechaDeTimestamp,
  interpretarRespuesta,
  marcarProcesado,
  procesarWebhook,
  verificarFirma,
  yaProcesado,
  type MensajeEntrante
} from '../../src/services/whatsapp.ts'

const enc = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer

describe('interpretarRespuesta', () => {
  it('todo / nada sin importar mayúsculas, tildes, espacios ni signos', () => {
    for (const t of ['todo', ' TODO ', 'Todó', '¡Todo!', 'todo.']) {
      expect(interpretarRespuesta(t)).toEqual({ respuesta: 'todo', montoReportado: null })
    }
    for (const t of ['nada', 'NADA', 'Nadá', ' nada\n']) {
      expect(interpretarRespuesta(t)).toEqual({ respuesta: 'nada', montoReportado: null })
    }
  })
  it('menos, con o sin monto (primer entero, con separadores de miles)', () => {
    expect(interpretarRespuesta('menos')).toEqual({ respuesta: 'menos', montoReportado: null })
    expect(interpretarRespuesta('Menos 200000')).toEqual({ respuesta: 'menos', montoReportado: 200_000 })
    expect(interpretarRespuesta('menos, me dieron $150.000 y luego 3')).toEqual({
      respuesta: 'menos',
      montoReportado: 150_000
    })
    expect(interpretarRespuesta('MÉNOS 1,200,000')).toEqual({ respuesta: 'menos', montoReportado: 1_200_000 })
  })
  it('ids de los botones', () => {
    expect(interpretarRespuesta('respuesta_todo')).toEqual({ respuesta: 'todo', montoReportado: null })
    expect(interpretarRespuesta('respuesta_menos')).toEqual({ respuesta: 'menos', montoReportado: null })
    expect(interpretarRespuesta('respuesta_nada')).toEqual({ respuesta: 'nada', montoReportado: null })
  })
  it('texto libre → null', () => {
    for (const t of ['hola', 'todo bien gracias', 'nada más', 'menosprecio', '', 'no recibí']) {
      expect(interpretarRespuesta(t)).toBeNull()
    }
  })
})

const payload = (mensajes: unknown[]) => ({
  object: 'whatsapp_business_account',
  entry: [{ id: 'WABA', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', messages: mensajes } }] }]
})

describe('extraerMensajes', () => {
  it('texto, botón interactivo y botón de plantilla', () => {
    const r = extraerMensajes(
      payload([
        { from: '573005550101', id: 'wamid.A', timestamp: '1796914800', type: 'text', text: { body: 'nada' } },
        {
          from: '573005550101',
          id: 'wamid.B',
          timestamp: '1796914800',
          type: 'interactive',
          interactive: { type: 'button_reply', button_reply: { id: 'respuesta_todo', title: 'Todo' } }
        },
        {
          from: '573005550101',
          id: 'wamid.C',
          timestamp: '1796914800',
          type: 'button',
          button: { payload: 'respuesta_menos', text: 'Menos' }
        }
      ])
    )
    expect(r).toEqual<MensajeEntrante[]>([
      { id: 'wamid.A', from: '573005550101', timestamp: '1796914800', texto: 'nada', botonId: null },
      { id: 'wamid.B', from: '573005550101', timestamp: '1796914800', texto: 'Todo', botonId: 'respuesta_todo' },
      { id: 'wamid.C', from: '573005550101', timestamp: '1796914800', texto: 'Menos', botonId: 'respuesta_menos' }
    ])
  })
  it('ignora tipos no soportados, estados y formas inválidas sin lanzar', () => {
    expect(extraerMensajes(null)).toEqual([])
    expect(extraerMensajes({ entry: 'x' })).toEqual([])
    expect(extraerMensajes({ entry: [{ changes: [{ value: { statuses: [{ id: 'x' }] } }] }] })).toEqual([])
    expect(
      extraerMensajes(
        payload([
          { from: '573005550101', id: 'wamid.D', timestamp: '1', type: 'image', image: { id: 'm' } },
          { from: 'no-es-numero', id: 'wamid.E', timestamp: '1', type: 'text', text: { body: 'x' } },
          { from: '573005550101', id: 'x'.repeat(300), timestamp: '1', type: 'text', text: { body: 'x' } },
          { from: '573005550101', id: 'wamid.F', timestamp: '1', type: 'text', text: { body: 5 } },
          'basura'
        ])
      )
    ).toEqual([])
  })
})

describe('fechaDeTimestamp', () => {
  it('segundos Unix → YYYY-MM-DD (UTC); inválido → la fecha de ahora', () => {
    expect(fechaDeTimestamp('1796914800', 0)).toBe('2026-12-10')
    const ahora = Date.UTC(2026, 11, 12)
    expect(fechaDeTimestamp('abc', ahora)).toBe('2026-12-12')
    expect(fechaDeTimestamp('99999999999999', ahora)).toBe('2026-12-12')
  })
})

describe('verificarFirma', () => {
  const secreto = 'app-secret'
  const cuerpo = '{"a":"ñ"}'
  it('acepta sha256=<hex hmac del cuerpo crudo>', async () => {
    const firma = `sha256=${await hmacHex(secreto, cuerpo)}`
    expect(await verificarFirma(secreto, enc(cuerpo), firma)).toBe(true)
  })
  it('rechaza firma ausente, mala, de otro cuerpo, sin prefijo o con secreto vacío', async () => {
    const hex = await hmacHex(secreto, cuerpo)
    expect(await verificarFirma(secreto, enc(cuerpo), undefined)).toBe(false)
    expect(await verificarFirma(secreto, enc(cuerpo), 'sha256=' + '0'.repeat(64))).toBe(false)
    expect(await verificarFirma(secreto, enc(cuerpo + ' '), `sha256=${hex}`)).toBe(false)
    expect(await verificarFirma(secreto, enc(cuerpo), hex)).toBe(false)
    expect(await verificarFirma('', enc(cuerpo), `sha256=${hex}`)).toBe(false)
  })
})

describe('desafioValido', () => {
  it('hasta 128 caracteres de [A-Za-z0-9_-]', () => {
    expect(desafioValido('1158201444')).toBe(true)
    expect(desafioValido('a'.repeat(128))).toBe(true)
    expect(desafioValido('a'.repeat(129))).toBe(false)
    expect(desafioValido('')).toBe(false)
    expect(desafioValido(undefined)).toBe(false)
    expect(desafioValido('<script>')).toBe(false)
  })
})

/** KV en memoria con la forma mínima que usa el servicio. */
function kvFalso() {
  const datos = new Map<string, string>()
  const puts: { key: string; ttl: number | undefined }[] = []
  return {
    datos,
    puts,
    async get(key: string) {
      return datos.get(key) ?? null
    },
    async put(key: string, value: string, opts?: { expirationTtl?: number }) {
      puts.push({ key, ttl: opts?.expirationTtl })
      datos.set(key, value)
    }
  }
}
const kvRoto = {
  get: async () => {
    throw new Error('kv caído')
  },
  put: async () => {
    throw new Error('kv caído')
  }
}

describe('deduplicación en KV', () => {
  it('marca wa:<id> con TTL de 7 días y luego lo reconoce', async () => {
    const kv = kvFalso()
    expect(await yaProcesado(kv as unknown as KVNamespace, 'wamid.A')).toBe(false)
    await marcarProcesado(kv as unknown as KVNamespace, 'wamid.A')
    expect(kv.puts).toEqual([{ key: 'wa:wamid.A', ttl: 7 * 86_400 }])
    expect(TTL_MENSAJE_S).toBe(604_800)
    expect(await yaProcesado(kv as unknown as KVNamespace, 'wamid.A')).toBe(true)
  })
  it('si KV falla, no lo da por visto y marcar no lanza', async () => {
    expect(await yaProcesado(kvRoto as unknown as KVNamespace, 'wamid.A')).toBe(false)
    await expect(marcarProcesado(kvRoto as unknown as KVNamespace, 'wamid.A')).resolves.toBeUndefined()
  })
})

describe('procesarWebhook', () => {
  const msg = (id: string, body = 'nada') => ({
    from: '573005550101',
    id,
    timestamp: '1796914800',
    type: 'text',
    text: { body }
  })

  it('el mismo id de mensaje se procesa una sola vez', async () => {
    const kv = kvFalso()
    const env = { CACHE: kv } as unknown as Env
    const procesar = vi.fn(async () => 'confirmacion' as const)
    await procesarWebhook(env, payload([msg('wamid.A'), msg('wamid.A')]), procesar)
    await procesarWebhook(env, payload([msg('wamid.A')]), procesar)
    expect(procesar).toHaveBeenCalledTimes(1)
    expect(kv.datos.has('wa:wamid.A')).toBe(true)
  })

  it('con KV caído procesa igual (un duplicado es aceptable; perder una confirmación no)', async () => {
    const env = { CACHE: kvRoto } as unknown as Env
    const procesar = vi.fn(async () => 'confirmacion' as const)
    const r = await procesarWebhook(env, payload([msg('wamid.A')]), procesar)
    expect(procesar).toHaveBeenCalledTimes(1)
    expect(r).toMatchObject({ confirmaciones: 1 })
  })

  it('si procesar falla no marca el id (el reintento de Meta lo vuelve a intentar) ni registra datos', async () => {
    const kv = kvFalso()
    const env = { CACHE: kv } as unknown as Env
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const procesar = vi.fn(async () => {
      throw new Error('fallo con 573005550101 y nada')
    })
    const r = await procesarWebhook(env, payload([msg('wamid.A')]), procesar)
    expect(r).toMatchObject({ errores: 1 })
    expect(kv.datos.has('wa:wamid.A')).toBe(false)
    const escrito = JSON.stringify([...err.mock.calls, ...log.mock.calls])
    expect(escrito).not.toContain('573005550101')
    expect(escrito).not.toContain('nada')
    expect(escrito).not.toContain('wamid.A')
    err.mockRestore()
    log.mockRestore()
  })
})

describe('enviarTexto', () => {
  const env = (WHATSAPP_PHONE_ID: string) =>
    ({ WHATSAPP_PHONE_ID, WHATSAPP_TOKEN: 'tok-envio' }) as unknown as Env

  it('POST a la Graph API con el token de envío', async () => {
    const fetcher = vi.fn(async () => Response.json({ messages: [{ id: 'wamid.OUT' }] }))
    const r = await enviarTexto(env('1234567890'), '573005550101', 'Hola', fetcher as unknown as typeof fetch)
    expect(r).toEqual({ id: 'wamid.OUT' })
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://graph.facebook.com/v21.0/1234567890/messages')
    expect(init.method).toBe('POST')
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer tok-envio')
    expect(JSON.parse(String(init.body))).toEqual({
      messaging_product: 'whatsapp',
      to: '573005550101',
      type: 'text',
      text: { body: 'Hola' }
    })
  })
  it('lanza si WHATSAPP_PHONE_ID está vacío o no es numérico, sin llamar a fetch', async () => {
    const fetcher = vi.fn()
    await expect(enviarTexto(env(''), '573005550101', 'x', fetcher as unknown as typeof fetch)).rejects.toThrow()
    await expect(enviarTexto(env('1/../x'), '573005550101', 'x', fetcher as unknown as typeof fetch)).rejects.toThrow()
    expect(fetcher).not.toHaveBeenCalled()
  })
  it('lanza con el status si la Graph API responde error, sin el cuerpo', async () => {
    const fetcher = vi.fn(async () => new Response('{"error":"secreto 573005550101"}', { status: 400 }))
    const p = enviarTexto(env('1234567890'), '573005550101', 'x', fetcher as unknown as typeof fetch)
    await expect(p).rejects.toThrow(/400/)
    await expect(
      enviarTexto(env('1234567890'), '573005550101', 'x', fetcher as unknown as typeof fetch)
    ).rejects.not.toThrow(/573005550101/)
  })
})

describe('POST /webhook/whatsapp (ruta)', async () => {
  const { Hono } = await import('hono')
  const { errorHandler } = await import('../../src/lib/errors.ts')
  const { whatsappRouter, MAX_CUERPO_WEBHOOK } = await import('../../src/routes/whatsapp.ts')
  const app = new Hono<{ Bindings: Env }>().route('/webhook/whatsapp', whatsappRouter).onError(errorHandler)
  const env = { WHATSAPP_APP_SECRET: 's' } as unknown as Env
  const post = (body: BodyInit, headers: Record<string, string> = {}) =>
    app.request('/webhook/whatsapp', { method: 'POST', body, headers }, env)

  it('el tope es 256 KB', () => {
    expect(MAX_CUERPO_WEBHOOK).toBe(256 * 1024)
  })
  it('413 por encima del tope, antes de mirar la firma', async () => {
    const r = await post(new Uint8Array(MAX_CUERPO_WEBHOOK + 1))
    expect(r.status).toBe(413)
    const r2 = await post('{}', { 'content-length': String(MAX_CUERPO_WEBHOOK + 1) })
    expect(r2.status).toBe(413)
  })
  it('401 genérico sin firma o con firma de otro secreto', async () => {
    const cuerpo = '{"entry":[]}'
    const sin = await post(cuerpo)
    expect(sin.status).toBe(401)
    expect(await sin.json()).toEqual({ error: { codigo: 'firma_invalida', mensaje: 'Firma ausente o inválida.' } })
    const otra = await post(cuerpo, { 'x-hub-signature-256': `sha256=${await hmacHex('otro', cuerpo)}` })
    expect(otra.status).toBe(401)
  })
})
