import { describe, expect, it } from 'vitest'
import { ApiError } from '../../src/lib/errors.ts'
import {
  MAX_CUERPO,
  MAX_FILAS,
  importarCuerpo,
  leerCuerpo,
  parsearCuerpo,
  revisarAntesDeArchivar,
  setAlActualizar,
  upsertFilas,
  validarFila
} from '../../src/services/importar.ts'

const sha = 'ab'.repeat(32)

describe('leerCuerpo', () => {
  const req = (body: BodyInit, headers: Record<string, string> = {}) =>
    new Request('http://x/import', { method: 'POST', body, headers })

  it('devuelve los bytes del cuerpo', async () => {
    const b = await leerCuerpo(req('id\n1'), MAX_CUERPO)
    expect(new TextDecoder().decode(b)).toBe('id\n1')
  })
  it('413 por content-length antes de leer', async () => {
    const r = req('x', { 'content-length': String(MAX_CUERPO + 1) })
    await expect(leerCuerpo(r, MAX_CUERPO)).rejects.toMatchObject({
      status: 413,
      codigo: 'cuerpo_demasiado_grande'
    })
  })
  it('413 por bytes reales aunque content-length mienta o falte', async () => {
    const grande = new Uint8Array(11)
    await expect(leerCuerpo(req(grande), 10)).rejects.toBeInstanceOf(ApiError)
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(6))
        c.enqueue(new Uint8Array(6))
        c.close()
      }
    })
    const r = new Request('http://x', { method: 'POST', body: stream, duplex: 'half' } as RequestInit)
    await expect(leerCuerpo(r, 10)).rejects.toMatchObject({ status: 413 })
  })
  it('el MAX_CUERPO es 5 MB', () => {
    expect(MAX_CUERPO).toBe(5 * 1024 * 1024)
  })
})

describe('parsearCuerpo', () => {
  const enc = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer
  it('CSV con text/csv (con charset)', () => {
    const r = parsearCuerpo('text/csv; charset=utf-8', enc('id,nombre\n1,Uno'))
    expect(r).toMatchObject({ ext: 'csv', filas: [{ id: '1', nombre: 'Uno' }], errores: [] })
  })
  it('JSON: arreglo de objetos', () => {
    const r = parsearCuerpo('application/json', enc('[{"id":"1"}]'))
    expect(r).toMatchObject({ ext: 'json', filas: [{ id: '1' }], errores: [] })
  })
  it('400 si el JSON no es un arreglo de objetos o no parsea', () => {
    for (const t of ['{"id":1}', '[1]', '[null]', '[[]]', '{', ''])
      expect(() => parsearCuerpo('application/json', enc(t))).toThrow(
        expect.objectContaining({ status: 400, codigo: 'solicitud_invalida' })
      )
  })
  it('400 con CSV mal formado', () => {
    expect(() => parsearCuerpo('text/csv', enc('id\n"x'))).toThrow(
      expect.objectContaining({ status: 400, codigo: 'solicitud_invalida' })
    )
  })
  it('415 con otro content-type', () => {
    expect(() => parsearCuerpo('text/plain', enc('x'))).toThrow(
      expect.objectContaining({ status: 415 })
    )
    expect(() => parsearCuerpo(undefined, enc('x'))).toThrow(expect.objectContaining({ status: 415 }))
  })
})

