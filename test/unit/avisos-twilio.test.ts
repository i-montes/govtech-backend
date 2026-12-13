import type { DatabaseSync } from 'node:sqlite'
import { Hono } from 'hono'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cifrar } from '../../src/lib/cifrado.ts'
import { errorHandler } from '../../src/lib/errors.ts'
import { twilioRouter } from '../../src/routes/twilio.ts'
import { enviarAviso, procesarAvisos, registrarAviso } from '../../src/services/avisos.ts'
import { hashFechaExpedicion, hashTelefono } from '../../src/services/beneficiarios.ts'
import { idProtegido } from '../../src/services/identity.ts'
import { destinoWhatsApp, type enviarPlantilla } from '../../src/services/twilio.ts'
import { crearCodigoConsulta, esInicio, numeroCaso, leerEntrante, leerFecha, TEXTOS, validarFecha, validarNumero, leerTipoDocumento, procesarEntrante, type EntranteTwilio } from '../../src/services/whatsapp-twilio.ts'
import type { AppEnv } from '../../src/types.ts'
import { d1Drizzle, nuevaBase } from './base-sqlite.ts'

/** Instante de Colombia (UTC−5) como epoch ms. */
const co = (fechaHora: string) => Date.parse(`${fechaHora}:00-05:00`)
const CLAVE_TEL = btoa('t'.repeat(32))
const TEL_A = '573005550201'
const TEL_B = '573005550202'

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

const EXPEDICION = '2010-03-15'
async function beneficiario(doc: string, tel: string) {
  const id = await idProtegido(env, 'CC', doc)
  db.prepare(
    `INSERT INTO beneficiarios (id_protegido, municipio, telefono_hash, telefono_cifrado, fecha_expedicion_hash)
     VALUES (?, 'Cali', ?, ?, ?)`
  ).run(id, await hashTelefono(env, tel), await cifrar(CLAVE_TEL, tel), await hashFechaExpedicion(env, id, EXPEDICION))
  return id
}
function ayuda(id: string, idProt: string, fecha = '2026-12-10', monto = 400000) {
  db.prepare(
    `INSERT INTO ayudas (id, id_protegido, entidad_id, programa_id, monto, tipo, fecha, fuente, estado, municipio, es_agregada, sintetico)
     VALUES (?, ?, 'e1', 'p1', ?, 'transferencia', ?, 'api', 'reportada', 'Cali', 0, 0)`
  ).run(id, idProt, monto, fecha)
}
const seguimiento = (id: string) =>
  db.prepare('SELECT estado, avisos, proximo_aviso_en FROM seguimiento_confirmacion WHERE ayuda_id = ?').get(id) as
    { estado: string; avisos: number; proximo_aviso_en: string | null }
const contar = (sql: string, ...args: string[]) => Number((db.prepare(sql).get(...args) as { n: number }).n)
const entrante = (texto: string, extra: Partial<EntranteTwilio> = {}): EntranteTwilio => ({
  sid: `SM${Math.random().toString(36).slice(2).padEnd(12, '0')}`,
  telefono: TEL_A,
  texto,
  boton: null,
  respondeA: null,
  ...extra
})

beforeEach(() => {
  db = nuevaBase()
  env = {
    ...d1Drizzle(db),
    CACHE: kvFalso(),
    HMAC_SECRET: 'hmac-de-prueba',
    TELEFONO_CLAVE: CLAVE_TEL,
    TWILIO_ACCOUNT_SID: '',
    TWILIO_API_KEY_SID: '',
    TWILIO_API_KEY_SECRET: '',
    TWILIO_WHATSAPP_FROM: 'whatsapp:+18555077533',
    TWILIO_WEBHOOK_CLAVE: 'clave-webhook',
    TWILIO_PLANTILLA_PAGO: '',
    TWILIO_PLANTILLA_RECORDATORIO: '',
    MAX_RECORDATORIOS: '3',
    BASE_URL: 'http://localhost:5173'
  } as unknown as Env
  db.exec(`INSERT INTO entidades (id, nombre, tipo) VALUES ('e1', 'Alcaldía', 'alcaldia')`)
  db.exec(`INSERT INTO programas (id, nombre, entidad_id) VALUES ('p1', 'Arriendo', 'e1')`)
})

describe('webhook de Twilio: desafío Basic', () => {
  it('sin credenciales responde 401 con WWW-Authenticate (Twilio sólo manda la clave de la URL tras el desafío)', async () => {
    const app = new Hono<AppEnv>()
    app.onError(errorHandler)
    app.route('/webhook/twilio', twilioRouter)
    for (const ruta of ['/webhook/twilio', '/webhook/twilio/estado']) {
      const r = await app.request(ruta, { method: 'POST', body: 'MessageSid=SM1' }, { TWILIO_WEBHOOK_CLAVE: 'k' })
      expect(r.status).toBe(401)
      expect(r.headers.get('www-authenticate')).toBe('Basic realm="twilio"')
    }
  })
})

