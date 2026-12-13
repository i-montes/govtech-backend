import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { leerEnv, ocultar, problemasSecretos } from '../../scripts/desplegar.ts'
import {
  leerDestino,
  leerSecretos,
  leerVarsTexto,
  migracionesPendientes,
  problemasRama,
  primerJson,
  problemasDeploy,
  secretosEnVersion,
  secretosFaltantes
} from '../../scripts/verificar-deploy.ts'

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

describe('secretos y migraciones', () => {
  it('lee cada bindings.secret() no comentado, también uno nuevo', () => {
    const src = `env: {\n  A: bindings.secret(),\n  // B: bindings.secret(),\n  C : bindings.secret( ),\n  T: bindings.text('x'),\n}`
    expect(leerSecretos(src)).toEqual(['A', 'C'])
  })
  it('el cloudflare.config.ts real declara TYPESAFE_API_KEY y el destino de producción', () => {
    const fuente = readFileSync('cloudflare.config.ts', 'utf8')
    expect(leerSecretos(fuente)).toEqual(expect.arrayContaining(['TYPESAFE_API_KEY', 'HMAC_SECRET', 'TOKEN_PEPPER']))
    const d = leerDestino(fuente)
    expect(d.worker).toBe('govtech-backend')
    expect(d.d1).toMatch(/^[0-9a-f-]{36}$/)
  })
  it('compara lo declarado con lo que tiene el worker', () => {
    expect(secretosFaltantes(['A', 'B', 'C'], ['C', 'A', 'X'])).toEqual(['B'])
    expect(migracionesPendientes(['0001_a.sql', 'meta', '0002_b.sql'], ['0001_a.sql'])).toEqual(['0002_b.sql'])
  })
  it('saca el JSON de la salida de cf aunque traiga líneas antes, después y llaves dentro de cadenas', () => {
    const salida = 'result_info: {"page":1}\n[\n  {"name": "A{"},\n  {"name": "B]"}\n]\ntexto final'
    expect(primerJson(salida)).toEqual({ page: 1 })
    expect(primerJson(salida.slice(salida.indexOf('['))) as unknown[]).toHaveLength(2)
  })
})

describe('desplegar', () => {
  it('lee un .env con comillas, export y comentarios', () => {
    expect(leerEnv('# c\nA=1\nexport B="dos"\nC=\'tres\'\r\n\nmal linea\nD=')).toEqual({ A: '1', B: 'dos', C: 'tres', D: '' })
  })
  it('nunca deja un valor de secreto en la bitácora', () => {
    expect(ocultar('token=abcdef123 y otra vez abcdef123', ['abcdef123', 'x'])).toBe('token=*** y otra vez ***')
  })
  it('no reemplaza HMAC_SECRET ni TOKEN_PEPPER si ya están, salvo que se fuerce', async () => {
    const decl = ['HMAC_SECRET', 'TOKEN_PEPPER', 'OTRO']
    const p = await problemasSecretos({ HMAC_SECRET: 'nuevo-valor', OTRO: 'v' }, decl, ['HMAC_SECRET'], false)
    expect(p).toHaveLength(1)
    expect(p[0]).toContain('HMAC_SECRET')
    expect(p[0]).not.toContain('nuevo-valor')
    expect(await problemasSecretos({ HMAC_SECRET: 'nuevo-valor' }, decl, ['HMAC_SECRET'], true)).toEqual([])
    expect(await problemasSecretos({ TOKEN_PEPPER: 'v' }, decl, [], false)).toEqual([])
  })
  it('rechaza secretos vacíos o que la configuración no declara', async () => {
    const p = await problemasSecretos({ OTRO: '', NO_DECLARADO: 'v' }, ['OTRO'], [], false)
    expect(p).toHaveLength(2)
  })
})

describe('secretosEnVersion', () => {
  it('lee los secretos de una versión en forma de lista o de mapa', () => {
    expect(secretosEnVersion({ resources: { bindings: [{ name: 'B', type: 'secret_text' }, { name: 'X', type: 'plain_text' }] } })).toEqual(['B'])
    expect(secretosEnVersion({ exports: { default: { bindings: { A: { type: 'secret_text' }, T: { type: 'plain_text', text: '' } } } } })).toEqual(['A'])
  })
})

describe('problemasRama', () => {
  const ok = { rama: 'master', cambiosSinCommit: false, head: 'abc', remoto: 'abc' }
  it('master al día y limpio: sin problemas', () => {
    expect(problemasRama(ok)).toEqual([])
  })
  it('otra rama, cambios sin commit o master desfasado: cancela', () => {
    expect(problemasRama({ ...ok, rama: 'chore/x' })[0]).toContain('chore/x')
    expect(problemasRama({ ...ok, cambiosSinCommit: true })).toHaveLength(1)
    expect(problemasRama({ ...ok, remoto: 'def' })[0]).toContain('origin/master')
    expect(problemasRama({ ...ok, remoto: null })[0]).toContain('fetch')
  })
})