describe('validarFila', () => {
  it('entidades: snake_case → columnas Drizzle; celdas vacías se omiten', () => {
    const r = validarFila('entidades', { id: 'e1', nombre: 'E', tipo: 'alcaldia', nit: '' }, 'f')
    expect(r).toEqual({ ok: true, pk: 'e1', valores: { id: 'e1', nombre: 'E', tipo: 'alcaldia' } })
  })
  it('entidades: tipo fuera del catálogo y columna desconocida son errores', () => {
    expect(validarFila('entidades', { id: 'e', nombre: 'E', tipo: 'x' }, 'f').ok).toBe(false)
    const r = validarFila('entidades', { id: 'e', nombre: 'E', tipo: 'alcaldia', nitt: '1' }, 'f')
    expect(r).toMatchObject({ ok: false, mensaje: 'columnas desconocidas' })
  })
  it('programas: números desde texto y fuente_id por defecto', () => {
    const r = validarFila(
      'programas',
      { id: 'p', nombre: 'P', monto_anunciado: '1500.5', incluye_informales: '1' },
      'fuente_x'
    )
    expect(r).toEqual({
      ok: true,
      pk: 'p',
      valores: { id: 'p', nombre: 'P', montoAnunciado: 1500.5, incluyeInformales: 1, fuenteId: 'fuente_x' }
    })
    expect(validarFila('programas', { id: 'p', nombre: 'P', monto_anunciado: 'mil' }, 'f').ok).toBe(false)
  })
  it('ayudas: id_protegido debe ser hex de 64', () => {
    const base = { id: 'a', entidad_id: 'e', fuente: 'csv' }
    expect(validarFila('ayudas', { ...base, id_protegido: sha }, 'f').ok).toBe(true)
    for (const id of ['1234567890', sha.toUpperCase(), sha + '0'])
      expect(validarFila('ayudas', { ...base, id_protegido: id }, 'f')).toMatchObject({
        ok: false,
        mensaje: expect.stringContaining('id_protegido')
      })
  })
  describe('ayudas: individual vs agregada (como entregaSchema)', () => {
    const base = { id: 'a', entidad_id: 'e', fuente: 'csv' }
    it('individual (es_agregada omitida o 0) exige id_protegido', () => {
      for (const fila of [base, { ...base, es_agregada: '0' }, { ...base, id_protegido: null }])
        expect(validarFila('ayudas', fila, 'f')).toMatchObject({
          ok: false,
          mensaje: expect.stringContaining('id_protegido')
        })
      expect(validarFila('ayudas', { ...base, es_agregada: 0, id_protegido: sha }, 'f').ok).toBe(true)
    })
    it('individual no admite n_beneficiarios', () => {
      expect(validarFila('ayudas', { ...base, id_protegido: sha, n_beneficiarios: '3' }, 'f')).toMatchObject({
        ok: false,
        mensaje: expect.stringContaining('n_beneficiarios')
      })
    })
    it('agregada exige n_beneficiarios >= 1 y no admite id_protegido', () => {
      const agr = { ...base, es_agregada: '1' }
      expect(validarFila('ayudas', { ...agr, n_beneficiarios: '12' }, 'f').ok).toBe(true)
      for (const n of [undefined, '0'])
        expect(validarFila('ayudas', { ...agr, n_beneficiarios: n }, 'f')).toMatchObject({
          ok: false,
          mensaje: expect.stringContaining('n_beneficiarios')
        })
      expect(validarFila('ayudas', { ...agr, n_beneficiarios: 12, id_protegido: sha }, 'f')).toMatchObject({
        ok: false,
        mensaje: expect.stringContaining('id_protegido')
      })
    })
    it('el mensaje nunca repite valores', () => {
      const r = validarFila('ayudas', { ...base, es_agregada: 1, n_beneficiarios: 7, id_protegido: sha }, 'f')
      expect(JSON.stringify(r)).not.toContain(sha)
    })
  })
  it('contratos: PK id_contrato', () => {
    const r = validarFila('contratos', { id_contrato: 'c', origen: 'palabra_clave', valor: 10 }, 'f')
    expect(r).toEqual({
      ok: true,
      pk: 'c',
      valores: { idContrato: 'c', origen: 'palabra_clave', valor: 10, fuenteId: 'f' }
    })
  })
  it('falta un campo obligatorio', () => {
    expect(validarFila('entidades', { id: 'e', tipo: 'alcaldia' }, 'f')).toMatchObject({
      ok: false,
      mensaje: expect.stringContaining('nombre')
    })
  })
})

describe('parsearCuerpo: columnas', () => {
  const enc = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer
  it('CSV: el encabezado; JSON: la unión de llaves', () => {
    expect(parsearCuerpo('text/csv', enc('id, Nombre \n1,x')).columnas).toEqual(['id', 'Nombre'])
    expect(parsearCuerpo('application/json', enc('[{"id":1},{"id":2,"cedula":"x"}]')).columnas).toEqual([
      'id',
      'cedula'
    ])
  })
})

describe('parsearCuerpo: formato_invalido', () => {
  const enc = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer
  it('rechaza valores anidados (objetos o arreglos) en JSON', () => {
    for (const t of ['[{"id":"a","meta":{"cedula":"1"}}]', '[{"id":"a","x":[1]}]'])
      expect(() => parsearCuerpo('application/json', enc(t))).toThrow(
        expect.objectContaining({ status: 400, codigo: 'formato_invalido' })
      )
    expect(() => parsearCuerpo('application/json', enc('[{"id":"a","monto":null}]'))).not.toThrow()
  })
})