describe('avisos: envío y recordatorios', () => {
  it('el cron y POST /entregas a la vez: un solo aviso sale', async () => {
    const id = await beneficiario('70000001', TEL_A)
    ayuda('ay1', id)
    const ahora = co('2026-12-13T10:00')
    expect(await registrarAviso(env, 'ay1', ahora)).toBe('pendiente')
    const enviar = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 5))
      return { sid: `SIMULADO-${Math.random()}`, simulado: true }
    }) as unknown as typeof enviarPlantilla
    // el aviso sale 2 horas después de la entrega
    expect(await enviarAviso(env, 'ay1', co('2026-12-13T11:59'), { enviar })).toBe('omitido')
    const luego = co('2026-12-13T12:00')
    const r = await Promise.all([enviarAviso(env, 'ay1', luego, { enviar }), enviarAviso(env, 'ay1', luego, { enviar })])
    expect(r.sort()).toEqual(['enviado', 'omitido'])
    expect(enviar).toHaveBeenCalledTimes(1)
    expect(seguimiento('ay1').avisos).toBe(1)
    expect(contar('SELECT COUNT(*) AS n FROM notificaciones WHERE ayuda_id = ?', 'ay1')).toBe(1)
  })

  it('un pago registrado a las 9:05 p. m. no sale ya: queda para las 5:00 a. m.', async () => {
    const id = await beneficiario('70000001', TEL_A)
    ayuda('ay1', id)
    const ahora = co('2026-12-13T21:05')
    await registrarAviso(env, 'ay1', ahora)
    expect(seguimiento('ay1').proximo_aviso_en).toBe(new Date(co('2026-12-14T05:00')).toISOString())
    // lo que hace POST /entregas justo después de registrar
    expect(await enviarAviso(env, 'ay1', ahora)).toBe('omitido')
    expect(seguimiento('ay1').avisos).toBe(0)
  })

  it('con Twilio configurado y sin SID de plantilla: no intenta ni deja notificaciones fallidas, reintenta en 1 h', async () => {
    const id = await beneficiario('70000001', TEL_A)
    ayuda('ay1', id)
    const conTwilio = { ...env, TWILIO_ACCOUNT_SID: 'AC1', TWILIO_API_KEY_SID: 'SK1', TWILIO_API_KEY_SECRET: 's' } as Env
    const ahora = co('2026-12-13T10:00')
    await registrarAviso(conTwilio, 'ay1', ahora)
    const enviar = vi.fn() as unknown as typeof enviarPlantilla
    for (let h = 0; h < 5; h++) await procesarAvisos(conTwilio, ahora + h * 3_600_000 + 60_000)
    expect(await enviarAviso(conTwilio, 'ay1', ahora + 6 * 3_600_000, { enviar })).toBe('sin_plantilla')
    expect(enviar).not.toHaveBeenCalled()
    expect(contar('SELECT COUNT(*) AS n FROM notificaciones')).toBe(0)
    expect(seguimiento('ay1')).toMatchObject({ estado: 'pendiente', avisos: 0 })
  })

  it('pago + 3 recordatorios cada 24 h, nunca de noche, y luego sin_respuesta con alerta', async () => {
    const id = await beneficiario('70000001', TEL_A)
    ayuda('ay1', id)
    const inicio = co('2026-12-13T20:50')
    await registrarAviso(env, 'ay1', inicio)
    const envios: number[] = []
    // el cron cada 15 minutos durante 6 días
    for (let t = co('2026-12-13T21:00'); t < co('2026-12-19T21:00'); t += 15 * 60_000) {
      const antes = seguimiento('ay1').avisos
      await procesarAvisos(env, t)
      if (seguimiento('ay1').avisos > antes) envios.push(t)
    }
    expect(envios.map((t) => new Date(t - 5 * 3_600_000).toISOString().slice(0, 16))).toEqual([
      '2026-12-13T21:00',
      '2026-12-14T21:00',
      '2026-12-15T21:00',
      '2026-12-16T21:00'
    ])
    const tipos = db.prepare('SELECT tipo FROM notificaciones ORDER BY id').all().map((f) => (f as { tipo: string }).tipo)
    expect(tipos).toEqual(['pago_registrado', 'recordatorio', 'recordatorio', 'recordatorio'])
    expect(seguimiento('ay1').estado).toBe('sin_respuesta')
    expect(contar(`SELECT COUNT(*) AS n FROM alertas WHERE ayuda_id = 'ay1' AND tipo = 'sin_confirmacion'`)).toBe(1)
  })
})

describe('mensajes entrantes', () => {
  it('BAJA desde un teléfono de dos beneficiarios revoca a los dos', async () => {
    const a = await beneficiario('70000001', TEL_A)
    const b = await beneficiario('70000002', TEL_A)
    ayuda('ay1', a)
    ayuda('ay2', b)
    await registrarAviso(env, 'ay1', co('2026-12-13T10:00'))
    await registrarAviso(env, 'ay2', co('2026-12-13T10:00'))
    expect(await procesarEntrante(env, entrante('BAJA'))).toBe('baja')
    expect(contar('SELECT COUNT(*) AS n FROM consentimientos WHERE autorizado = 0')).toBe(2)
    expect(seguimiento('ay1').estado).toBe('revocado')
    expect(seguimiento('ay2').estado).toBe('revocado')
  })

  it('un botón en medio de la consulta confirma el pago (no es un documento inválido)', async () => {
    const id = await beneficiario('70000001', TEL_A)
    ayuda('ay1', id)
    await registrarAviso(env, 'ay1', co('2026-12-13T10:00'))
    expect(await procesarEntrante(env, entrante('Consultar mis ayudas'))).toBe('consulta')
    expect(await procesarEntrante(env, entrante('Recibí todo', { boton: 'respuesta_todo' }))).toBe('confirmacion')
    expect(contar(`SELECT COUNT(*) AS n FROM confirmaciones WHERE ayuda_id = 'ay1' AND respuesta = 'todo'`)).toBe(1)
    expect(contar(`SELECT COUNT(*) AS n FROM consultas_whatsapp WHERE resultado = 'datos_invalidos'`)).toBe(0)
  })

  it('el botón confirma la ayuda del aviso al que responde, no la más reciente', async () => {
    const id = await beneficiario('70000001', TEL_A)
    ayuda('vieja', id, '2026-12-01')
    ayuda('nueva', id, '2026-12-10')
    for (const a of ['vieja', 'nueva']) {
      await registrarAviso(env, a, co('2026-12-13T10:00'))
      await enviarAviso(env, a, co('2026-12-13T12:00'))
    }
    const sid = (db.prepare(`SELECT twilio_sid FROM notificaciones WHERE ayuda_id = 'vieja'`).get() as { twilio_sid: string }).twilio_sid
    const sidValido = sid.replace(/[^A-Za-z0-9]/g, '')
    db.prepare(`UPDATE notificaciones SET twilio_sid = ? WHERE ayuda_id = 'vieja'`).run(sidValido)
    await procesarEntrante(env, entrante('No lo recibí', { boton: 'respuesta_nada', respondeA: sidValido }))
    expect(contar(`SELECT COUNT(*) AS n FROM confirmaciones WHERE ayuda_id = 'vieja' AND respuesta = 'nada'`)).toBe(1)
    expect(contar(`SELECT COUNT(*) AS n FROM confirmaciones WHERE ayuda_id = 'nueva'`)).toBe(0)
    expect(seguimiento('nueva').estado).toBe('pendiente')
  })

  it('el aviso al que responde no sirve si fue a otro teléfono', async () => {
    const a = await beneficiario('70000001', TEL_A)
    const b = await beneficiario('70000002', TEL_B)
    ayuda('ayA', a)
    ayuda('ayB', b)
    db.exec(`INSERT INTO notificaciones (ayuda_id, tipo, twilio_sid, estado, creada_en)
             VALUES ('ayB', 'pago_registrado', 'SMotroTelefono0001', 'enviado', '2026-12-13T15:00:00Z')`)
    await procesarEntrante(env, entrante('NADA', { respondeA: 'SMotroTelefono0001' }))
    expect(contar(`SELECT COUNT(*) AS n FROM confirmaciones WHERE ayuda_id = 'ayB'`)).toBe(0)
    expect(contar(`SELECT COUNT(*) AS n FROM confirmaciones WHERE ayuda_id = 'ayA'`)).toBe(1)
  })

  it('«Recibí menos» y luego el monto: genera la alerta confirmacion_menos', async () => {
    const id = await beneficiario('70000001', TEL_A)
    ayuda('ay1', id, '2026-12-10', 400000)
    await procesarEntrante(env, entrante('Recibí menos', { boton: 'respuesta_menos' }))
    expect(await procesarEntrante(env, entrante('200.000'))).toBe('monto')
    expect(contar(`SELECT COUNT(*) AS n FROM alertas WHERE ayuda_id = 'ay1' AND tipo = 'confirmacion_menos'`)).toBe(1)
  })

  it('un documento escrito sin «consultar» (o con la conversación vencida) no queda guardado como reporte', async () => {
    await beneficiario('70000001', TEL_A)
    expect(await procesarEntrante(env, entrante('CC 70000001'))).toBe('consulta')
    expect(await procesarEntrante(env, entrante('15/03/2010'))).toBe('consulta')
    expect(contar('SELECT COUNT(*) AS n FROM reportes_ciudadanos')).toBe(0)
    expect(contar(`SELECT COUNT(*) AS n FROM consultas_whatsapp WHERE resultado = 'sin_ayudas'`)).toBe(1)
    // un texto corriente sin conversación abierta muestra el menú de inicio y no se guarda
    expect(await procesarEntrante(env, entrante('pa cuando llega el pago'))).toBe('ayuda')
    expect(contar('SELECT COUNT(*) AS n FROM reportes_ciudadanos')).toBe(0)
  })
})

