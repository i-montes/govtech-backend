import type { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { registrarBeneficiario } from '../../src/services/beneficiarios.ts'
import { enviarBienvenida, procesarBienvenidas } from '../../src/services/bienvenida.ts'
import type { enviarPlantilla } from '../../src/services/twilio.ts'
import { procesarEntrante, type EntranteTwilio } from '../../src/services/whatsapp-twilio.ts'
import { d1Drizzle, nuevaBase } from './base-sqlite.ts'

/** Instante de Colombia (UTC−5) como epoch ms. */
const co = (fechaHora: string) => Date.parse(`${fechaHora}:00-05:00`)
const PLANTILLA = 'HX' + 'd'.repeat(32)

function kvFalso(): KVNamespace {
  const m = new Map<string, string>()
  return {
    async get(k: string, tipo?: string) {
      const v = m.get(k) ?? null
      return v !== null && tipo === 'json' ? JSON.parse(v) : v
    },
    async put(k: string, v: string) {
      m.set(k, v)
    },
    async delete(k: string) {
      m.delete(k)
    }
  } as unknown as KVNamespace
}

let db: DatabaseSync
let env: Env

beforeEach(() => {
  db = nuevaBase()
  env = {
    ...d1Drizzle(db),
    CACHE: kvFalso(),
    HMAC_SECRET: 'hmac-de-prueba',
    TELEFONO_CLAVE: btoa('t'.repeat(32)),
    TWILIO_ACCOUNT_SID: '',
    TWILIO_API_KEY_SID: '',
    TWILIO_API_KEY_SECRET: '',
    TWILIO_WHATSAPP_FROM: 'whatsapp:+18555077533',
    TWILIO_PLANTILLA_BIENVENIDA: PLANTILLA,
    BASE_URL: 'http://localhost:5173'
  } as unknown as Env
})

const inscribir = (documento = '70000001', conTelefono = true) =>
  registrarBeneficiario(env, {
    tipo_doc: 'CC', documento, nombre: 'Persona de prueba', municipio: 'Cali', fecha_expedicion: '2010-03-15',
    ...(conTelefono ? { telefono: '+573005550201' } : {})
  })
const estado = (id: string) =>
  db.prepare('SELECT bienvenida_estado AS e, bienvenida_en AS en, bienvenida_intentos AS n FROM beneficiarios WHERE id_protegido = ?')
    .get(id) as { e: string | null; en: string | null; n: number }

describe('bienvenida por WhatsApp al inscribirse', () => {
  it('se envía una sola vez, aunque se vuelva a inscribir o el cron pase después', async () => {
    const r = await inscribir()
    expect(estado(r.idProtegido).e).toBe('pendiente')
    const ahora = Date.now()
    expect(await enviarBienvenida(env, r.idProtegido, ahora)).toBe('enviada')
    expect(estado(r.idProtegido).e).toBe('enviada')
    await inscribir()
    expect(await procesarBienvenidas(env, ahora + 3_600_000)).toEqual({})
    expect(await enviarBienvenida(env, r.idProtegido, ahora + 3_600_000)).toBe('omitida')
  })

  it('sin teléfono no hay bienvenida', async () => {
    const r = await inscribir('70000002', false)
    expect(estado(r.idProtegido).e).toBeNull()
  })

  it('inscrito a las 10 p. m.: sale a las 5:00 a. m. con el cron', async () => {
    const r = await inscribir()
    db.prepare('UPDATE beneficiarios SET bienvenida_en = ? WHERE id_protegido = ?')
      .run(new Date(co('2026-12-13T22:00')).toISOString(), r.idProtegido)
    expect(await enviarBienvenida(env, r.idProtegido, co('2026-12-13T22:00'))).toBe('reprogramada')
    expect(estado(r.idProtegido).en).toBe(new Date(co('2026-12-14T05:00')).toISOString())
    expect(await procesarBienvenidas(env, co('2026-12-14T03:00'))).toEqual({})
    expect(await procesarBienvenidas(env, co('2026-12-14T05:00'))).toEqual({ enviada: 1 })
  })

  it('si el envío falla reintenta en una hora y, tras 5 intentos, queda omitida', async () => {
    const r = await inscribir()
    const enviar = vi.fn(async () => { throw new Error('twilio 63016') }) as unknown as typeof enviarPlantilla
    let t = co('2026-12-14T08:00')
    db.prepare('UPDATE beneficiarios SET bienvenida_en = ? WHERE id_protegido = ?').run(new Date(t).toISOString(), r.idProtegido)
    for (let i = 0; i < 5; i++) {
      expect(await enviarBienvenida(env, r.idProtegido, t, { enviar })).toBe('fallida')
      t += 3_600_000
    }
    expect(estado(r.idProtegido).n).toBe(5)
    expect(await enviarBienvenida(env, r.idProtegido, t, { enviar })).toBe('omitida')
    expect(estado(r.idProtegido).e).toBe('omitida')
  })

  it('con BAJA (consentimiento revocado) no se envía', async () => {
    const r = await inscribir()
    db.prepare(`INSERT INTO consentimientos (id_protegido, autorizado, finalidad, version_politica, fecha) VALUES (?, 0, 'avisos', 'v1', '2026-12-13')`)
      .run(r.idProtegido)
    const enviar = vi.fn() as unknown as typeof enviarPlantilla
    expect(await enviarBienvenida(env, r.idProtegido, co('2026-12-14T08:00') + 10 * 86_400_000, { enviar })).toBe('omitida')
    expect(enviar).not.toHaveBeenCalled()
    expect(estado(r.idProtegido).e).toBe('omitida')
  })

  it('«Reportar un error» de la bienvenida pide describirlo y queda como reporte de inscripción', async () => {
    const m = (texto: string, extra: Partial<EntranteTwilio> = {}): EntranteTwilio =>
      ({ sid: `SM${Math.random().toString(36).slice(2).padEnd(12, '0')}`, telefono: '573005550201', texto, boton: null, respondeA: null, ...extra })
    expect(await procesarEntrante(env, m('Reportar un error', { boton: 'reportar_inscripcion' }))).toBe('consulta')
    expect(await procesarEntrante(env, m('No me inscribí en ningún programa'))).toBe('reporte')
    const r = db.prepare('SELECT texto FROM reportes_ciudadanos').get() as { texto: string }
    expect(r.texto).toBe('Error en la inscripción (WhatsApp): No me inscribí en ningún programa')
  })
})