describe('revisarAntesDeArchivar', () => {
  const filas = (n: number) => Array.from({ length: n }, (_, i) => ({ id: String(i) }))
  const pii = ['documento', 'cedula', 'nombre', 'telefono', 'nombre_normalizado', 'telefono_hash']

  const err = (tipo: 'entidades' | 'programas' | 'ayudas' | 'contratos', cols: string[]) => {
    try {
      revisarAntesDeArchivar(tipo, cols, filas(1))
    } catch (e) {
      return e as { status: number; codigo: string; mensaje: string }
    }
    throw new Error('no lanzó')
  }

  it('400 columnas_prohibidas en cualquier tipo, sin distinguir mayúsculas ni espacios, sin nombrarlas', () => {
    for (const tipo of ['entidades', 'programas', 'ayudas', 'contratos'] as const)
      for (const col of pii.filter((c) => !(c === 'nombre' && (tipo === 'entidades' || tipo === 'programas'))))
        for (const variante of [col, col.toUpperCase(), ` ${col} `]) {
          const e = err(tipo, ['id', variante])
          expect(e).toMatchObject({ status: 400, codigo: 'columnas_prohibidas' })
          expect(e.mensaje).toContain('1 columnas contienen datos personales')
          expect(e.mensaje.toLowerCase()).not.toContain(col)
        }
  })
  it('columnas_prohibidas da el conteo, con acentos normalizados', () => {
    const e = err('ayudas', ['id', 'Cédula', ' TELÉFONO '])
    expect(e.codigo).toBe('columnas_prohibidas')
    expect(e.mensaje).toContain('2 columnas contienen datos personales')
    for (const v of ['cedula', 'cédula', 'telefono', 'teléfono']) expect(e.mensaje.toLowerCase()).not.toContain(v)
  })
  it('allowlist: cualquier columna fuera de la tabla es 400 columnas_desconocidas', () => {
    for (const col of ['nombres', 'apellidos', 'celular', 'documento_identidad', 'cc', 'número_documento'])
      expect(err('ayudas', ['id', col])).toMatchObject({ status: 400, codigo: 'columnas_desconocidas' })
    expect(err('ayudas', ['id', 'teléfono']).codigo).toBe('columnas_prohibidas')
  })
  it('columnas_desconocidas nunca repite los nombres: conteo y columnas permitidas del tipo', () => {
    const e1 = err('ayudas', ['1234567890', 'Juan Pérez', '3001234567'])
    expect(e1.codigo).toBe('columnas_desconocidas')
    for (const v of ['1234567890', 'Juan', 'Pérez', '3001234567']) expect(e1.mensaje).not.toContain(v)
    expect(e1.mensaje).toMatch(/^3 columnas no reconocidas\. Columnas permitidas para ayudas: id, id_protegido, entidad_id, /)
    const e2 = err('entidades', ['id', 'nitt', 'juan', 'perez'])
    expect(e2.mensaje).toBe(
      '3 columnas no reconocidas. Columnas permitidas para entidades: id, nombre, tipo, nit, municipio, departamento, orden.'
    )
  })
  it('nombre es válido en entidades y programas, no en ayudas ni contratos', () => {
    expect(() => revisarAntesDeArchivar('entidades', ['id', 'nombre'], filas(1))).not.toThrow()
    expect(() => revisarAntesDeArchivar('programas', ['id', 'nombre'], filas(1))).not.toThrow()
    // Solo coincide exacto: `Nombre` en programas es desconocida, no prohibida.
    expect(() => revisarAntesDeArchivar('programas', ['id', 'Nombre'], filas(1))).toThrow(
      expect.objectContaining({ codigo: 'columnas_desconocidas' })
    )
    expect(() => revisarAntesDeArchivar('ayudas', ['id', 'nombre'], filas(1))).toThrow(
      expect.objectContaining({ codigo: 'columnas_prohibidas' })
    )
    expect(() => revisarAntesDeArchivar('contratos', ['nombre'], filas(1))).toThrow(
      expect.objectContaining({ codigo: 'columnas_prohibidas' })
    )
  })
  it('413 demasiadas_filas con más de 500 filas de datos', () => {
    expect(MAX_FILAS).toBe(500)
    expect(() => revisarAntesDeArchivar('entidades', ['id'], filas(500))).not.toThrow()
    expect(() => revisarAntesDeArchivar('entidades', ['id'], [...filas(500), null])).toThrow(
      expect.objectContaining({
        status: 413,
        codigo: 'demasiadas_filas',
        mensaje: expect.stringMatching(/máximo es 500.*Divide/)
      })
    )
  })
})