describe('menú de inicio, reporte de una ayuda no recibida y sin bucles', () => {
  const consultas = (resultado: string) => contar('SELECT COUNT(*) AS n FROM consultas_whatsapp WHERE resultado = ?', resultado)

  it('BSUID: se le responde a esa dirección y su huella no se confunde con la de un número', async () => {
    expect(destinoWhatsApp('CO.1033323042aB9')).toBe('whatsapp:CO.1033323042aB9')
    expect(await hashTelefono(env, 'CO.1033323042aB9')).not.toBe(await hashTelefono(env, '1033323042'))
    expect(await procesarEntrante(env, entrante('hola', { telefono: 'CO.1033323042aB9' }))).toBe('ayuda')
  })

  it('esInicio: saludos y MENÚ sí; un mensaje con contenido no', () => {
    for (const t of ['Hola', 'buenas', 'Buenas tardes!', 'MENÚ', 'hola, buenos días', 'cancelar', 'volver']) expect(esInicio(t)).toBe(true)
    for (const t of ['hola me llegó menos', '1', 'CC 70000001', '15/03/2010', '']) expect(esInicio(t)).toBe(false)
  })

  it('un saludo en medio de la lista de tipos vuelve al menú (no repite «No entendí la opción»)', async () => {
    await beneficiario('70000001', TEL_A)
    await procesarEntrante(env, entrante('Consultar mis ayudas'))
    expect(await procesarEntrante(env, entrante('buenas'))).toBe('ayuda')
    expect(await procesarEntrante(env, entrante('hola'))).toBe('ayuda')
    // desde el menú, 1 empieza la consulta y 1 en la lista de tipos es cédula de ciudadanía
    expect(await procesarEntrante(env, entrante('1'))).toBe('consulta')
    await procesarEntrante(env, entrante('1'))
    await procesarEntrante(env, entrante('70000001'))
    await procesarEntrante(env, entrante('15/03/2010'))
    expect(consultas('sin_ayudas')).toBe(1)
  })

  it('tres respuestas no entendidas seguidas cierran el paso y muestran el menú', async () => {
    await procesarEntrante(env, entrante('consultar'))
    expect(await procesarEntrante(env, entrante('x'))).toBe('consulta')
    expect(await procesarEntrante(env, entrante('y'))).toBe('consulta')
    expect(await procesarEntrante(env, entrante('z'))).toBe('ayuda')
    // ya no está en la lista de tipos: «x» otra vez es una respuesta al menú
    expect(await procesarEntrante(env, entrante('x'))).toBe('ayuda')
    expect(await procesarEntrante(env, entrante('2'))).toBe('consulta')
  })

  it('un audio o una foto: pide texto y la conversación sigue en el mismo paso', async () => {
    await beneficiario('70000001', TEL_A)
    const f = new URLSearchParams({ MessageSid: 'SMaudio000000001', From: `whatsapp:+${TEL_A}`, Body: '', NumMedia: '1', MediaContentType0: 'audio/ogg' })
    expect(leerEntrante(f)?.media).toBe('audio/ogg')
    await procesarEntrante(env, entrante('consultar'))
    for (let i = 0; i < 4; i++) expect(await procesarEntrante(env, entrante('', { media: 'audio/ogg' }))).toBe('ayuda')
    await procesarEntrante(env, entrante('', { media: 'image/jpeg' }))
    expect(contar('SELECT COUNT(*) AS n FROM reportes_ciudadanos')).toBe(0)
    // sigue en la lista de tipos (los audios no cuentan como intentos fallidos)
    await procesarEntrante(env, entrante('1'))
    await procesarEntrante(env, entrante('70000001'))
    await procesarEntrante(env, entrante('15/03/2010'))
    expect(consultas('sin_ayudas')).toBe(1)
  })

  it('datos que no coinciden: muestra lo escrito; «Intentar de nuevo» (1) vuelve a pedirlos', async () => {
    const id = await beneficiario('70000001', TEL_A)
    ayuda('ay1', id)
    await procesarEntrante(env, entrante('CC 70000001'))
    await procesarEntrante(env, entrante('16/03/2010'))
    expect(consultas('no_coincide')).toBe(1)
    expect(await procesarEntrante(env, entrante('1'))).toBe('consulta')
    await procesarEntrante(env, entrante('1'))
    await procesarEntrante(env, entrante('70000001'))
    await procesarEntrante(env, entrante('15/03/2010'))
    expect(consultas('respondida')).toBe(1)
    // y con el botón
    await procesarEntrante(env, entrante('CC 70000001'))
    await procesarEntrante(env, entrante('16/03/2010'))
    expect(await procesarEntrante(env, entrante('Intentar de nuevo', { boton: 'reintentar_consulta' }))).toBe('consulta')
    expect(await procesarEntrante(env, entrante('Cédula de ciudadanía', { boton: 'tipo_doc_CC' }))).toBe('consulta')
  })

  it('el texto de «no coincide» trae el documento, la fecha y los tres caminos', () => {
    const t = TEXTOS.noCoincide('para la cédula de ciudadanía 70000001, con fecha de expedición 16/03/2010 y este número de WhatsApp')
    expect(t).toContain('cédula de ciudadanía 70000001')
    expect(t).toContain('16/03/2010')
    expect(t).toMatch(/1 para intentar de nuevo, 2 para reportar un error o escribe MENÚ/)
  })

  it('datos que no coinciden: «Reportar un error» (botón o 2) pide describirlo y queda como reporte', async () => {
    await beneficiario('70000001', TEL_A)
    await procesarEntrante(env, entrante('CC 70000001'))
    await procesarEntrante(env, entrante('16/03/2010'))
    expect(consultas('no_coincide')).toBe(1)
    expect(await procesarEntrante(env, entrante('2'))).toBe('consulta')
    expect(await procesarEntrante(env, entrante('Me inscribió la alcaldía con este mismo número'))).toBe('reporte')
    const r = db.prepare('SELECT texto FROM reportes_ciudadanos').get() as { texto: string }
    expect(r.texto).toBe('Error en la consulta por WhatsApp: Me inscribió la alcaldía con este mismo número')
    // con el botón, desde otro teléfono
    await procesarEntrante(env, entrante('CC 70000001', { telefono: TEL_B }))
    await procesarEntrante(env, entrante('15/03/2010', { telefono: TEL_B }))
    expect(await procesarEntrante(env, entrante('Reportar un error', { boton: 'reportar_error', telefono: TEL_B }))).toBe('consulta')
    expect(await procesarEntrante(env, entrante('Cambié de número', { telefono: TEL_B }))).toBe('reporte')
    expect(contar('SELECT COUNT(*) AS n FROM reportes_ciudadanos')).toBe(2)
  })

  it('con los botones de «no coincide» configurados, van como plantilla', async () => {
    env = { ...env, TWILIO_PLANTILLA_NO_COINCIDE: 'HX' + 'c'.repeat(32) } as Env
    await beneficiario('70000001', TEL_A)
    await procesarEntrante(env, entrante('CC 70000001'))
    await procesarEntrante(env, entrante('16/03/2010'))
    expect(contar(`SELECT COUNT(*) AS n FROM notificaciones WHERE plantilla = ?`, 'HX' + 'c'.repeat(32))).toBe(1)
  })

  it('verificada en este chat: «No recibí una ayuda» y «Consultar» no vuelven a pedir los datos (sólo ese número)', async () => {
    const id = await beneficiario('70000001', TEL_A)
    ayuda('ay1', id)
    await procesarEntrante(env, entrante('CC 70000001'))
    await procesarEntrante(env, entrante('15/03/2010'))
    expect(consultas('respondida')).toBe(1)
    // directo a la lista de sus ayudas
    expect(await procesarEntrante(env, entrante('REPORTAR'))).toBe('consulta')
    expect(await procesarEntrante(env, entrante('1'))).toBe('consulta')
    // ¿qué pasó? 1 = no llegó
    expect(await procesarEntrante(env, entrante('1'))).toBe('confirmacion')
    expect(contar(`SELECT COUNT(*) AS n FROM confirmaciones WHERE ayuda_id = 'ay1' AND respuesta = 'nada'`)).toBe(1)
    expect(await procesarEntrante(env, entrante('Consultar mis ayudas', { boton: 'menu_consultar' }))).toBe('consulta')
    expect(consultas('respondida')).toBe(3)
    // otro teléfono sí tiene que dar los datos: «1» ahí es cédula de ciudadanía en la lista de tipos
    await procesarEntrante(env, entrante('No recibí una ayuda', { boton: 'menu_reportar', telefono: TEL_B }))
    expect(await procesarEntrante(env, entrante('1', { telefono: TEL_B }))).toBe('consulta')
    expect(contar('SELECT COUNT(*) AS n FROM confirmaciones')).toBe(1)
  })

  it('«Volver al menú» de la lista (o 7 en el menú en texto) regresa al inicio', async () => {
    await procesarEntrante(env, entrante('consultar'))
    expect(await procesarEntrante(env, entrante('Volver al menú', { boton: 'menu_volver' }))).toBe('ayuda')
    expect(await procesarEntrante(env, entrante('1'))).toBe('consulta')
    expect(await procesarEntrante(env, entrante('7'))).toBe('ayuda')
    expect(await procesarEntrante(env, entrante('2'))).toBe('consulta')
  })

  it('con el menú configurado, un saludo lo envía como plantilla', async () => {
    env = { ...env, TWILIO_PLANTILLA_MENU: 'HX' + 'b'.repeat(32) } as Env
    expect(await procesarEntrante(env, entrante('Hola'))).toBe('ayuda')
    expect(contar(`SELECT COUNT(*) AS n FROM notificaciones WHERE plantilla = ?`, 'HX' + 'b'.repeat(32))).toBe(1)
  })

  it('«No recibí una ayuda» → datos → elige la ayuda: queda en disputa con su alerta', async () => {
    const id = await beneficiario('70000001', TEL_A)
    ayuda('vieja', id, '2026-12-01', 300000)
    ayuda('nueva', id, '2026-12-10', 400000)
    expect(await procesarEntrante(env, entrante('No recibí una ayuda', { boton: 'menu_reportar' }))).toBe('consulta')
    await procesarEntrante(env, entrante('Cédula de ciudadanía', { boton: 'tipo_doc_CC' }))
    await procesarEntrante(env, entrante('70000001'))
    expect(await procesarEntrante(env, entrante('15/03/2010'))).toBe('consulta')
    // la lista va de la más reciente a la más vieja: 2 = «vieja»; 9 no es una opción
    expect(await procesarEntrante(env, entrante('9'))).toBe('consulta')
    expect(await procesarEntrante(env, entrante('2'))).toBe('consulta')
    // ¿qué pasó?: 5 no es una opción; «No llegó» de la lista
    expect(await procesarEntrante(env, entrante('5'))).toBe('consulta')
    expect(await procesarEntrante(env, entrante('No llegó', { boton: 'que_nada' }))).toBe('confirmacion')
    expect(contar(`SELECT COUNT(*) AS n FROM confirmaciones WHERE ayuda_id = 'vieja' AND respuesta = 'nada'`)).toBe(1)
    expect(contar(`SELECT COUNT(*) AS n FROM confirmaciones WHERE ayuda_id = 'nueva'`)).toBe(0)
    expect((db.prepare(`SELECT estado FROM ayudas WHERE id = 'vieja'`).get() as { estado: string }).estado).toBe('en_disputa')
    expect(contar(`SELECT COUNT(*) AS n FROM alertas WHERE ayuda_id = 'vieja'`)).toBeGreaterThan(0)
    // el caso: un reporte ligado a la ayuda, sin texto de la persona
    expect(contar(`SELECT COUNT(*) AS n FROM reportes_ciudadanos WHERE ayuda_id = 'vieja'`)).toBe(1)
    expect(TEXTOS.noRecibida('Arriendo de $300.000', '2026-0007')).toMatch(/generamos una alerta\. El número de tu caso es 2026-0007\./)
    expect(TEXTOS.reporte('2026-0008')).toMatch(/El número de tu caso es 2026-0008\./)
  })

  it('reportar otra ayuda que no aparece, o sin datos que coincidan: se describe y queda como reporte', async () => {
    const id = await beneficiario('70000001', TEL_A)
    ayuda('ay1', id)
    await procesarEntrante(env, entrante('reportar'))
    await procesarEntrante(env, entrante('CC 70000001'))
    await procesarEntrante(env, entrante('15/03/2010'))
    // 1 = ay1, 2 = otra
    expect(await procesarEntrante(env, entrante('2'))).toBe('consulta')
    expect(await procesarEntrante(env, entrante('El bono de arriendo de la gobernación de octubre'))).toBe('reporte')
    expect(contar('SELECT COUNT(*) AS n FROM reportes_ciudadanos')).toBe(1)
    expect(contar('SELECT COUNT(*) AS n FROM confirmaciones')).toBe(0)
    // otro teléfono: no coincide, pero puede describirlo
    await procesarEntrante(env, entrante('No recibí una ayuda', { boton: 'menu_reportar', telefono: TEL_B }))
    await procesarEntrante(env, entrante('CC 70000001', { telefono: TEL_B }))
    await procesarEntrante(env, entrante('15/03/2010', { telefono: TEL_B }))
    expect(consultas('no_coincide')).toBe(1)
    expect(await procesarEntrante(env, entrante('Nunca me llegó el mercado', { telefono: TEL_B }))).toBe('reporte')
    expect(contar('SELECT COUNT(*) AS n FROM reportes_ciudadanos')).toBe(2)
  })
})

