import { describe, expect, it } from 'vitest'
import { modoCorreo } from '../../src/services/correo.ts'

const env = (BASE_URL: string, CORREO_REMITENTE: string) => ({ BASE_URL, CORREO_REMITENTE })

describe('modoCorreo', () => {
  it('URL local → log (con o sin remitente)', () => {
    expect(modoCorreo(env('http://localhost:5173', 'no-responder@veridia.example'))).toBe('log')
    expect(modoCorreo(env('http://localhost:5173', ''))).toBe('log')
    expect(modoCorreo(env('http://127.0.0.1:8787', 'a@b.example'))).toBe('log')
    expect(modoCorreo(env('http://[::1]:8787', 'a@b.example'))).toBe('log')
  })
  it('URL real + remitente → enviar', () => {
    expect(modoCorreo(env('https://api.veridia.example', 'no-responder@veridia.example'))).toBe(
      'enviar'
    )
  })
  it('URL real + remitente vacío → error', () => {
    expect(modoCorreo(env('https://api.veridia.example', ''))).toBe('error')
    expect(modoCorreo(env('https://api.veridia.example', '   '))).toBe('error')
  })
  it('URL que no se puede interpretar → error', () => {
    expect(modoCorreo(env('no es url', 'no-responder@veridia.example'))).toBe('error')
    expect(modoCorreo(env('', ''))).toBe('error')
  })
  it('un host que solo parece local → enviar, nunca log', () => {
    expect(modoCorreo(env('https://localhost.evil.example', 'a@b.example'))).toBe('enviar')
    expect(modoCorreo(env('https://app.localhost', 'a@b.example'))).toBe('enviar')
  })
})