describe('importarCuerpo: las guardas van antes de archivar', () => {
  const enc = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer
  const envEspia = () => {
    const llamadas: string[] = []
    const prohibido = (nombre: string) =>
      new Proxy({}, {
        get(_t, prop) {
          llamadas.push(`${nombre}.${String(prop)}`)
          throw new Error(`no debía tocar ${nombre}`)
        }
      })
    return { env: { ARCHIVOS: prohibido('ARCHIVOS'), DB: prohibido('DB') } as unknown as Env, llamadas }
  }

  it('con columnas prohibidas no toca R2 ni D1', async () => {
    const { env, llamadas } = envEspia()
    await expect(
      importarCuerpo(env, {
        tipo: 'ayudas',
        fuenteId: 'f',
        contentType: 'text/csv',
        cuerpo: enc('id,entidad_id,fuente,documento\na1,e,csv,1234567890\n')
      })
    ).rejects.toMatchObject({ status: 400, codigo: 'columnas_prohibidas' })
    expect(llamadas).toEqual([])
  })
  const rechazos: [string, string, string, string, number, string][] = [
    ['cédula', 'ayudas', 'text/csv', 'id,entidad_id,fuente,cédula\na1,e,csv,1234567890\n', 400, 'columnas_prohibidas'],
    ['celular', 'ayudas', 'text/csv', 'id,entidad_id,fuente,celular\na1,e,csv,3001234567\n', 400, 'columnas_desconocidas'],
    ['JSON anidado', 'ayudas', 'application/json', '[{"id":"a1","entidad_id":"e","fuente":"csv","meta":{"cedula":"1234567890"}}]', 400, 'formato_invalido'],
    ['CSV sin encabezado', 'ayudas', 'text/csv', '1234567890,Juan Pérez,3001234567\n', 400, 'columnas_desconocidas']
  ]
  for (const [caso, tipo, contentType, cuerpo, status, codigo] of rechazos) {
    it(`${caso}: ${status} ${codigo} sin tocar R2 ni D1 y sin repetir valores`, async () => {
      const { env, llamadas } = envEspia()
      const err = await importarCuerpo(env, {
        tipo: tipo as 'ayudas',
        fuenteId: 'f',
        contentType,
        cuerpo: enc(cuerpo)
      }).catch((e: unknown) => e)
      expect(err).toMatchObject({ status, codigo })
      expect(JSON.stringify(err)).not.toContain('1234567890')
      expect((err as { mensaje: string }).mensaje).not.toContain('1234567890')
      expect(llamadas).toEqual([])
    })
  }
  it('con más de 500 filas no toca R2 ni D1', async () => {
    const { env, llamadas } = envEspia()
    const csv = 'id,nombre,tipo\n' + Array.from({ length: 501 }, (_, i) => `e${i},E,alcaldia`).join('\n')
    await expect(
      importarCuerpo(env, { tipo: 'entidades', fuenteId: 'f', contentType: 'text/csv', cuerpo: enc(csv) })
    ).rejects.toMatchObject({ status: 413, codigo: 'demasiadas_filas' })
    expect(llamadas).toEqual([])
  })
})

describe('setAlActualizar: el upsert nunca pisa campos protegidos de ayudas', () => {
  it('ayudas: sin pk, estado, id_protegido, es_agregada ni n_beneficiarios', () => {
    const valores = {
      id: 'a',
      idProtegido: sha,
      entidadId: 'e',
      monto: 10,
      fuente: 'csv',
      estado: 'reportada',
      esAgregada: 0,
      nBeneficiarios: 3,
      fuenteId: 'f'
    }
    expect(setAlActualizar('ayudas', valores)).toEqual({
      entidadId: 'e',
      monto: 10,
      fuente: 'csv',
      fuenteId: 'f'
    })
  })
  it('otros tipos: todo menos la pk', () => {
    expect(setAlActualizar('entidades', { id: 'e', nombre: 'E', tipo: 'alcaldia' })).toEqual({
      nombre: 'E',
      tipo: 'alcaldia'
    })
    expect(setAlActualizar('contratos', { idContrato: 'c', estado: 'x', origen: 'o' })).toEqual({
      estado: 'x',
      origen: 'o'
    })
  })
  it('upsertFilas usa ese set: el SQL de ayudas no actualiza los campos protegidos', async () => {
    const sqls: string[] = []
    const stmt = (q: string) => ({
      bind: () => stmt(q),
      all: async () => ({ results: [] }),
      raw: async () => [],
      run: async () => ({ success: true, meta: {}, results: [] }),
      first: async () => null,
      q
    })
    const DB = {
      prepare: (q: string) => {
        sqls.push(q)
        return stmt(q)
      },
      batch: async (s: unknown[]) => s.map(() => ({ success: true, meta: {}, results: [] }))
    }
    const env = { DB } as unknown as Env
    const r = await upsertFilas(
      env,
      'ayudas',
      [{ id: 'a1', entidad_id: 'e', fuente: 'csv', id_protegido: sha, estado: 'verificada' }],
      [],
      'f'
    )
    expect(r.errores).toEqual([])
    const upsert = sqls.find((q) => /on conflict/i.test(q))!
    const set = upsert.slice(upsert.toLowerCase().indexOf('do update set'))
    for (const col of ['"estado"', '"id_protegido"', '"es_agregada"', '"n_beneficiarios"', '"id"'])
      expect(set).not.toContain(` ${col} =`)
    expect(set).toContain('"entidad_id" =')
  })
})
