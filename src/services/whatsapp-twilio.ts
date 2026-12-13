/**
 * Mensajes entrantes de WhatsApp por Twilio (docs/superpowers/specs/2026-12-13-whatsapp-twilio-design.md):
 * respuesta a un aviso de pago, consulta de ayudas, BAJA y, si no es nada de eso, reporte ciudadano.
 *
 * Ni el teléfono, ni el documento, ni el texto se guardan o se registran: sólo el HMAC del teléfono, el
 * `id_protegido` y lo que se decidió. La conversación (qué se le preguntó) vive en KV 30 minutos.
 */
import { insertarReporte } from '../db/queries.ts'
import { timingSafeEqual } from '../lib/crypto.ts'
import { resumenError } from '../lib/errors.ts'
import { generarAlertasAyuda } from './alerts.ts'
import { cerrarSeguimiento, fechaLarga, pesos, revocarAvisos } from './avisos.ts'
import { hashFechaExpedicion, hashTelefono } from './beneficiarios.ts'
import { idProtegido } from './identity.ts'
import { enviarPlantilla, enviarTexto, plantillaValida } from './twilio.ts'
import { interpretarRespuesta, marcarProcesado, yaProcesado } from './whatsapp.ts'

/**
 * `boton`: el id del botón (`ButtonPayload`) o de la opción de la lista (`ListId`) que tocó la persona.
 * `respondeA`: el `MessageSid` del mensaje al que responde (Twilio `OriginalRepliedMessageSid`; lo trae un botón).
 */
export type EntranteTwilio = { sid: string; telefono: string; texto: string; boton: string | null; respondeA: string | null }

const SID = /^[A-Za-z0-9]{10,64}$/

/** Campos del formulario de Twilio. null si falta lo esencial o no es WhatsApp. */
export function leerEntrante(f: URLSearchParams): EntranteTwilio | null {
  const sid = f.get('MessageSid') ?? ''
  const from = f.get('From') ?? ''
  if (!SID.test(sid) || !/^whatsapp:\+\d{8,15}$/.test(from)) return null
  const respondeA = f.get('OriginalRepliedMessageSid') ?? ''
  return {
    sid,
    telefono: from.slice('whatsapp:+'.length),
    texto: (f.get('Body') ?? '').slice(0, 2000),
    boton: f.get('ButtonPayload') || f.get('ListId') || null,
    respondeA: SID.test(respondeA) ? respondeA : null
  }
}

/** `Authorization: Basic base64(twilio:<clave>)`, comparado sin corte temprano. */
export function autorizado(clave: string | undefined, header: string | undefined): boolean {
  if (!clave || !header?.startsWith('Basic ')) return false
  let dec = ''
  try {
    dec = atob(header.slice(6).trim())
  } catch {
    return false
  }
  return timingSafeEqual(dec, `twilio:${clave}`)
}

export const TEXTOS = {
  ayuda:
    'Hola, soy el asistente de Verídia. Para consultar tus ayudas escribe CONSULTAR. Para responder sobre un pago ' +
    'usa los botones del mensaje que te enviamos o escribe TODO, MENOS o NADA. Para no recibir más mensajes escribe BAJA.',
  pedirTipo:
    'Para consultar tus ayudas, elige tu tipo de documento. Solo lo usamos para buscar tus ayudas y no lo guardamos.\n' +
    'Responde con el número de la opción:\n' +
    '1. Cédula de ciudadanía\n2. Cédula de extranjería\n3. Tarjeta de identidad\n' +
    '4. Permiso especial (PEP)\n5. Permiso temporal (PPT)\n6. Pasaporte',
  tipoInvalido: 'No entendí la opción. Responde con un número del 1 al 6 o elige tu tipo de documento en la lista.',
  pedirNumero: (tipo: string) => `Escribe el número de tu ${NOMBRE_TIPO[tipo] ?? 'documento'}, sin puntos ni espacios.`,
  numeroInvalido: 'No entendí el número. Escríbelo sin puntos ni espacios, por ejemplo 1234567890.',
  documentoInvalido: 'No entendí el documento. Escribe CONSULTAR para empezar de nuevo.',
  pedirFecha: 'Ahora escribe la fecha de expedición de tu documento (día/mes/año), por ejemplo 15/03/2010.',
  fechaInvalida: 'No entendí la fecha. Escríbela así: día/mes/año, por ejemplo 15/03/2010.',
  codigoVencido: 'Ese código ya se usó o venció. Vuelve a la página de consulta o escribe CONSULTAR.',
  noCoincide:
    'No encontramos ayudas con ese documento, esa fecha de expedición y este número de WhatsApp. Revisa los datos; ' +
    'si crees que es un error, comunícate con la entidad que te inscribió.',
  sinAyudas: 'Estás registrado, pero todavía no hay pagos a tu nombre.',
  todo: '¡Gracias! Registramos que recibiste el pago completo.',
  pedirMonto: 'Gracias. ¿Cuánto recibiste? Escribe solo el valor, por ejemplo 800000.',
  menos: (m: number) => `Gracias. Registramos que recibiste ${pesos(m)}. La entidad revisará la diferencia.`,
  nada: 'Gracias por avisar. Registramos que no recibiste el pago; la entidad lo revisará.',
  baja: 'Listo, no te enviaremos más mensajes sobre tus pagos.',
  reporte: 'Gracias, recibimos tu mensaje.'
}

