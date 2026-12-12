import { describe, expect, it } from 'vitest'
import {
  adminTokenSchema,
  codigoValido,
  normalizarCorreo,
  registroSchema
} from '../../src/lib/validators.ts'

describe('validators', () => {
  it('normalizarCorreo recorta y pasa a minúsculas', () => {
    expect(normalizarCorreo('  ANA.Prueba@Example.ORG ')).toBe('ana.prueba@example.org')
  })

  const base = { nombre: 'Ana', correo: 'Ana@Example.org', uso: 'Investigación', turnstile: 'x' }

  it('registroSchema normaliza el correo', () => {
    const r = registroSchema.safeParse({ ...base, correo: ' ANA@Example.ORG ' })
    expect(r.success && r.data.correo).toBe('ana@example.org')
  })
  it('registroSchema exige turnstile no vacío', () => {
    for (const turnstile of ['', undefined]) {
      const r = registroSchema.safeParse({ ...base, turnstile })
      expect(r.success).toBe(false)
      expect(r.error?.issues.some((i) => i.path[0] === 'turnstile')).toBe(true)
    }
  })
  it('registroSchema rechaza correos inválidos', () => {
    expect(registroSchema.safeParse({ ...base, correo: 'no-es-correo' }).success).toBe(false)
  })
  it('adminTokenSchema solo acepta scopes conocidos y al menos uno', () => {
    const b = { nombre: 'F', correo: 'f@example.org' }
    expect(adminTokenSchema.safeParse({ ...b, scopes: ['interno'] }).success).toBe(true)
    expect(adminTokenSchema.safeParse({ ...b, scopes: [] }).success).toBe(false)
    expect(adminTokenSchema.safeParse({ ...b, scopes: ['root'] }).success).toBe(false)
  })
  it('codigoValido acepta solo 32 caracteres base64url', () => {
    expect(codigoValido('A'.repeat(32))).toBe(true)
    expect(codigoValido('malo')).toBe(false)
    expect(codigoValido('A'.repeat(31) + '!')).toBe(false)
    expect(codigoValido(undefined)).toBe(false)
  })
})

describe('beneficiarioSchema: teléfono canónico', () => {
  const base = { tipo_doc: 'CC', documento: '123456', nombre: 'Ana Pérez', municipio: 'Cali' }
  it('acepta 7–15 dígitos tras canonicalizar y rechaza el resto', async () => {
    const { beneficiarioSchema } = await import('../../src/lib/validators.ts')
    expect(beneficiarioSchema.safeParse({ ...base, telefono: '3005550101' }).success).toBe(true)
    expect(beneficiarioSchema.safeParse({ ...base, telefono: '123456' }).success).toBe(false)
    expect(beneficiarioSchema.safeParse({ ...base, telefono: '1234567890123456' }).success).toBe(false)
  })
})
