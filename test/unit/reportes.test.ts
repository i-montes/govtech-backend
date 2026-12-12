import { describe, expect, it } from 'vitest'
import { reporteSchema } from '../../src/lib/validators.ts'

describe('reporteSchema', () => {
  const base = { canal: 'web', texto: 'No me llegó la ayuda del programa.' }
  it('acepta lo mínimo y los opcionales', () => {
    expect(reporteSchema.safeParse(base).success).toBe(true)
    const r = reporteSchema.safeParse({
      ...base,
      canal: 'sms',
      municipio: 'Cali',
      comuna: '15',
      programa_id: 'prog_cali',
      ayuda_id: 'ayuda_cali_1',
      telefono: '+57 300 555 0101'
    })
    expect(r.success).toBe(true)
  })
  it('guarda el texto tal cual (sin recortar)', () => {
    const texto = '  hola, no recibí nada  '
    expect(reporteSchema.parse({ ...base, texto }).texto).toBe(texto)
  })
  it('rechaza canal desconocido, texto corto o largo, y teléfono inválido', () => {
    for (const malo of [
      { ...base, canal: 'ivr' },
      { ...base, texto: 'hola' },
      { ...base, texto: '     abc     ' },
      { ...base, texto: 'x'.repeat(2001) },
      { ...base, telefono: 'abc' },
      { canal: 'web' }
    ]) {
      expect(reporteSchema.safeParse(malo).success).toBe(false)
    }
    expect(reporteSchema.safeParse({ ...base, texto: 'x'.repeat(2000) }).success).toBe(true)
  })
})
