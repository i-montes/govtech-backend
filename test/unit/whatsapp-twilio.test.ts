import { describe, expect, it, vi } from 'vitest'
import { cifrar, descifrar } from '../../src/lib/cifrado.ts'
import { fechaLarga, pesos, variablesPlantilla } from '../../src/services/avisos.ts'
import { enFranjaProhibida, GRACIA_MS, momentoPermitido, proximoAviso } from '../../src/services/horario-envio.ts'
import { destinoWhatsApp, enviarPlantilla, enviarTexto, urlEstado, type TwilioEnv } from '../../src/services/twilio.ts'
import { autorizado, leerEntrante } from '../../src/services/whatsapp-twilio.ts'

/** Instante de Colombia (UTC−5) como epoch ms. */
const co = (fechaHora: string) => Date.parse(`${fechaHora}:00-05:00`)
const iso = (ms: number) => new Date(ms).toISOString()

describe('horario de envío: nunca entre 9 p. m. y 5 a. m. de Colombia', () => {
  const temprano = co('2026-12-13T08:00')
  it('de día no cambia nada', () => {
    expect(momentoPermitido(co('2026-12-13T14:30'), temprano)).toBe(co('2026-12-13T14:30'))
    expect(enFranjaProhibida(co('2026-12-13T21:00'))).toBe(false)
    expect(enFranjaProhibida(co('2026-12-13T05:00'))).toBe(false)
  })
  it('10 p. m. → 9 p. m. (el borde más cercano) y 4 a. m. → 5 a. m.', () => {
    expect(iso(momentoPermitido(co('2026-12-13T22:00'), temprano))).toBe(iso(co('2026-12-13T21:00')))
    expect(iso(momentoPermitido(co('2026-12-14T04:00'), temprano))).toBe(iso(co('2026-12-14T05:00')))
  })
  it('si el borde de las 9 p. m. ya pasó, sale a las 5 a. m.', () => {
    const ahora = co('2026-12-13T22:30')
    expect(iso(momentoPermitido(ahora, ahora))).toBe(iso(co('2026-12-14T05:00')))
  })
  it('a la 1 a. m. (empate) va a las 9 p. m. de la noche anterior si todavía no pasó', () => {
    expect(iso(momentoPermitido(co('2026-12-14T01:00'), temprano))).toBe(iso(co('2026-12-13T21:00')))
  })
  it('cada 24 h desde el aviso anterior: un aviso corrido a las 9 p. m. sigue a las 9 p. m.', () => {
    const aviso = co('2026-12-13T21:00')
    expect(iso(proximoAviso(aviso, aviso))).toBe(iso(co('2026-12-14T21:00')))
    const tarde = co('2026-12-13T15:20')
    expect(iso(proximoAviso(tarde, tarde))).toBe(iso(co('2026-12-14T15:20')))
  })
  it('la gracia del cron deja salir lo de las 9:00 p. m. hasta las 9:10 p. m.', () => {
    expect(enFranjaProhibida(co('2026-12-13T21:05'))).toBe(true)
    expect(enFranjaProhibida(co('2026-12-13T21:05'), GRACIA_MS)).toBe(false)
    expect(enFranjaProhibida(co('2026-12-13T21:15'), GRACIA_MS)).toBe(true)
  })
})

describe('teléfono cifrado', () => {
  const clave = btoa('x'.repeat(32))
  it('ida y vuelta, y cada cifrado es distinto', async () => {
    const a = await cifrar(clave, '573005550201')
    const b = await cifrar(clave, '573005550201')
    expect(a).not.toBe(b)
    expect(a.startsWith('v1:')).toBe(true)
    expect(a).not.toContain('5550201')
    expect(await descifrar(clave, a)).toBe('573005550201')
  })
  it('con otra clave no se lee, y la clave debe ser de 32 bytes', async () => {
    const a = await cifrar(clave, '573005550201')
    await expect(descifrar(btoa('y'.repeat(32)), a)).rejects.toThrow()
    await expect(cifrar(btoa('corta'), '1')).rejects.toThrow('32 bytes')
  })
})