const ESTADO_LEGIBLE: Record<string, string> = {
  reportada: 'por confirmar',
  confirmada: 'confirmado por ti',
  verificada: 'verificado',
  en_disputa: 'en revisión'
}

/** Tipos de documento en el orden de la lista (`tipo_doc_CC`…) y del menú de texto (1…6). */
const TIPOS_DOC = ['CC', 'CE', 'TI', 'PEP', 'PPT', 'PA'] as const
const NOMBRE_TIPO: Record<string, string> = {
  CC: 'cédula de ciudadanía', CE: 'cédula de extranjería', TI: 'tarjeta de identidad',
  PEP: 'Permiso Especial de Permanencia', PPT: 'Permiso por Protección Temporal', PA: 'pasaporte'
}
const TITULO_TIPO: Record<string, string> = {
  'cedula de ciudadania': 'CC', 'cedula de extranjeria': 'CE', 'tarjeta de identidad': 'TI',
  'permiso especial (pep)': 'PEP', 'permiso temporal (ppt)': 'PPT', pasaporte: 'PA'
}

const normal = (t: string) => t.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim()
const DOC = /^(CC|CE|TI|PEP|PPT|PA)\s*([0-9A-Za-z.\- ]{3,20})$/i
/** Sin conversación abierta, un mensaje cuenta como documento sólo si el número trae al menos 5 dígitos. */
const pareceDocumento = (numero: string) => (numero.match(/\d/g)?.length ?? 0) >= 5
const TTL_S = 30 * 60

/** `documento`: conversaciones abiertas antes de la lista de tipos (esperan «CC 123…»); vencen en 30 min. */
type Conversacion =
  | { paso: 'documento' }
  | { paso: 'tipo' }
  | { paso: 'numero'; tipo: string }
  | { paso: 'fecha'; tipo: string; numero: string }
  | { paso: 'monto'; confirmacionId: number }

/** La opción elegida: el id de la lista, el número del menú (1…6), la sigla o el título de la opción. */
export function leerTipoDocumento(texto: string, boton: string | null): string | null {
  const id = /^tipo_doc_([A-Z]{2,3})$/.exec(boton ?? '')?.[1]
  if (id && (TIPOS_DOC as readonly string[]).includes(id)) return id
  const t = normal(texto).replace(/[.)]$/, '')
  if (/^[1-6]$/.test(t)) return TIPOS_DOC[Number(t) - 1]!
  const sigla = t.toUpperCase()
  if ((TIPOS_DOC as readonly string[]).includes(sigla)) return sigla
  return TITULO_TIPO[t] ?? null
}

const MESES: Record<string, number> = {
  enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6, julio: 7, agosto: 8, septiembre: 9, setiembre: 9,
  octubre: 10, noviembre: 11, diciembre: 12
}

