import { getTableConfig } from 'drizzle-orm/sqlite-core'
import { describe, expect, it } from 'vitest'
import * as schema from '../../src/db/schema.ts'

describe('esquema Drizzle', () => {
  it('exporta las tablas de la API', () => {
    expect(schema.apiTokens).toBeDefined()
    expect(schema.apiConsumidores).toBeDefined()
    expect(schema.reportesCiudadanos).toBeDefined()
  })

  it('apiTokens.hash es notNull', () => {
    expect(schema.apiTokens.hash.notNull).toBe(true)
  })

  it('exporta una tabla por cada tabla del esquema original', () => {
    const nombres = [
      'fuentes', 'entidades', 'programas', 'beneficiarios', 'unidades_productivas',
      'posibles_duplicados', 'ayudas', 'confirmaciones', 'contratos', 'pagos',
      'documentos', 'verificaciones', 'alertas', 'agregados_geo',
      'api_consumidores', 'api_verificaciones', 'api_tokens', 'reportes_ciudadanos'
    ]
    const tablas = Object.values(schema)
      .filter((v) => typeof v === 'object' && v !== null && Symbol.for('drizzle:Name') in v)
      .map((t: any) => getTableConfig(t).name)
    for (const n of nombres) expect(tablas).toContain(n)
  })
})