describe('envío por Twilio', () => {
  const env: TwilioEnv = {
    TWILIO_ACCOUNT_SID: 'AC00000000000000000000000000000000',
    TWILIO_API_KEY_SID: 'SK00000000000000000000000000000000',
    TWILIO_API_KEY_SECRET: 'secreto-de-prueba',
    TWILIO_WHATSAPP_FROM: 'whatsapp:+18555077533',
    TWILIO_WEBHOOK_CLAVE: 'clave-webhook',
    BASE_URL: 'https://veridia.example'
  }
  it('arma la petición de plantilla con la API Key, el remitente y el webhook de estado', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ sid: 'SM123' }), { status: 201 }))
    const r = await enviarPlantilla(env, '+57 300 555 0201', 'HX' + 'a'.repeat(32), { '1': 'Alcaldía', '2': '$400.000' }, fetcher)
    expect(r).toEqual({ sid: 'SM123', simulado: false })
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://api.twilio.com/2010-04-01/Accounts/AC00000000000000000000000000000000/Messages.json')
    expect((init.headers as Record<string, string>).authorization).toBe(`Basic ${btoa(`${env.TWILIO_API_KEY_SID}:${env.TWILIO_API_KEY_SECRET}`)}`)
    const f = init.body as URLSearchParams
    expect(f.get('To')).toBe('whatsapp:+573005550201')
    expect(f.get('From')).toBe('whatsapp:+18555077533')
    expect(JSON.parse(f.get('ContentVariables')!)).toEqual({ '1': 'Alcaldía', '2': '$400.000' })
    expect(f.get('StatusCallback')).toBe('https://twilio:clave-webhook@veridia.example/webhook/twilio/estado')
  })
  it('un error de Twilio lanza con el status y el código, sin el teléfono', async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ code: 63016 }), { status: 400 }))
    await expect(enviarTexto(env, '573005550201', 'hola', fetcher)).rejects.toThrow('twilio: respondió 400 (código 63016)')
  })
  it('sin API Key no sale nada (modo simulado)', async () => {
    const fetcher = vi.fn()
    const r = await enviarTexto({ ...env, TWILIO_API_KEY_SID: '' }, '573005550201', 'hola', fetcher as unknown as typeof fetch)
    expect(r.simulado).toBe(true)
    expect(r.sid).toMatch(/^SIMULADO-/)
    expect(fetcher).not.toHaveBeenCalled()
  })
  it('valida el destino y no pone webhook de estado sin https', () => {
    expect(() => destinoWhatsApp('123')).toThrow()
    expect(urlEstado({ ...env, BASE_URL: 'http://localhost:5173' })).toBeNull()
  })
})

describe('webhook de Twilio', () => {
  it('exige Basic twilio:<clave>', () => {
    expect(autorizado('k', `Basic ${btoa('twilio:k')}`)).toBe(true)
    expect(autorizado('k', `Basic ${btoa('twilio:otra')}`)).toBe(false)
    expect(autorizado('k', undefined)).toBe(false)
    expect(autorizado('', `Basic ${btoa('twilio:')}`)).toBe(false)
    expect(autorizado('k', 'Basic %%%')).toBe(false)
  })
  it('lee el formulario de WhatsApp y descarta lo que no lo es', () => {
    const f = new URLSearchParams({ MessageSid: 'SM0123456789abcdef', From: 'whatsapp:+573005550201', Body: 'Recibí todo', ButtonPayload: 'respuesta_todo' })
    expect(leerEntrante(f)).toEqual({ sid: 'SM0123456789abcdef', telefono: '573005550201', texto: 'Recibí todo', boton: 'respuesta_todo', respondeA: null, media: null })
    f.set('OriginalRepliedMessageSid', 'SMaaaaaaaaaaaaaaaa')
    expect(leerEntrante(f)?.respondeA).toBe('SMaaaaaaaaaaaaaaaa')
    expect(leerEntrante(new URLSearchParams({ MessageSid: 'SM0123456789abcdef', From: '+573005550201' }))).toBeNull()
    // quien usa nombre de usuario de WhatsApp llega con su BSUID en vez del número
    expect(leerEntrante(new URLSearchParams({ MessageSid: 'SM0123456789abcdef', From: 'whatsapp:CO.1033323042aB9', Body: 'Hola' }))?.telefono)
      .toBe('CO.1033323042aB9')
    expect(leerEntrante(new URLSearchParams({ MessageSid: 'SM0123456789abcdef', From: 'xxxxxxxxxCO.1033323042' }))).toBeNull()
  })
})

describe('textos de las plantillas', () => {
  it('pesos y fecha en español', () => {
    expect(pesos(1050543)).toBe('$1.050.543')
    expect(fechaLarga('2026-09-05')).toBe('5 de septiembre de 2026')
    expect(fechaLarga(null)).toBe('fecha sin registrar')
  })
  it('variables en el orden de cada plantilla', () => {
    const a = { entidad: 'Alcaldía de Cali', monto: 400000, fecha: '2026-12-13', programa: 'Arriendo' }
    expect(variablesPlantilla('pago_registrado', a)).toEqual({ '1': 'Alcaldía de Cali', '2': '$400.000', '3': '13 de diciembre de 2026', '4': 'Arriendo' })
    expect(variablesPlantilla('recordatorio', a)).toEqual({ '1': '$400.000', '2': '13 de diciembre de 2026' })
  })
})
