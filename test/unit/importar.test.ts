import { describe, expect, it } from 'vitest'
import { ApiError } from '../../src/lib/errors.ts'
import {
  MAX_CUERPO,
  leerCuerpo,
  parsearCuerpo,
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
    expect(r).toMatchObject({ ok: false, mensaje: expect.stringContaining('nitt') })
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
    expect(validarFila('ayudas', base, 'f').ok).toBe(true)
    for (const id of ['1234567890', sha.toUpperCase(), sha + '0'])
      expect(validarFila('ayudas', { ...base, id_protegido: id }, 'f')).toMatchObject({
        ok: false,
        mensaje: expect.stringContaining('id_protegido')
      })
  })
  it('ayudas: rechaza columnas con PII en claro', () => {
    const base = { id: 'a', entidad_id: 'e', fuente: 'csv' }
    for (const col of ['documento', 'cedula', 'nombre', 'telefono', 'nombre_normalizado', 'telefono_hash']) {
      const r = validarFila('ayudas', { ...base, [col]: '' }, 'f')
      expect(r).toMatchObject({ ok: false, mensaje: expect.stringContaining(col) })
    }
  })
  it('contratos y entidades tampoco aceptan documento ni cedula', () => {
    const r = validarFila('contratos', { id_contrato: 'c', origen: 'x', cedula: '1' }, 'f')
    expect(r).toMatchObject({ ok: false, mensaje: expect.stringContaining('cedula') })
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