describe('consulta por WhatsApp: tipo de documento en lista y luego el número', () => {
  const consultas = (resultado: string) => contar('SELECT COUNT(*) AS n FROM consultas_whatsapp WHERE resultado = ?', resultado)

  it('CONSULTAR → opción de la lista → número: responde con las ayudas', async () => {
    const id = await beneficiario('70000001', TEL_A)
    ayuda('ay1', id)
    expect(await procesarEntrante(env, entrante('CONSULTAR'))).toBe('consulta')
    expect(await procesarEntrante(env, entrante('Cédula de ciudadanía', { boton: 'tipo_doc_CC' }))).toBe('consulta')
    expect(await procesarEntrante(env, entrante('70.000.001'))).toBe('consulta')
    expect(await procesarEntrante(env, entrante('15 de marzo de 2010'))).toBe('consulta')
    expect(consultas('respondida')).toBe(1)
    expect(contar('SELECT COUNT(*) AS n FROM reportes_ciudadanos')).toBe(0)
  })

  it('sin la lista configurada va el menú en texto; se responde con el número de la opción', async () => {
    await beneficiario('70000001', TEL_A)
    await procesarEntrante(env, entrante('consultar'))
    await procesarEntrante(env, entrante('1'))
    await procesarEntrante(env, entrante('70000001'))
    await procesarEntrante(env, entrante('2010-03-15'))
    expect(consultas('sin_ayudas')).toBe(1)
  })

  it('con la lista configurada, CONSULTAR la envía como plantilla (sin variables)', async () => {
    env = { ...env, TWILIO_PLANTILLA_TIPO_DOC: 'HX' + 'a'.repeat(32) } as Env
    await procesarEntrante(env, entrante('Consultar mis ayudas'))
    expect(contar(`SELECT COUNT(*) AS n FROM notificaciones WHERE tipo = 'respuesta_consulta' AND plantilla = ?`, 'HX' + 'a'.repeat(32))).toBe(1)
  })

  it('el número con otro tipo de documento no coincide', async () => {
    await beneficiario('70000001', TEL_A)
    await procesarEntrante(env, entrante('consultar'))
    await procesarEntrante(env, entrante('Pasaporte', { boton: 'tipo_doc_PA' }))
    await procesarEntrante(env, entrante('70000001'))
    await procesarEntrante(env, entrante('15/03/2010'))
    expect(consultas('no_coincide')).toBe(1)
  })

  it('una opción o un número inválidos vuelven a preguntar sin cerrar la consulta', async () => {
    await beneficiario('70000001', TEL_A)
    await procesarEntrante(env, entrante('consultar'))
    expect(await procesarEntrante(env, entrante('9'))).toBe('consulta')
    await procesarEntrante(env, entrante('CC'))
    expect(await procesarEntrante(env, entrante('abc'))).toBe('consulta')
    expect(consultas('datos_invalidos')).toBe(1)
    await procesarEntrante(env, entrante('70000001'))
    expect(await procesarEntrante(env, entrante('mañana'))).toBe('consulta')
    expect(consultas('datos_invalidos')).toBe(2)
    await procesarEntrante(env, entrante('15/03/2010'))
    expect(consultas('sin_ayudas')).toBe(1)
  })

  it('la fecha de expedición tiene que cuadrar: con otra fecha no responde las ayudas', async () => {
    const id = await beneficiario('70000001', TEL_A)
    ayuda('ay1', id)
    await procesarEntrante(env, entrante('CC 70000001'))
    await procesarEntrante(env, entrante('16/03/2010'))
    expect(consultas('no_coincide')).toBe(1)
    expect(consultas('respondida')).toBe(0)
  })

  it('un beneficiario sin fecha de expedición registrada no puede consultar', async () => {
    const id = await beneficiario('70000001', TEL_A)
    db.prepare('UPDATE beneficiarios SET fecha_expedicion_hash = NULL WHERE id_protegido = ?').run(id)
    await procesarEntrante(env, entrante('CC 70000001'))
    await procesarEntrante(env, entrante('15/03/2010'))
    expect(consultas('no_coincide')).toBe(1)
  })

  it('código del portal: CONSULTAR <código> responde una sola vez y sólo al teléfono inscrito', async () => {
    const id = await beneficiario('70000001', TEL_A)
    ayuda('ay1', id)
    const codigo = await crearCodigoConsulta(env, 'CC', '70.000.001', EXPEDICION)
    expect(codigo).toMatch(/^[A-HJ-NP-Z2-9]{6}$/)
    expect(await procesarEntrante(env, entrante(`CONSULTAR ${codigo}`))).toBe('consulta')
    expect(consultas('respondida')).toBe(1)
    // un solo uso
    await procesarEntrante(env, entrante(`consultar ${codigo.toLowerCase()}`))
    expect(consultas('datos_invalidos')).toBe(1)
    // otro teléfono con un código válido: no coincide
    const otro = await crearCodigoConsulta(env, 'CC', '70000001', EXPEDICION)
    await procesarEntrante(env, entrante(`CONSULTAR ${otro}`, { telefono: TEL_B }))
    expect(consultas('no_coincide')).toBe(1)
  })

  it('cuenta de demostración desde otro WhatsApp: con documento y fecha correctos responde (y deja confirmar); una real no', async () => {
    const demo = await beneficiario('70000001', TEL_A)
    db.prepare('UPDATE beneficiarios SET sintetico = 1 WHERE id_protegido = ?').run(demo)
    ayuda('ay_demo', demo)
    const real = await beneficiario('70000002', TEL_A)
    ayuda('ay_real', real)
    const otro = (texto: string, extra: Partial<EntranteTwilio> = {}) => procesarEntrante(env, entrante(texto, { telefono: TEL_B, ...extra }))
    // demo, otro teléfono, fecha equivocada: no coincide
    await otro('CC 70000001')
    await otro('16/03/2010')
    expect(consultas('no_coincide')).toBe(1)
    // demo, otro teléfono, datos correctos («Intentar de nuevo»): responde y pregunta «¿Recibiste…?»
    await otro('Intentar de nuevo', { boton: 'reintentar_consulta' })
    await otro('Cédula de ciudadanía', { boton: 'tipo_doc_CC' })
    await otro('70000001')
    await otro('15/03/2010')
    expect(consultas('respondida')).toBe(1)
    expect(await otro('Sí, completo', { boton: 'respuesta_si' })).toBe('confirmacion')
    expect(contar(`SELECT COUNT(*) AS n FROM ayudas WHERE id = 'ay_demo' AND estado = 'confirmada'`)).toBe(1)
    // real, otro teléfono, datos correctos: nunca
    await otro(`CONSULTAR ${await crearCodigoConsulta(env, 'CC', '70000002', EXPEDICION)}`)
    expect(consultas('no_coincide')).toBe(2)
    expect(consultas('respondida')).toBe(1)
    expect(TEXTOS.demoOtroNumero).toContain('demostración')
  })

  it('tras una consulta exitosa pregunta «¿Recibiste…?» por la más reciente sin confirmar; «Recibí todo» la confirma', async () => {
    env = { ...env, TWILIO_PLANTILLA_CONFIRMAR: 'HX' + 'c'.repeat(32) } as Env
    const id = await beneficiario('70000001', TEL_A)
    ayuda('ay_vieja', id, '2026-12-01')
    ayuda('ay_nueva', id, '2026-12-10')
    await procesarEntrante(env, entrante(`CONSULTAR ${await crearCodigoConsulta(env, 'CC', '70000001', EXPEDICION)}`))
    expect(contar(`SELECT COUNT(*) AS n FROM notificaciones WHERE plantilla = ?`, 'HX' + 'c'.repeat(32))).toBe(1)
    expect(await procesarEntrante(env, entrante('Recibí todo', { boton: 'respuesta_todo' }))).toBe('confirmacion')
    expect(contar(`SELECT COUNT(*) AS n FROM ayudas WHERE id = 'ay_nueva' AND estado = 'confirmada'`)).toBe(1)
    expect(contar(`SELECT COUNT(*) AS n FROM ayudas WHERE id = 'ay_vieja' AND estado = 'reportada'`)).toBe(1)
  })

  it('«No lo recibí» (o NADA) tras la consulta: queda en disputa, con alerta y número de caso', async () => {
    const id = await beneficiario('70000001', TEL_A)
    ayuda('ay1', id)
    await procesarEntrante(env, entrante(`CONSULTAR ${await crearCodigoConsulta(env, 'CC', '70000001', EXPEDICION)}`))
    expect(await procesarEntrante(env, entrante('nada'))).toBe('confirmacion')
    expect(contar(`SELECT COUNT(*) AS n FROM ayudas WHERE id = 'ay1' AND estado = 'en_disputa'`)).toBe(1)
    expect(contar(`SELECT COUNT(*) AS n FROM reportes_ciudadanos WHERE ayuda_id = 'ay1'`)).toBe(1)
    expect(contar(`SELECT COUNT(*) AS n FROM confirmaciones WHERE ayuda_id = 'ay1' AND respuesta = 'nada'`)).toBe(1)
  })

  it('«No o incompleto» pregunta si recibió algo: «Una parte» pide el monto y deja caso; «Nada» deja caso', async () => {
    env = { ...env, TWILIO_PLANTILLA_RECIBIO_ALGO: 'HX' + 'd'.repeat(32) } as Env
    const id = await beneficiario('70000001', TEL_A)
    ayuda('ay1', id, '2026-12-10', 400000)
    await procesarEntrante(env, entrante(`CONSULTAR ${await crearCodigoConsulta(env, 'CC', '70000001', EXPEDICION)}`))
    expect(await procesarEntrante(env, entrante('No o incompleto', { boton: 'respuesta_no' }))).toBe('confirmacion')
    expect(contar(`SELECT COUNT(*) AS n FROM notificaciones WHERE plantilla = ?`, 'HX' + 'd'.repeat(32))).toBe(1)
    expect(contar(`SELECT COUNT(*) AS n FROM confirmaciones`)).toBe(0)
    expect(await procesarEntrante(env, entrante('Una parte', { boton: 'respuesta_parte' }))).toBe('confirmacion')
    expect(await procesarEntrante(env, entrante('150.000'))).toBe('monto')
    expect(contar(`SELECT COUNT(*) AS n FROM confirmaciones WHERE ayuda_id = 'ay1' AND respuesta = 'menos' AND monto_reportado = 150000`)).toBe(1)
    expect(contar(`SELECT COUNT(*) AS n FROM alertas WHERE ayuda_id = 'ay1' AND tipo = 'confirmacion_menos'`)).toBe(1)
    expect(contar(`SELECT COUNT(*) AS n FROM reportes_ciudadanos WHERE ayuda_id = 'ay1'`)).toBe(1)
    // en texto: NO y luego NADA
    ayuda('ay2', id, '2026-12-11', 100000)
    await procesarEntrante(env, entrante(`CONSULTAR ${await crearCodigoConsulta(env, 'CC', '70000001', EXPEDICION)}`))
    expect(await procesarEntrante(env, entrante('No'))).toBe('confirmacion')
    expect(await procesarEntrante(env, entrante('nada'))).toBe('confirmacion')
    expect(contar(`SELECT COUNT(*) AS n FROM ayudas WHERE id = 'ay2' AND estado = 'en_disputa'`)).toBe(1)
    expect(contar(`SELECT COUNT(*) AS n FROM reportes_ciudadanos WHERE ayuda_id = 'ay2'`)).toBe(1)
  })

  it('«Me pidieron algo»: caso y alerta alta de cobro para la veeduría; no confirma la ayuda y cierra los recordatorios', async () => {
    const id = await beneficiario('70000001', TEL_A)
    ayuda('ay1', id)
    await registrarAviso(env, 'ay1', co('2026-12-13T10:00'))
    await enviarAviso(env, 'ay1', co('2026-12-13T12:00'))
    expect(await procesarEntrante(env, entrante('Me pidieron algo', { boton: 'respuesta_cobro' }))).toBe('reporte')
    expect(contar(`SELECT COUNT(*) AS n FROM alertas WHERE ayuda_id = 'ay1' AND tipo = 'cobro_indebido' AND severidad = 'alta'`)).toBe(1)
    expect(contar(`SELECT COUNT(*) AS n FROM reportes_ciudadanos WHERE ayuda_id = 'ay1'`)).toBe(1)
    expect(contar(`SELECT COUNT(*) AS n FROM confirmaciones`)).toBe(0)
    expect(seguimiento('ay1').estado).not.toBe('pendiente')
    expect(TEXTOS.cobro('2026-0417')).toMatch(/Lo revisa la veeduría\. El número de tu caso es 2026-0417\./)
  })

  it('reportar: ¿qué pasó? «Llegó menos» pide el monto, «Me cobraron» va a la veeduría, «Otro» pide describirlo', async () => {
    const id = await beneficiario('70000001', TEL_A)
    ayuda('ay1', id, '2026-12-10')
    ayuda('ay2', id, '2026-12-09')
    ayuda('ay3', id, '2026-12-08')
    await procesarEntrante(env, entrante('CC 70000001'))
    await procesarEntrante(env, entrante('15/03/2010'))
    const elegir = async (n: string, opcion: string) => {
      await procesarEntrante(env, entrante('REPORTAR'))
      await procesarEntrante(env, entrante(n))
      return procesarEntrante(env, entrante(opcion))
    }
    expect(await elegir('1', '2')).toBe('confirmacion')
    expect(await procesarEntrante(env, entrante('$90.000'))).toBe('monto')
    expect(contar(`SELECT COUNT(*) AS n FROM confirmaciones WHERE ayuda_id = 'ay1' AND respuesta = 'menos' AND monto_reportado = 90000`)).toBe(1)
    expect(await elegir('2', '3')).toBe('reporte')
    expect(contar(`SELECT COUNT(*) AS n FROM alertas WHERE ayuda_id = 'ay2' AND tipo = 'cobro_indebido'`)).toBe(1)
    expect(await elegir('3', '4')).toBe('consulta')
    expect(await procesarEntrante(env, entrante('Me entregaron un kit dañado'))).toBe('reporte')
    expect(contar(`SELECT COUNT(*) AS n FROM reportes_ciudadanos WHERE ayuda_id = 'ay3'`)).toBe(1)
  })

  it('pago de demostración (prueba del jurado): recibe el aviso y su «no lo recibí» sale publicado para demo=1', async () => {
    const id = await beneficiario('70000001', TEL_A)
    db.prepare(
      `INSERT INTO ayudas (id, id_protegido, entidad_id, programa_id, monto, tipo, fecha, fuente, estado, municipio, es_agregada, sintetico)
       VALUES ('demo1', ?, 'e1', 'p1', 200000, 'transferencia', '2026-12-13', 'api', 'reportada', 'Cali', 0, 1)`
    ).run(id)
    expect(await registrarAviso(env, 'demo1', co('2026-12-13T10:00'))).toBe('pendiente')
    await procesarEntrante(env, entrante(`CONSULTAR ${await crearCodigoConsulta(env, 'CC', '70000001', EXPEDICION)}`))
    await procesarEntrante(env, entrante('No o incompleto', { boton: 'respuesta_no' }))
    await procesarEntrante(env, entrante('Nada', { boton: 'respuesta_nada' }))
    const al = db.prepare(`SELECT referencia_publica, titulo, municipio, estado_entrega FROM alertas WHERE ayuda_id = 'demo1' AND tipo = 'confirmacion_nada'`)
      .get() as { referencia_publica: string | null; titulo: string | null; municipio: string | null; estado_entrega: string | null }
    expect(al.referencia_publica).toMatch(/^REC-\d{4}$/)
    expect(al.titulo).toBe('La persona dice que no recibió el apoyo')
    expect(al.municipio).toBe('Cali')
    expect(al.estado_entrega).toBe('con_alerta')
  })

  it('una ayuda real nunca se publica (R11)', async () => {
    const id = await beneficiario('70000001', TEL_A)
    ayuda('real1', id)
    await procesarEntrante(env, entrante(`CONSULTAR ${await crearCodigoConsulta(env, 'CC', '70000001', EXPEDICION)}`))
    await procesarEntrante(env, entrante('nada'))
    expect(contar(`SELECT COUNT(*) AS n FROM alertas WHERE ayuda_id = 'real1'`)).toBeGreaterThan(0)
    expect(contar(`SELECT COUNT(*) AS n FROM alertas WHERE ayuda_id = 'real1' AND referencia_publica IS NOT NULL`)).toBe(0)
  })

  it('numeroCaso: año de Colombia y el id con 4 dígitos', () => {
    expect(numeroCaso(417, co('2026-12-13T10:00'))).toBe('2026-0417')
    expect(numeroCaso(7, Date.parse('2027-01-01T03:00:00Z'))).toBe('2026-0007')
  })

  it('una respuesta que no es Recibí todo / menos / nada repite la pregunta', async () => {
    const id = await beneficiario('70000001', TEL_A)
    ayuda('ay1', id)
    await procesarEntrante(env, entrante(`CONSULTAR ${await crearCodigoConsulta(env, 'CC', '70000001', EXPEDICION)}`))
    expect(await procesarEntrante(env, entrante('mmm'))).toBe('consulta')
    expect(contar(`SELECT COUNT(*) AS n FROM confirmaciones`)).toBe(0)
    expect(await procesarEntrante(env, entrante('todo'))).toBe('confirmacion')
  })

  it('leerFecha: día/mes/año, año-mes-día o en palabras; nunca futura ni inexistente', () => {
    expect(leerFecha('15/03/2010')).toBe('2010-03-15')
    expect(leerFecha('5-3-2010')).toBe('2010-03-05')
    expect(leerFecha('2010-03-15')).toBe('2010-03-15')
    expect(leerFecha('15 de marzo de 2010')).toBe('2010-03-15')
    expect(leerFecha('15 de Marzo del 2010')).toBe('2010-03-15')
    expect(leerFecha('31/02/2010')).toBeNull()
    expect(leerFecha('01/01/2999')).toBeNull()
    expect(leerFecha('ayer')).toBeNull()
  })

  it('validarFecha: dice qué está mal (formato, año corto, mes, día inexistente, futura)', () => {
    const err = (t: string) => { const v = validarFecha(t); return 'error' in v ? v.error : '' }
    expect(validarFecha('15/03/2010')).toEqual({ fecha: '2010-03-15' })
    expect(err('ayer')).toMatch(/^No entendí la fecha/)
    expect(err('15/03/10')).toMatch(/año completo/)
    expect(err('15/13/2010')).toMatch(/mes va de 1 a 12 y escribiste 13/)
    expect(err('31/02/2010')).toMatch(/febrero de 2010 no tiene día 31/)
    expect(err('01/01/2999')).toMatch(/posterior a hoy/)
    expect(err('01/01/1850')).toMatch(/anterior a 1900/)
  })

  it('validarNumero: formato según el tipo de documento', () => {
    const err = (tipo: string, t: string) => { const v = validarNumero(tipo, t); return 'error' in v ? v.error : '' }
    expect(validarNumero('CC', '70.000.001')).toEqual({ numero: '70000001' })
    expect(validarNumero('PA', 'ab 123456')).toEqual({ numero: 'AB123456' })
    expect(err('CC', '7000A001')).toMatch(/cédula de ciudadanía solo lleva números/)
    expect(err('CC', '12345678901')).toMatch(/entre 3 y 10 dígitos y escribiste 11/)
    expect(err('TI', '123456')).toMatch(/tarjeta de identidad tiene entre 10 y 11 dígitos/)
    expect(err('CC', '70*01')).toMatch(/solo puede llevar letras y números/)
    expect(err('PA', 'ABCDEF')).toMatch(/debe llevar números/)
  })

  it('un número mal escrito explica el error y se queda pidiendo el número', async () => {
    await beneficiario('70000001', TEL_A)
    expect(await procesarEntrante(env, entrante('CC 7000000100000'))).toBe('consulta')
    expect(consultas('datos_invalidos')).toBe(1)
    await procesarEntrante(env, entrante('70000001'))
    await procesarEntrante(env, entrante('31/02/2010'))
    expect(consultas('datos_invalidos')).toBe(2)
    await procesarEntrante(env, entrante('15/03/2010'))
    expect(consultas('sin_ayudas')).toBe(1)
  })

  it('leerTipoDocumento: id de la lista, número, sigla o título', () => {
    expect(leerTipoDocumento('x', 'tipo_doc_PPT')).toBe('PPT')
    expect(leerTipoDocumento('2', null)).toBe('CE')
    expect(leerTipoDocumento('3.', null)).toBe('TI')
    expect(leerTipoDocumento('pep', null)).toBe('PEP')
    expect(leerTipoDocumento('Cédula de ciudadanía', null)).toBe('CC')
    expect(leerTipoDocumento('7', null)).toBeNull()
    expect(leerTipoDocumento('x', 'tipo_doc_NIT')).toBeNull()
  })
})