/** Fecha de expedición escrita a mano → `AAAA-MM-DD`: `15/03/2010`, `15-3-2010`, `2010-03-15` o `15 de marzo de 2010`. */
export function leerFecha(texto: string): string | null {
  const t = normal(texto).replace(/\s+/g, ' ')
  let a: number, m: number, d: number
  let r = /^(\d{1,2})[/.\- ](\d{1,2})[/.\- ](\d{4})$/.exec(t)
  if (r) [d, m, a] = [Number(r[1]), Number(r[2]), Number(r[3])]
  else if ((r = /^(\d{4})[/.\-](\d{1,2})[/.\-](\d{1,2})$/.exec(t))) [a, m, d] = [Number(r[1]), Number(r[2]), Number(r[3])]
  else if ((r = /^(\d{1,2}) de ([a-z]+) (?:de |del )?(\d{4})$/.exec(t)) && MESES[r[2]!]) [d, m, a] = [Number(r[1]), MESES[r[2]!]!, Number(r[3])]
  else return null
  const iso = `${a}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
  const f = new Date(`${iso}T00:00:00Z`)
  if (Number.isNaN(f.getTime()) || f.toISOString().slice(0, 10) !== iso) return null
  return iso >= '1900-01-01' && iso <= new Date().toISOString().slice(0, 10) ? iso : null
}

/** Número de documento sin puntos, guiones ni espacios: 3 a 20 letras o dígitos. */
function leerNumero(texto: string): string | null {
  const n = texto.replace(/[\s.\-]/g, '')
  return /^[0-9A-Za-z]{3,20}$/.test(n) && pareceDocumento(n) ? n : null
}
const llave = (telHash: string) => `wa-conv:${telHash}`

async function leerConv(kv: KVNamespace, telHash: string): Promise<Conversacion | null> {
  try {
    return (await kv.get(llave(telHash), 'json')) as Conversacion | null
  } catch {
    return null
  }
}
async function guardarConv(kv: KVNamespace, telHash: string, c: Conversacion | null): Promise<void> {
  try {
    if (c) await kv.put(llave(telHash), JSON.stringify(c), { expirationTtl: TTL_S })
    else await kv.delete(llave(telHash))
  } catch (err) {
    console.error('whatsapp-twilio: KV', resumenError(err))
  }
}

/** Responde con texto libre y deja el envío registrado (sin el texto). */
async function responder(env: Env, m: EntranteTwilio, texto: string, tipo: 'acuse' | 'respuesta_consulta', idProt: string | null, ayudaId: string | null = null) {
  let sid: string | null = null
  let estado = 'fallido'
  let error: string | null = null
  try {
    const r = await enviarTexto(env, m.telefono, texto)
    sid = r.sid
    estado = r.simulado ? 'simulado' : 'enviado'
  } catch (err) {
    error = (err instanceof Error ? err.message : 'error').slice(0, 300)
  }
  await env.DB.prepare(
    `INSERT INTO notificaciones (ayuda_id, id_protegido, tipo, twilio_sid, estado, error, creada_en) VALUES (?,?,?,?,?,?,?)`
  ).bind(ayudaId, idProt, tipo, sid, estado, error, new Date().toISOString()).run()
}

/** Beneficiarios registrados con ese teléfono (un número puede ser de varios, p. ej. un hogar). */
async function beneficiariosDelTelefono(env: Env, telHash: string): Promise<string[]> {
  const r = await env.DB.prepare('SELECT id_protegido FROM beneficiarios WHERE telefono_hash = ? LIMIT 50')
    .bind(telHash).all<{ id_protegido: string }>()
  return r.results.map((b) => b.id_protegido)
}

type Destino = { idProt: string | null; ayudaId: string | null }

/**
 * La ayuda a la que se refiere una respuesta:
 * 1. la del aviso al que responde (`respondeA`), si ese aviso fue a un beneficiario con este teléfono;
 * 2. si el teléfono es de un solo beneficiario, su ayuda pendiente de confirmar más reciente;
 * 3. si es de varios, la única ayuda pendiente entre todos ellos (si hay más de una, no se adivina).
 */
async function ayudaDeLaRespuesta(env: Env, telHash: string, respondeA: string | null): Promise<Destino> {
  if (respondeA) {
    const r = await env.DB.prepare(
      `SELECT n.ayuda_id, a.id_protegido FROM notificaciones n JOIN ayudas a ON a.id = n.ayuda_id
       JOIN beneficiarios b ON b.id_protegido = a.id_protegido
       WHERE n.twilio_sid = ? AND n.tipo IN ('pago_registrado','recordatorio') AND b.telefono_hash = ?`
    ).bind(respondeA, telHash).first<{ ayuda_id: string; id_protegido: string }>()
    if (r) return { idProt: r.id_protegido, ayudaId: r.ayuda_id }
  }
  const ids = await beneficiariosDelTelefono(env, telHash)
  if (ids.length > 1) {
    const pend = await env.DB.prepare(
      `SELECT a.id, a.id_protegido FROM seguimiento_confirmacion s JOIN ayudas a ON a.id = s.ayuda_id
       WHERE s.estado = 'pendiente' AND a.id_protegido IN (${ids.map(() => '?').join(',')}) LIMIT 2`
    ).bind(...ids).all<{ id: string; id_protegido: string }>()
    return pend.results.length === 1 ? { idProt: pend.results[0]!.id_protegido, ayudaId: pend.results[0]!.id } : { idProt: null, ayudaId: null }
  }
  if (ids.length !== 1) return { idProt: null, ayudaId: null }
  const idProt = ids[0]!
  const a = await env.DB.prepare(
    `SELECT a.id FROM ayudas a LEFT JOIN seguimiento_confirmacion s ON s.ayuda_id = a.id
     WHERE a.id_protegido = ? AND a.estado IN ('reportada','confirmada')
     ORDER BY (s.estado = 'pendiente') DESC, a.fecha DESC, a.rowid DESC LIMIT 1`
  ).bind(idProt).first<{ id: string }>()
  return { idProt, ayudaId: a?.id ?? null }
}

export type ResultadoTwilio = 'confirmacion' | 'monto' | 'consulta' | 'baja' | 'reporte' | 'ayuda'

export async function procesarEntrante(env: Env, m: EntranteTwilio): Promise<ResultadoTwilio> {
  const telHash = await hashTelefono(env, m.telefono)
  const t = normal(m.texto)
  const conv = await leerConv(env.CACHE, telHash)

  if (t === 'baja' || t === 'stop') {
    // todos los beneficiarios con este número: la respuesta promete que no le llega nada más
    const ids = await beneficiariosDelTelefono(env, telHash)
    for (const id of ids) await revocarAvisos(env, id)
    await guardarConv(env.CACHE, telHash, null)
    await responder(env, m, TEXTOS.baja, 'acuse', ids.length === 1 ? ids[0]! : null)
    return 'baja'
  }

  // un botón (o TODO / MENOS / NADA) es una respuesta al aviso aunque haya una consulta a medias
  const r = (m.boton ? interpretarRespuesta(m.boton) : null) ?? interpretarRespuesta(m.texto)
  const doc = DOC.exec(m.texto.trim())

  // consulta de ayudas: «consultar…» abre la conversación con la lista de tipos de documento; luego se piden el número y
  // la fecha de expedición. «CONSULTAR <código>» viene del portal, que ya pidió los tres datos. Un mensaje que ya es
  // «CC 123…» también es una consulta (si la conversación venció, no debe quedar guardado como reporte).
  const codigo = CODIGO_PORTAL.exec(m.texto.trim())?.[1]?.toUpperCase()
  const enConsulta = conv !== null && conv.paso !== 'monto' && !r
  if (codigo || t.startsWith('consultar') || enConsulta || (doc && pareceDocumento(doc[2]!))) {
    if (codigo) {
      await guardarConv(env.CACHE, telHash, null)
      const pre = await tomarCodigo(env.CACHE, codigo)
      if (!pre) {
        await registrarConsulta(env, telHash, null, 'datos_invalidos')
        await responder(env, m, TEXTOS.codigoVencido, 'respuesta_consulta', null)
        return 'consulta'
      }
      return responderAyudas(env, m, telHash, pre.idProt, pre.fechaHash)
    }
    if (doc && pareceDocumento(doc[2]!)) {
      await guardarConv(env.CACHE, telHash, { paso: 'fecha', tipo: doc[1]!.toUpperCase(), numero: doc[2]! })
      await responder(env, m, TEXTOS.pedirFecha, 'respuesta_consulta', null)
      return 'consulta'
    }
    const sigue = !t.startsWith('consultar')
    if (sigue && conv?.paso === 'fecha') {
      const f = leerFecha(m.texto)
      if (!f) {
        await guardarConv(env.CACHE, telHash, conv)
        await registrarConsulta(env, telHash, null, 'datos_invalidos')
        await responder(env, m, TEXTOS.fechaInvalida, 'respuesta_consulta', null)
        return 'consulta'
      }
      await guardarConv(env.CACHE, telHash, null)
      const idProt = await idProtegido(env, conv.tipo, conv.numero)
      return responderAyudas(env, m, telHash, idProt, await hashFechaExpedicion(env, idProt, f))
    }
    if (sigue && conv?.paso === 'numero') {
      const n = leerNumero(m.texto)
      if (!n) {
        await guardarConv(env.CACHE, telHash, conv)
        await registrarConsulta(env, telHash, null, 'datos_invalidos')
        await responder(env, m, TEXTOS.numeroInvalido, 'respuesta_consulta', null)
        return 'consulta'
      }
      await guardarConv(env.CACHE, telHash, { paso: 'fecha', tipo: conv.tipo, numero: n })
      await responder(env, m, TEXTOS.pedirFecha, 'respuesta_consulta', null)
      return 'consulta'
    }
    if (sigue && conv?.paso === 'tipo') {
      const elegido = leerTipoDocumento(m.texto, m.boton)
      if (!elegido) {
        await guardarConv(env.CACHE, telHash, conv)
        await responder(env, m, TEXTOS.tipoInvalido, 'respuesta_consulta', null)
        return 'consulta'
      }
      await guardarConv(env.CACHE, telHash, { paso: 'numero', tipo: elegido })
      await responder(env, m, TEXTOS.pedirNumero(elegido), 'respuesta_consulta', null)
      return 'consulta'
    }
    if (sigue && conv?.paso === 'documento') {
      await guardarConv(env.CACHE, telHash, null)
      await registrarConsulta(env, telHash, null, 'datos_invalidos')
      await responder(env, m, TEXTOS.documentoInvalido, 'respuesta_consulta', null)
      return 'consulta'
    }
    await guardarConv(env.CACHE, telHash, { paso: 'tipo' })
    await pedirTipo(env, m)
    return 'consulta'
  }

  // «recibí menos»: el siguiente número es lo que recibió
  if (conv?.paso === 'monto' && !r) {
    const n = Number(m.texto.replace(/[^\d]/g, ''))
    if (Number.isSafeInteger(n) && n > 0) {
      const c = await env.DB.prepare('UPDATE confirmaciones SET monto_reportado = ? WHERE id = ? RETURNING ayuda_id')
        .bind(n, conv.confirmacionId).first<{ ayuda_id: string }>()
      await guardarConv(env.CACHE, telHash, null)
      // con el monto ya se puede evaluar la regla confirmacion_menos
      if (c) await generarAlertasAyuda(env, c.ayuda_id)
      await responder(env, m, TEXTOS.menos(n), 'acuse', null, c?.ayuda_id ?? null)
      return 'monto'
    }
  }

  if (r) {
    const { idProt, ayudaId } = await ayudaDeLaRespuesta(env, telHash, m.respondeA)
    if (idProt && ayudaId) {
      if (conv) await guardarConv(env.CACHE, telHash, null)
      const c = await env.DB.prepare(
        `INSERT INTO confirmaciones (ayuda_id, canal, respuesta, monto_reportado, fecha) VALUES (?, 'whatsapp', ?, ?, ?) RETURNING id`
      ).bind(ayudaId, r.respuesta, r.montoReportado, new Date().toISOString().slice(0, 10)).first<{ id: number }>()
      await env.DB.prepare(`UPDATE ayudas SET estado = ? WHERE id = ? AND estado IN ('reportada','confirmada','en_disputa')`)
        .bind(r.respuesta === 'todo' ? 'confirmada' : 'en_disputa', ayudaId).run()
      await cerrarSeguimiento(env, ayudaId)
      await generarAlertasAyuda(env, ayudaId)
      if (r.respuesta === 'menos' && r.montoReportado === null && c) {
        await guardarConv(env.CACHE, telHash, { paso: 'monto', confirmacionId: c.id })
        await responder(env, m, TEXTOS.pedirMonto, 'acuse', idProt, ayudaId)
      } else {
        const texto = r.respuesta === 'todo' ? TEXTOS.todo : r.respuesta === 'nada' ? TEXTOS.nada : TEXTOS.menos(r.montoReportado ?? 0)
        await responder(env, m, texto, 'acuse', idProt, ayudaId)
      }
      return 'confirmacion'
    }
  }

  if (!t || t === 'hola' || t === 'menu' || t === 'ayuda') {
    await responder(env, m, TEXTOS.ayuda, 'acuse', null)
    return 'ayuda'
  }
  await insertarReporte(env, { canal: 'whatsapp', texto: m.texto, telefonoHash: telHash })
  await responder(env, m, TEXTOS.reporte, 'acuse', null)
  return 'reporte'
}

/**
 * Lista de tipos de documento (`TWILIO_PLANTILLA_TIPO_DOC`, una lista de Twilio que sólo va dentro de la conversación,
 * sin aprobación de Meta). Sin ella, o si falla, el mismo menú en texto numerado.
 */
async function pedirTipo(env: Env, m: EntranteTwilio) {
  if (plantillaValida(env.TWILIO_PLANTILLA_TIPO_DOC)) {
    try {
      const r = await enviarPlantilla(env, m.telefono, env.TWILIO_PLANTILLA_TIPO_DOC, {})
      await env.DB.prepare(
        `INSERT INTO notificaciones (ayuda_id, id_protegido, tipo, plantilla, twilio_sid, estado, creada_en) VALUES (NULL, NULL, 'respuesta_consulta', ?, ?, ?, ?)`
      ).bind(env.TWILIO_PLANTILLA_TIPO_DOC, r.sid, r.simulado ? 'simulado' : 'enviado', new Date().toISOString()).run()
      return
    } catch (err) {
      console.error('whatsapp-twilio: la lista de tipos falló; va el menú en texto', resumenError(err))
    }
  }
  await responder(env, m, TEXTOS.pedirTipo, 'respuesta_consulta', null)
}

/** Las ayudas de `idProt`, sólo si el documento, la fecha de expedición y el teléfono coinciden con la inscripción. */
async function responderAyudas(
  env: Env,
  m: EntranteTwilio,
  telHash: string,
  idProt: string,
  fechaHash: string
): Promise<ResultadoTwilio> {
  const b = await env.DB.prepare('SELECT telefono_hash, fecha_expedicion_hash FROM beneficiarios WHERE id_protegido = ?')
    .bind(idProt).first<{ telefono_hash: string | null; fecha_expedicion_hash: string | null }>()
  // tienen que cuadrar el documento, la fecha de expedición y el número de WhatsApp inscritos
  if (!b || b.telefono_hash !== telHash || !b.fecha_expedicion_hash || !timingSafeEqual(b.fecha_expedicion_hash, fechaHash)) {
    await registrarConsulta(env, telHash, null, 'no_coincide')
    await responder(env, m, TEXTOS.noCoincide, 'respuesta_consulta', null)
    return 'consulta'
  }
  const ayudas = await env.DB.prepare(
    `SELECT p.nombre AS programa, a.monto, a.fecha, a.estado FROM ayudas a LEFT JOIN programas p ON p.id = a.programa_id
     WHERE a.id_protegido = ? AND a.es_agregada = 0 ORDER BY a.fecha DESC LIMIT 10`
  ).bind(idProt).all<{ programa: string | null; monto: number | null; fecha: string | null; estado: string }>()
  if (!ayudas.results.length) {
    await registrarConsulta(env, telHash, idProt, 'sin_ayudas')
    await responder(env, m, TEXTOS.sinAyudas, 'respuesta_consulta', idProt)
    return 'consulta'
  }
  const lineas = ayudas.results.map(
    (a) => `• ${a.programa ?? 'Ayuda'}: ${pesos(a.monto ?? 0)} del ${fechaLarga(a.fecha)} (${ESTADO_LEGIBLE[a.estado] ?? a.estado})`
  )
  const porConfirmar = ayudas.results.filter((a) => a.estado === 'reportada').length
  const texto = ['Estas son tus ayudas registradas:', ...lineas,
    ...(porConfirmar ? [`Tienes ${porConfirmar} pago(s) por confirmar: responde TODO, MENOS o NADA.`] : [])].join('\n')
  await registrarConsulta(env, telHash, idProt, 'respondida')
  await responder(env, m, texto, 'respuesta_consulta', idProt)
  return 'consulta'
}

// ------------------------------------------------------------ código de un solo uso del portal

/** «CONSULTAR K7M2QX»: el mensaje que arma el portal (sin documento ni fecha en el enlace). */
const CODIGO_PORTAL = /^consultar\s+([A-Za-z0-9]{6})$/i
// 32 símbolos (256 es múltiplo): cada uno igual de probable; sin I, O, 0 ni 1
const ALFABETO_CODIGO = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
export const TTL_CODIGO_S = 15 * 60
const llaveCodigo = (codigo: string) => `wa-pre:${codigo}`

/**
 * El portal manda tipo, número y fecha de expedición; aquí sólo quedan el `id_protegido` y el HMAC de la fecha, en KV,
 * 15 minutos, bajo un código de 6 caracteres. La respuesta es la misma exista o no la persona.
 */
export async function crearCodigoConsulta(env: Env, tipo: string, numero: string, fecha: string): Promise<string> {
  const idProt = await idProtegido(env, tipo, numero)
  const fechaHash = await hashFechaExpedicion(env, idProt, fecha)
  const azar = crypto.getRandomValues(new Uint8Array(6))
  const codigo = [...azar].map((b) => ALFABETO_CODIGO[b % ALFABETO_CODIGO.length]).join('')
  await env.CACHE.put(llaveCodigo(codigo), JSON.stringify({ idProt, fechaHash }), { expirationTtl: TTL_CODIGO_S })
  return codigo
}

/** Lee y borra el código (un solo uso). */
async function tomarCodigo(kv: KVNamespace, codigo: string): Promise<{ idProt: string; fechaHash: string } | null> {
  try {
    const v = (await kv.get(llaveCodigo(codigo), 'json')) as { idProt: string; fechaHash: string } | null
    if (v) await kv.delete(llaveCodigo(codigo))
    return v
  } catch (err) {
    console.error('whatsapp-twilio: KV del código', resumenError(err))
    return null
  }
}

async function registrarConsulta(env: Env, telHash: string, idProt: string | null, resultado: string) {
  await env.DB.prepare('INSERT INTO consultas_whatsapp (telefono_hash, id_protegido, resultado, creada_en) VALUES (?,?,?,?)')
    .bind(telHash, idProt, resultado, new Date().toISOString()).run()
}

/** Idempotente por `MessageSid`: Twilio reintenta si no respondemos a tiempo. */
export async function procesarWebhookTwilio(env: Env, m: EntranteTwilio): Promise<ResultadoTwilio | 'duplicado'> {
  if (await yaProcesado(env.CACHE, m.sid)) return 'duplicado'
  const r = await procesarEntrante(env, m)
  await marcarProcesado(env.CACHE, m.sid)
  return r
}

const ESTADOS: Record<string, string> = {
  sent: 'enviado', delivered: 'entregado', read: 'leido', failed: 'fallido', undelivered: 'fallido'
}

/** Estado de un mensaje enviado (`MessageStatus`) → `notificaciones.estado`. Nunca retrocede de leído a entregado. */
export async function actualizarEstado(env: Env, f: URLSearchParams): Promise<boolean> {
  const sid = f.get('MessageSid') ?? ''
  const estado = ESTADOS[f.get('MessageStatus') ?? '']
  if (!/^[A-Za-z0-9]{10,64}$/.test(sid) || !estado) return false
  const error = f.get('ErrorCode') ? `twilio ${f.get('ErrorCode')}`.slice(0, 40) : null
  const orden = "CASE estado WHEN 'enviado' THEN 1 WHEN 'entregado' THEN 2 WHEN 'leido' THEN 3 ELSE 0 END"
  const nuevo = `CASE '${estado}' WHEN 'enviado' THEN 1 WHEN 'entregado' THEN 2 WHEN 'leido' THEN 3 ELSE 9 END`
  const r = await env.DB.prepare(
    `UPDATE notificaciones SET estado = ?, error = COALESCE(?, error), actualizada_en = ?
     WHERE twilio_sid = ? AND (${nuevo} = 9 OR ${nuevo} > ${orden})`
  ).bind(estado, error, new Date().toISOString(), sid).run()
  return r.meta.changes > 0
}
