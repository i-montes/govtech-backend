import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { leerVarsTexto, problemasDeploy } from '../../scripts/verificar-deploy.ts'

describe('leerVarsTexto', () => {
  it('lee los bindings.text con comillas simples, dobles o invertidas', () => {
    const src = `env: {
      DB: bindings.d1(),
      A: bindings.text('uno'),
      B : bindings.text( "dos" ),
      C: bindings.text(\`tres\`),
      VACIA: bindings.text(''),
      S: bindings.secret(),
    }`
    expect(leerVarsTexto(src)).toEqual({ A: 'uno', B: 'dos', C: 'tres', VACIA: '' })
  })
  it('ignora líneas comentadas', () => {
    expect(leerVarsTexto(`// X: bindings.text('no')\n  Y: bindings.text('si')`)).toEqual({ Y: 'si' })
  })
  it('lee el cloudflare.config.ts real', () => {
    const v = leerVarsTexto(readFileSync('cloudflare.config.ts', 'utf8'))
    expect(Object.keys(v)).toEqual(expect.arrayContaining(['BASE_URL', 'CORREO_REMITENTE']))
  })
})

describe('problemasDeploy', () => {
  const ok = { BASE_URL: 'https://veridia.gov.co', CORREO_REMITENTE: 'no-responder@veridia.gov.co' }

  it('sin problemas con https público y remitente', () => {
    expect(problemasDeploy(ok)).toEqual([])
  })
  it('BASE_URL no https', () => {
    expect(problemasDeploy({ ...ok, BASE_URL: 'http://veridia.gov.co' })).toEqual([
      expect.stringContaining('https:')
    ])
  })
  it('BASE_URL local (localhost, 127.0.0.1, ::1), también con https o subdominio', () => {
    for (const u of [
      'http://localhost:5173',
      'https://localhost',
      'https://api.localhost',
      'https://127.0.0.1:8787',
      'https://[::1]:8787',
      'https://LOCALHOST.'
    ])
      expect(problemasDeploy({ ...ok, BASE_URL: u }).join('\n')).toMatch(/local/)
  })
  it('BASE_URL ausente o que no es URL', () => {
    expect(problemasDeploy({ CORREO_REMITENTE: 'a@b.co' })).toHaveLength(1)
    expect(problemasDeploy({ ...ok, BASE_URL: 'veridia.gov.co' })).toHaveLength(1)
  })
  it('CORREO_REMITENTE vacío o ausente', () => {
    expect(problemasDeploy({ ...ok, CORREO_REMITENTE: '  ' })).toEqual([
      expect.stringContaining('CORREO_REMITENTE')
    ])
    expect(problemasDeploy({ BASE_URL: ok.BASE_URL })).toHaveLength(1)
  })
  it('acumula los dos problemas', () => {
    expect(problemasDeploy({ BASE_URL: 'http://localhost:5173', CORREO_REMITENTE: '' })).toHaveLength(2)
  })
})
