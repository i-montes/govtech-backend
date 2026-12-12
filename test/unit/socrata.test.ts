import { describe, expect, it } from 'vitest'
import fila from '../fixtures/secop-contrato.json' with { type: 'json' }
import {
  SECOP_URL,
  consultaContratos,
  mapearContrato,
  traerContratos,
  type ContratoSecop
} from '../../src/services/socrata.ts'

describe('mapearContrato', () => {
  it('mapea los campos de SECOP II (jbjy-vk9h) a las columnas de contratos', () => {
    const c = mapearContrato(fila as ContratoSecop)
    expect(c).toEqual({
      idContrato: 'CO1.PCCNTR.9100001',
      referencia: '4151.010.26.1.0999-2026',
      proceso: 'CO1.BDOS.9100001',
      contratista: 'PROVEEDOR SINTÉTICO SAS',
      documentoContratista: '900000001',
      tipoContrato: 'Prestación de servicios',
      modalidad: 'Contratación directa',
      objeto: 'Prestar servicios de apoyo a la gestión para la atención de damnificados (sintético)',
      valor: 35000000,
      valorFacturado: 11666667,
      valorPagado: 11666667,
      fechaFirma: '2026-09-15',
      fechaInicio: '2026-09-16',
      fechaFin: '2026-12-31',
      estado: 'En ejecución',
      municipio: 'Cali',
      departamento: 'Valle del Cauca',
      urlProceso:
        'https://community.secop.gov.co/Public/Tendering/OpportunityDetail/Index?noticeUID=CO1.NTC.9100001',
      origen: 'palabra_clave'
    })
    expect(typeof c.valor).toBe('number')
  })
  it('acepta urlproceso como texto y deja en null números y fechas ausentes o inválidos', () => {
    const c = mapearContrato({
      id_contrato: 'CO1.PCCNTR.1',
      urlproceso: 'https://example.org/p',
      valor_del_contrato: 'no-numero',
      valor_pagado: ''
    })
    expect(c.idContrato).toBe('CO1.PCCNTR.1')
    expect(c.urlProceso).toBe('https://example.org/p')
    expect(c.valor).toBeNull()
    expect(c.valorPagado).toBeNull()
    expect(c.valorFacturado).toBeNull()
    expect(c.fechaFirma).toBeNull()
    expect(c.origen).toBe('palabra_clave')
  })
  it('exige id_contrato', () => {
    expect(() => mapearContrato({} as ContratoSecop)).toThrow()
  })
})

describe('consultaContratos (SoQL)', () => {
  const params = (u: URL) => Object.fromEntries(u.searchParams)

  it('arma $where, $limit, $offset y $order con valores por defecto', () => {
    const u = consultaContratos({ desde: '2026-01-01' })
    expect(`${u.origin}${u.pathname}`).toBe(SECOP_URL)
    expect(SECOP_URL).toBe('https://www.datos.gov.co/resource/jbjy-vk9h.json')
    expect(params(u)).toEqual({
      $where: "fecha_de_firma >= '2026-01-01'",
      $limit: '1000',
      $offset: '0',
      $order: 'id_contrato'
    })
  })
  it('filtra por municipio y escapa comillas simples', () => {
    const u = consultaContratos({ desde: '2026-01-01', municipio: "Cali' OR '1'='1", limite: 50000, offset: 200 })
    expect(params(u)).toMatchObject({
      $where: "fecha_de_firma >= '2026-01-01' AND ciudad = 'Cali'' OR ''1''=''1'",
      $limit: '50000',
      $offset: '200'
    })
  })
  it('valida desde como YYYY-MM-DD y los límites', () => {
    for (const desde of ['2026-1-01', '2026-13-01', '2026-02-30', "2026-01-01' OR 1=1", ''])
      expect(() => consultaContratos({ desde })).toThrow(RangeError)
    for (const limite of [0, 50001, 1.5, -1])
      expect(() => consultaContratos({ desde: '2026-01-01', limite })).toThrow(RangeError)
    for (const offset of [-1, 0.5])
      expect(() => consultaContratos({ desde: '2026-01-01', offset })).toThrow(RangeError)
  })
})

describe('traerContratos', () => {
  it('usa el fetcher inyectado y devuelve las filas', async () => {
    const urls: string[] = []
    const fetcher = (async (input: RequestInfo | URL) => {
      urls.push(String(input))
      return Response.json([fila])
    }) as typeof fetch
    const r = await traerContratos({ desde: '2026-09-01', municipio: 'Cali', limite: 10 }, fetcher)
    expect(r).toEqual([fila])
    expect(urls).toHaveLength(1)
    const u = new URL(urls[0]!)
    expect(u.searchParams.get('$where')).toBe("fecha_de_firma >= '2026-09-01' AND ciudad = 'Cali'")
    expect(u.searchParams.get('$limit')).toBe('10')
  })
  it('lanza si datos.gov.co responde con error o sin un arreglo', async () => {
    const err = (async () => new Response('x', { status: 503 })) as unknown as typeof fetch
    await expect(traerContratos({ desde: '2026-09-01' }, err)).rejects.toThrow(/503/)
    const obj = (async () => Response.json({ a: 1 })) as unknown as typeof fetch
    await expect(traerContratos({ desde: '2026-09-01' }, obj)).rejects.toThrow()
  })
})
