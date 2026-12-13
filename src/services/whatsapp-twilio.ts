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
import { publicarAlertasDemo } from './alertas-demo.ts'
import { cerrarSeguimiento, fechaLarga, pesos, revocarAvisos } from './avisos.ts'
import { hashFechaExpedicion, hashTelefono } from './beneficiarios.ts'
import { idProtegido } from './identity.ts'
import { BSUID, enviarPlantilla, enviarTexto, plantillaValida } from './twilio.ts'
import { interpretarRespuesta, marcarProcesado, yaProcesado } from './whatsapp.ts'

/**
 * `boton`: el id del botón (`ButtonPayload`) o de la opción de la lista (`ListId`) que tocó la persona.
 * `respondeA`: el `MessageSid` del mensaje al que responde (Twilio `OriginalRepliedMessageSid`; lo trae un botón).
 * `media`: el tipo del primer adjunto (`MediaContentType0`: audio, imagen, documento…), si trae alguno.
 */
export type EntranteTwilio = {
  sid: string
  telefono: string
  texto: string
  boton: string | null
  respondeA: string | null
  media?: string | null
}

const SID = /^[A-Za-z0-9]{10,64}$/

/** Campos del formulario de Twilio. null si falta lo esencial o no es WhatsApp. */
export function leerEntrante(f: URLSearchParams): EntranteTwilio | null {
  const sid = f.get('MessageSid') ?? ''
  const from = f.get('From') ?? ''
  // número (`whatsapp:+57…`) o, si la persona usa nombre de usuario, su BSUID (`whatsapp:CO.1033…`)
  const numero = /^whatsapp:\+\d{8,15}$/.test(from)
  if (!SID.test(sid) || (!numero && !(from.startsWith('whatsapp:') && BSUID.test(from.slice('whatsapp:'.length))))) return null
  const respondeA = f.get('OriginalRepliedMessageSid') ?? ''
  return {
    sid,
    telefono: from.slice(numero ? 'whatsapp:+'.length : 'whatsapp:'.length),
    texto: (f.get('Body') ?? '').slice(0, 2000),
    boton: f.get('ButtonPayload') || f.get('ListId') || null,
    respondeA: SID.test(respondeA) ? respondeA : null,
    media: Number(f.get('NumMedia') ?? '0') > 0 ? (f.get('MediaContentType0') ?? 'desconocido').slice(0, 100) : null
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
  menu:
    'Hola, soy el asistente de Verídia. ¿Qué quieres hacer?\nResponde con el número de la opción:\n' +
    '1. Consultar mis ayudas\n2. Reportar un problema',
  volverMenu: 'Escribe MENÚ para volver al inicio.',
  sinAudio: 'Por ahora no podemos escuchar audios. Escríbenos en un mensaje de texto, por favor.',
  soloTexto: 'Por ahora solo podemos leer mensajes de texto. Escríbenos en un mensaje de texto, por favor.',
  reinicio: 'No pude entender tus respuestas. Empecemos de nuevo.',
  menuInvalido: 'Responde 1 para consultar tus ayudas o 2 para reportar un problema con una ayuda.',
  introReporte: 'Para reportar un problema con una ayuda, primero buscamos tus ayudas con tus datos.',
  pedirTipo:
    'Para consultar tus ayudas, elige tu tipo de documento. Solo lo usamos para buscar tus ayudas y no lo guardamos.\n' +
    'Responde con el número de la opción:\n' +
    '1. Cédula de ciudadanía\n2. Cédula de extranjería\n3. Tarjeta de identidad\n' +
    '4. Permiso especial (PEP)\n5. Permiso temporal (PPT)\n6. Pasaporte\n7. Volver al menú',
  tipoInvalido: 'No entendí la opción. Responde con un número del 1 al 7 o elige tu tipo de documento en la lista.',
  pedirNumero: (tipo: string) =>
    `Escribe el número de tu ${NOMBRE_TIPO[tipo] ?? 'documento'}, sin puntos ni espacios. Escribe MENÚ para volver al inicio.`,
  pedirFecha:
    'Ahora escribe la fecha de expedición de tu documento (día/mes/año), por ejemplo 15/03/2010. ' +
    'Escribe MENÚ para volver al inicio.',
  /** Datos de demostración (`beneficiarios.sintetico = 1`) consultados desde otro WhatsApp. */
  demoOtroNumero:
    'Este WhatsApp no es el número inscrito para ese documento. Normalmente aquí no te mostraríamos nada, pero como es ' +
    'una cuenta de demostración, te dejamos seguir para que puedas probar.',
  codigoVencido: 'Ese código ya se usó o venció. Vuelve a la página de consulta o escribe CONSULTAR.',
  /** `datos`: «para la cédula de ciudadanía 123…, con fecha de expedición 15/03/2010 y este número de WhatsApp». */
  noCoincide: (datos: string) =>
    `No encontramos registros ${datos}. Revisa si escribiste bien los datos e inténtalo de nuevo. Si deberías tener ` +
    'ayudas registradas, reporta un error.\nResponde 1 para intentar de nuevo, 2 para reportar un error o escribe MENÚ ' +
    'para volver al inicio.',
  errorInvalido: 'Responde 1 para intentar de nuevo o 2 para reportar un error.',
  pedirErrorInscripcion:
    'Cuéntanos en un solo mensaje qué está mal; por ejemplo, si no te inscribiste o si un dato no es tuyo. No incluyas ' +
    'tu número de documento. Escribe MENÚ para volver al inicio.',
  pedirError:
    'Cuéntanos en un solo mensaje qué pasó; por ejemplo, qué entidad te inscribió y desde cuándo. No incluyas tu número ' +
    'de documento. Escribe MENÚ para volver al inicio.',
  sinAyudas: 'Estás registrado, pero todavía no hay pagos a tu nombre.',
  todo: '¡Gracias! Registramos que recibiste el pago completo.',
  pedirMonto: 'Gracias. ¿Cuánto recibiste? Escribe solo el valor, por ejemplo 800000.',
  menos: (m: number) => `Gracias. Registramos que recibiste ${pesos(m)}. La entidad revisará la diferencia.`,
  menosCaso: (m: number, caso: string) =>
    `Gracias. Registramos que recibiste ${pesos(m)} y generamos una alerta por la diferencia. El número de tu caso es ` +
    `${caso}. Escribe MENÚ si necesitas algo más.`,
  nada: 'Gracias por avisar. Registramos que no recibiste el pago; la entidad lo revisará.',
  baja: 'Listo, no te enviaremos más mensajes sobre tus pagos.',
  confirmarAyuda: (ayuda: string) =>
    `¿Recibiste ${ayuda}? Responde SÍ si la recibiste completa, NO si no o incompleta, o COBRO si te pidieron algo a cambio.`,
  recibioAlgo: 'Gracias por avisar. ¿Recibiste algo? Responde NADA si no recibiste nada o PARTE si recibiste una parte.',
  quePaso: (ayuda: string) =>
    [`¿Qué pasó con ${ayuda}? Responde con el número de la opción:`, '1. No llegó', '2. Llegó menos', '3. Me cobraron algo',
      '4. Otro', 'Escribe MENÚ para volver al inicio.'].join('\n'),
  quePasoInvalido: 'Responde con un número del 1 al 4.',
  pedirOtro: 'Cuéntanos en un solo mensaje qué pasó con esa ayuda. No incluyas tu número de documento. Escribe MENÚ para volver al inicio.',
  cobro: (caso: string) =>
    `Recibimos tu reporte de que te pidieron algo a cambio. Lo revisa la veeduría. El número de tu caso es ${caso}. ` +
    'Verídia nunca te pide dinero. Escribe MENÚ si necesitas algo más.',
  elegirAyuda: (lineas: string[]) =>
    ['¿Con cuál ayuda tuviste un problema? Responde con el número:', ...lineas, 'Escribe MENÚ para volver al inicio.'].join('\n'),
  elegirInvalido: (n: number) => `Responde con un número del 1 al ${n}.`,
  noRecibida: (ayuda: string, caso: string) =>
    `Gracias por avisar. Registramos que no recibiste ${ayuda} y generamos una alerta. El número de tu caso es ${caso}. ` +
    'Escribe MENÚ si necesitas algo más.',
  pedirDescripcion:
    'Describe en un solo mensaje qué ayuda esperabas, de qué entidad y desde cuándo. No incluyas tu número de documento. ' +
    'Escribe MENÚ para volver al inicio.',
  sinAyudasReporte:
    'No hay ayudas registradas a tu nombre. Describe en un solo mensaje qué ayuda esperabas, de qué entidad y desde ' +
    'cuándo. No incluyas tu número de documento.',
  noCoincideReporte:
    'No encontramos ayudas con ese documento, esa fecha de expedición y este número de WhatsApp. Si quieres, describe ' +
    'en un solo mensaje qué ayuda esperabas, de qué entidad y desde cuándo; la revisarán. No incluyas tu número de documento.',
  reporte: (caso: string) =>
    `Gracias, recibimos tu reporte y quedó registrado. El número de tu caso es ${caso}. Escribe MENÚ si necesitas algo más.`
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

/** Número de caso para la persona: año (Colombia) y el id del reporte con 4 dígitos, p. ej. 2026-0417. */
export const numeroCaso = (id: number, ahoraMs = Date.now()) =>
  `${new Date(ahoraMs - 5 * 3_600_000).getUTCFullYear()}-${String(id).padStart(4, '0')}`

type Accion =
  | { tipo: 'respuesta'; respuesta: 'todo' | 'menos' | 'nada'; monto: number | null }
  | { tipo: 'no' }
  | { tipo: 'cobro' }

/**
 * Respuesta a «¿Lo recibiste completo?»: botones Sí, completo / No o incompleto / Me pidieron algo y, tras «No», Nada /
 * Una parte; también los de los avisos anteriores (Recibí todo / menos / No lo recibí) y en texto SÍ, NO, COBRO, NADA,
 * PARTE, TODO, MENOS. Mientras se describe un reporte, el texto es la descripción.
 */
export function leerAccion(texto: string, boton: string | null, describiendo: boolean): Accion | null {
  if (boton === 'respuesta_no') return { tipo: 'no' }
  if (boton === 'respuesta_cobro') return { tipo: 'cobro' }
  if (boton === 'respuesta_si') return { tipo: 'respuesta', respuesta: 'todo', monto: null }
  if (boton === 'respuesta_parte') return { tipo: 'respuesta', respuesta: 'menos', monto: null }
  const desdeBoton = boton ? interpretarRespuesta(boton) : null
  if (desdeBoton) return { tipo: 'respuesta', respuesta: desdeBoton.respuesta, monto: desdeBoton.montoReportado }
  if (boton || describiendo) return null
  const t = normal(texto).replace(/[.!]+$/, '')
  if (t === 'si') return { tipo: 'respuesta', respuesta: 'todo', monto: null }
  if (t === 'no') return { tipo: 'no' }
  if (t === 'cobro' || t.startsWith('me pidieron') || t.startsWith('me cobraron')) return { tipo: 'cobro' }
  if (t === 'parte' || t === 'una parte') return { tipo: 'respuesta', respuesta: 'menos', monto: null }
  const r = interpretarRespuesta(texto)
  return r ? { tipo: 'respuesta', respuesta: r.respuesta, monto: r.montoReportado } : null
}
const DOC = /^(CC|CE|TI|PEP|PPT|PA)\s*([0-9A-Za-z.\- ]{3,20})$/i
/** Sin conversación abierta, un mensaje cuenta como documento sólo si el número trae al menos 5 dígitos. */
const pareceDocumento = (numero: string) => (numero.match(/\d/g)?.length ?? 0) >= 5
const TTL_S = 30 * 60
/** Respuestas que no se entienden seguidas en un mismo paso antes de volver al menú (sin bucles). */
const MAX_INTENTOS = 3
/** Opciones de ayuda que se listan para reportar (más «Otra ayuda que no aparece»). */
const MAX_AYUDAS_REPORTE = 8

/** Para qué se piden los datos: ver las ayudas o reportar una que no llegó. */
type Fin = 'consultar' | 'reportar'

/**
 * La conversación vive en KV 30 minutos. `documento`: abiertas antes de la lista de tipos (esperan «CC 123…»).
 * `intentos`: respuestas no entendidas seguidas en ese paso. `fin` ausente = consultar (conversaciones anteriores).
 */
type Conversacion =
  | { paso: 'menu'; intentos?: number }
  | { paso: 'documento' }
  | { paso: 'tipo'; fin?: Fin; intentos?: number }
  | { paso: 'numero'; fin?: Fin; tipo: string; intentos?: number }
  | { paso: 'fecha'; fin?: Fin; tipo: string; numero: string; intentos?: number }
  | { paso: 'elegir_ayuda'; idProt: string; ayudas: string[]; intentos?: number }
  | { paso: 'error_consulta'; intentos?: number }
  | { paso: 'describir'; idProt: string | null; ayudaId?: string; error?: boolean; motivo?: 'consulta' | 'inscripcion'; intentos?: number }
  | { paso: 'monto'; confirmacionId: number; intentos?: number }
  | { paso: 'confirmar'; idProt: string; ayudaId: string; descripcion: string; algo?: boolean; intentos?: number }
  | { paso: 'que_paso'; idProt: string; ayudaId: string; descripcion: string; intentos?: number }

/** Saludos y palabras para volver al inicio: si todo el mensaje es eso, se muestra el menú desde cualquier paso. */
const PALABRAS_INICIO = new Set([
  'hola', 'holaa', 'holi', 'ola', 'buenas', 'buenos', 'buena', 'buen', 'dia', 'dias', 'tardes', 'noches', 'saludos',
  'que', 'tal', 'como', 'esta', 'estas', 'hi', 'hello', 'hey', 'menu', 'inicio', 'empezar', 'comenzar', 'volver',
  'regresar', 'atras', 'cancelar', 'salir', 'opciones', 'ayuda'
])
export function esInicio(texto: string): boolean {
  const palabras = normal(texto).replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean)
  return palabras.length > 0 && palabras.length <= 5 && palabras.every((p) => PALABRAS_INICIO.has(p))
}

/** Opción del menú de inicio: el botón, el número (si se acaba de mostrar el menú) o las palabras de la opción. */
function opcionMenu(t: string, boton: string | null, menuAbierto: boolean): Fin | null {
  if (boton === 'menu_consultar') return 'consultar'
  if (boton === 'menu_reportar') return 'reportar'
  const sin = t.replace(/[.)]$/, '')
  if (menuAbierto && sin === '1') return 'consultar'
  if (menuAbierto && sin === '2') return 'reportar'
  if (t.startsWith('consultar')) return 'consultar'
  if (t.startsWith('reportar') || t.startsWith('no recibi')) return 'reportar'
  return null
}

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

const NOMBRE_MES = ['', 'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre',
  'noviembre', 'diciembre']
const COMO_FECHA = 'Escríbela así: día/mes/año, por ejemplo 15/03/2010.'

/**
 * Fecha de expedición escrita a mano → `AAAA-MM-DD`: `15/03/2010`, `15-3-2010`, `2010-03-15` o `15 de marzo de 2010`.
 * Si no sirve, `error` dice qué está mal (formato, mes, día que no existe, futura o anterior a 1900).
 */
export function validarFecha(texto: string): { fecha: string } | { error: string } {
  const t = normal(texto).replace(/\s+/g, ' ')
  let a: number, m: number, d: number
  let r = /^(\d{1,2})[/.\- ](\d{1,2})[/.\- ](\d{4})$/.exec(t)
  if (r) [d, m, a] = [Number(r[1]), Number(r[2]), Number(r[3])]
  else if ((r = /^(\d{4})[/.\-](\d{1,2})[/.\-](\d{1,2})$/.exec(t))) [a, m, d] = [Number(r[1]), Number(r[2]), Number(r[3])]
  else if ((r = /^(\d{1,2}) de ([a-z]+) (?:de |del )?(\d{4})$/.exec(t)) && MESES[r[2]!]) [d, m, a] = [Number(r[1]), MESES[r[2]!]!, Number(r[3])]
  else if (/^\d{1,2}[/.\- ]\d{1,2}[/.\- ]\d{2}$/.test(t)) return { error: `Escribe el año completo, con cuatro cifras. ${COMO_FECHA}` }
  else return { error: `No entendí la fecha. ${COMO_FECHA}` }
  if (m < 1 || m > 12) return { error: `El mes va de 1 a 12 y escribiste ${m}. Revisa la fecha. ${COMO_FECHA}` }
  const iso = `${a}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
  const f = new Date(`${iso}T00:00:00Z`)
  if (d < 1 || Number.isNaN(f.getTime()) || f.toISOString().slice(0, 10) !== iso) {
    return { error: `Esa fecha no existe: ${NOMBRE_MES[m]} de ${a} no tiene día ${d}. Revisa la fecha. ${COMO_FECHA}` }
  }
  if (iso > new Date().toISOString().slice(0, 10)) {
    return { error: `La fecha de expedición no puede ser posterior a hoy. Revisa el año. ${COMO_FECHA}` }
  }
  if (iso < '1900-01-01') return { error: `Revisa el año: la fecha de expedición no puede ser anterior a 1900. ${COMO_FECHA}` }
  return { fecha: iso }
}

export function leerFecha(texto: string): string | null {
  const v = validarFecha(texto)
  return 'fecha' in v ? v.fecha : null
}

/**
 * Formato del número según el tipo de documento (sin puntos, guiones ni espacios). Cédulas y tarjeta de identidad sólo
 * llevan dígitos; los permisos y el pasaporte pueden llevar letras. Los rangos son amplios a propósito: rechazan lo
 * que claramente está mal escrito (letras en una cédula, un dígito de más) sin dejar por fuera documentos antiguos.
 */
const FORMATO_DOC: Record<string, { soloDigitos: boolean; min: number; max: number; nombre: string }> = {
  CC: { soloDigitos: true, min: 3, max: 10, nombre: 'La cédula de ciudadanía' },
  CE: { soloDigitos: true, min: 3, max: 10, nombre: 'La cédula de extranjería' },
  TI: { soloDigitos: true, min: 10, max: 11, nombre: 'La tarjeta de identidad' },
  PEP: { soloDigitos: false, min: 4, max: 20, nombre: 'El Permiso Especial de Permanencia' },
  PPT: { soloDigitos: false, min: 4, max: 20, nombre: 'El Permiso por Protección Temporal' },
  PA: { soloDigitos: false, min: 4, max: 20, nombre: 'El pasaporte' }
}
const COMO_NUMERO = 'Revisa y vuelve a escribirlo, sin puntos ni espacios.'

/** Número del documento del tipo dado; si no sirve, `error` dice qué está mal. */
export function validarNumero(tipo: string, texto: string): { numero: string } | { error: string } {
  const f = FORMATO_DOC[tipo] ?? FORMATO_DOC.PA!
  const n = texto.trim().replace(/[\s.\-]/g, '').toUpperCase()
  if (!n) return { error: `No entendí el número. ${COMO_NUMERO}` }
  if (!/^[0-9A-Z]+$/.test(n)) return { error: `El número solo puede llevar letras y números. ${COMO_NUMERO}` }
  if (f.soloDigitos && /\D/.test(n)) return { error: `${f.nombre} solo lleva números y escribiste letras. ${COMO_NUMERO}` }
  if (!/\d/.test(n)) return { error: `El número de tu documento debe llevar números. ${COMO_NUMERO}` }
  if (n.length < f.min || n.length > f.max) {
    const rango = f.min === f.max ? `${f.min}` : `entre ${f.min} y ${f.max}`
    const unidad = f.soloDigitos ? 'dígitos' : 'caracteres'
    return { error: `${f.nombre} tiene ${rango} ${unidad} y escribiste ${n.length}. ${COMO_NUMERO}` }
  }
  // igual que al inscribir (normalizarDocumento): sin separadores y en mayúsculas, con los ceros a la izquierda
  return { numero: n }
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

/**
 * Un mensaje entrante. Orden: BAJA; saludo o MENÚ (vuelve al inicio desde cualquier paso); respuesta a un aviso de pago
 * (botón o TODO / MENOS / NADA); «CONSULTAR <código>» del portal; opción del menú; «CC 123…»; el paso abierto de la
 * conversación; y, si no es nada de eso, el menú de inicio. Cada paso admite MAX_INTENTOS respuestas no entendidas
 * seguidas antes de volver al menú: nunca queda pidiendo lo mismo para siempre.
 */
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

  // audios, fotos y archivos no se procesan: se pide texto y la conversación sigue en el mismo paso
  if (m.media && !m.texto.trim()) {
    await responder(env, m, m.media.startsWith('audio/') ? TEXTOS.sinAudio : TEXTOS.soloTexto, 'acuse', null)
    return 'ayuda'
  }

  if (m.boton === 'menu_volver' || (!m.boton && esInicio(m.texto))) {
    await enviarMenu(env, m, telHash)
    return 'ayuda'
  }

  // un botón (o SÍ / NO / COBRO / NADA / PARTE…) es una respuesta al aviso aunque haya otra conversación a medias
  const accion = leerAccion(m.texto, m.boton, conv?.paso === 'describir')
  if (accion) {
    // «¿Recibiste…?» tras una consulta, o «¿Qué pasó?» al reportar, dicen de qué ayuda se trata; si no, el aviso al
    // que responde
    const sobre = conv?.paso === 'confirmar' || conv?.paso === 'que_paso' ? conv : null
    const { idProt, ayudaId } = sobre
      ? { idProt: sobre.idProt, ayudaId: sobre.ayudaId }
      : await ayudaDeLaRespuesta(env, telHash, m.respondeA)
    if (idProt && ayudaId) {
      const descripcion = sobre?.descripcion ?? (await descripcionAyuda(env, ayudaId))
      if (accion.tipo === 'cobro') return reportarCobro(env, m, telHash, idProt, ayudaId)
      if (accion.tipo === 'no') {
        // «No o incompleto»: ¿recibió algo? (Nada / Una parte)
        await guardarConv(env.CACHE, telHash, { paso: 'confirmar', idProt, ayudaId, descripcion, algo: true })
        await enviarOpciones(env, m, env.TWILIO_PLANTILLA_RECIBIO_ALGO, TEXTOS.recibioAlgo)
        return 'confirmacion'
      }
      // «no recibí nada» abre un caso con número y alerta
      if (accion.respuesta === 'nada') return noRecibidaConCaso(env, m, telHash, idProt, ayudaId, descripcion)
      const confirmacionId = await registrarRespuesta(env, ayudaId, accion.respuesta, accion.monto)
      if (accion.respuesta === 'menos' && accion.monto === null && confirmacionId !== null) {
        await guardarConv(env.CACHE, telHash, { paso: 'monto', confirmacionId })
        await responder(env, m, TEXTOS.pedirMonto, 'acuse', idProt, ayudaId)
      } else {
        if (conv) await guardarConv(env.CACHE, telHash, null)
        const texto = accion.respuesta === 'todo' ? TEXTOS.todo : TEXTOS.menos(accion.monto ?? 0)
        await responder(env, m, texto, 'acuse', idProt, ayudaId)
      }
      return 'confirmacion'
    }
  }

  // «CONSULTAR K7M2QX»: el portal ya pidió el documento y la fecha de expedición
  const codigo = CODIGO_PORTAL.exec(m.texto.trim())?.[1]?.toUpperCase()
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

  // «Reportar un error» de la bienvenida: no debería estar inscrito o un dato está mal
  if (m.boton === 'reportar_inscripcion') {
    await guardarConv(env.CACHE, telHash, { paso: 'describir', idProt: null, motivo: 'inscripcion' })
    await responder(env, m, TEXTOS.pedirErrorInscripcion, 'respuesta_consulta', null)
    return 'consulta'
  }

  // tras una consulta que no coincidió: «Intentar de nuevo» vuelve a pedir los datos; «Reportar un error» pide describirlo
  // y queda como reporte ciudadano
  if (m.boton === 'reintentar_consulta' || (conv?.paso === 'error_consulta' && (/^1[.)]?$/.test(t) || t.startsWith('intentar')))) {
    await guardarConv(env.CACHE, telHash, { paso: 'tipo', fin: 'consultar' })
    await pedirTipo(env, m)
    return 'consulta'
  }
  if (m.boton === 'reportar_error' || (conv?.paso === 'error_consulta' && (/^2[.)]?$/.test(t) || t.startsWith('reportar')))) {
    await guardarConv(env.CACHE, telHash, { paso: 'describir', idProt: null, motivo: 'consulta' })
    await responder(env, m, TEXTOS.pedirError, 'respuesta_consulta', null)
    return 'consulta'
  }

  const opcion = opcionMenu(t, m.boton, conv?.paso === 'menu')
  if (opcion) {
    // ya verificada en este chat (últimos 30 min): no se le vuelven a pedir los datos
    const verificado = await yaVerificado(env, telHash)
    if (verificado) {
      await guardarConv(env.CACHE, telHash, null)
      return opcion === 'reportar' ? listarAyudasReporte(env, m, telHash, verificado) : mostrarAyudas(env, m, telHash, verificado)
    }
    await guardarConv(env.CACHE, telHash, { paso: 'tipo', fin: opcion })
    if (opcion === 'reportar') await responder(env, m, TEXTOS.introReporte, 'respuesta_consulta', null)
    await pedirTipo(env, m)
    return 'consulta'
  }

  // «CC 123…» de una vez: salta a la fecha (aunque la conversación hubiera vencido; no es un reporte)
  const doc = DOC.exec(m.texto.trim())
  const libre = !conv || conv.paso === 'menu' || conv.paso === 'documento' || conv.paso === 'tipo' ||
    conv.paso === 'numero' || conv.paso === 'fecha'
  if (doc && pareceDocumento(doc[2]!) && libre) {
    const fin = conv && 'fin' in conv && conv.fin ? conv.fin : 'consultar'
    const tipo = doc[1]!.toUpperCase()
    const v = validarNumero(tipo, doc[2]!)
    if ('error' in v) {
      // el tipo sí se entendió: se queda pidiendo el número
      await registrarConsulta(env, telHash, null, 'datos_invalidos')
      await guardarConv(env.CACHE, telHash, { paso: 'numero', fin, tipo, intentos: 1 })
      await responder(env, m, `${v.error} ${TEXTOS.volverMenu}`, 'respuesta_consulta', null)
      return 'consulta'
    }
    await guardarConv(env.CACHE, telHash, { paso: 'fecha', fin, tipo, numero: v.numero })
    await responder(env, m, TEXTOS.pedirFecha, 'respuesta_consulta', null)
    return 'consulta'
  }

  switch (conv?.paso) {
    case 'menu':
      await responder(env, m, TEXTOS.menuInvalido, 'acuse', null)
      return 'ayuda'
    case 'error_consulta':
      return noEntendido(env, m, telHash, conv, TEXTOS.errorInvalido)
    case 'tipo': {
      // 7: «Volver al menú» del menú en texto
      if (normal(m.texto).replace(/[.)]$/, '') === '7') {
        await enviarMenu(env, m, telHash)
        return 'ayuda'
      }
      const elegido = leerTipoDocumento(m.texto, m.boton)
      if (!elegido) return noEntendido(env, m, telHash, conv, TEXTOS.tipoInvalido)
      await guardarConv(env.CACHE, telHash, { paso: 'numero', fin: conv.fin, tipo: elegido })
      await responder(env, m, TEXTOS.pedirNumero(elegido), 'respuesta_consulta', null)
      return 'consulta'
    }
    case 'numero': {
      const v = validarNumero(conv.tipo, m.texto)
      if ('error' in v) {
        await registrarConsulta(env, telHash, null, 'datos_invalidos')
        return noEntendido(env, m, telHash, conv, v.error)
      }
      const n = v.numero
      await guardarConv(env.CACHE, telHash, { paso: 'fecha', fin: conv.fin, tipo: conv.tipo, numero: n })
      await responder(env, m, TEXTOS.pedirFecha, 'respuesta_consulta', null)
      return 'consulta'
    }
    case 'fecha': {
      const v = validarFecha(m.texto)
      if ('error' in v) {
        await registrarConsulta(env, telHash, null, 'datos_invalidos')
        return noEntendido(env, m, telHash, conv, v.error)
      }
      const f = v.fecha
      await guardarConv(env.CACHE, telHash, null)
      const idProt = await idProtegido(env, conv.tipo, conv.numero)
      const fechaHash = await hashFechaExpedicion(env, idProt, f)
      return conv.fin === 'reportar'
        ? ofrecerAyudasReporte(env, m, telHash, idProt, fechaHash)
        : responderAyudas(env, m, telHash, idProt, fechaHash, { tipo: conv.tipo, numero: conv.numero, fecha: f })
    }
    case 'elegir_ayuda':
      return elegirAyudaReporte(env, m, telHash, conv)
    case 'describir': {
      const texto = m.texto.trim()
      if (texto.length < 3) return noEntendido(env, m, telHash, conv, TEXTOS.pedirDescripcion)
      await guardarConv(env.CACHE, telHash, null)
      const caso = await insertarReporte(env, {
        canal: 'whatsapp',
        ...(conv.ayudaId ? { ayudaId: conv.ayudaId } : {}),
        texto: conv.motivo === 'inscripcion' ? `Error en la inscripción (WhatsApp): ${texto}`
          : conv.motivo === 'consulta' || conv.error ? `Error en la consulta por WhatsApp: ${texto}` : texto,
        telefonoHash: telHash
      })
      await responder(env, m, TEXTOS.reporte(numeroCaso(caso)), 'acuse', null)
      return 'reporte'
    }
    case 'confirmar':
      return noEntendido(env, m, telHash, conv,
        `${conv.algo ? TEXTOS.recibioAlgo : TEXTOS.confirmarAyuda(conv.descripcion)} ${TEXTOS.volverMenu}`)
    case 'que_paso':
      return elegirQuePaso(env, m, telHash, conv)
    case 'monto': {
      // «recibí menos»: el siguiente número es lo que recibió
      const n = Number(m.texto.replace(/[^\d]/g, ''))
      if (!/\d/.test(m.texto) || !Number.isSafeInteger(n) || n <= 0) return noEntendido(env, m, telHash, conv, TEXTOS.pedirMonto)
      const c = await env.DB.prepare('UPDATE confirmaciones SET monto_reportado = ? WHERE id = ? RETURNING ayuda_id')
        .bind(n, conv.confirmacionId).first<{ ayuda_id: string }>()
      await guardarConv(env.CACHE, telHash, null)
      // con el monto ya se puede evaluar la regla confirmacion_menos; la diferencia queda como caso con número
      if (!c) {
        await responder(env, m, TEXTOS.menos(n), 'acuse', null, null)
        return 'monto'
      }
      await generarAlertasAyuda(env, c.ayuda_id)
      await publicarSiEsDemo(env, c.ayuda_id)
      const caso = await insertarReporte(env, {
        canal: 'whatsapp',
        ayudaId: c.ayuda_id,
        texto: `Recibió menos de lo registrado: ${n} (reportado por WhatsApp)`,
        telefonoHash: telHash
      })
      await responder(env, m, TEXTOS.menosCaso(n, numeroCaso(caso)), 'acuse', null, c.ayuda_id)
      return 'monto'
    }
    default:
      // sin conversación (o una anterior a la lista de tipos): el menú de inicio
      await enviarMenu(env, m, telHash)
      return 'ayuda'
  }
}

/**
 * Respuesta no entendida en un paso: repite la indicación (con cómo volver al inicio) y cuenta el intento; al llegar a
 * MAX_INTENTOS cierra el paso y muestra el menú.
 */
async function noEntendido(env: Env, m: EntranteTwilio, telHash: string, conv: Conversacion, texto: string): Promise<ResultadoTwilio> {
  const intentos = ('intentos' in conv ? conv.intentos ?? 0 : 0) + 1
  if (intentos >= MAX_INTENTOS) {
    await responder(env, m, TEXTOS.reinicio, 'acuse', null)
    await enviarMenu(env, m, telHash)
    return 'ayuda'
  }
  await guardarConv(env.CACHE, telHash, { ...conv, intentos } as Conversacion)
  await responder(env, m, texto.includes('MENÚ') ? texto : `${texto} ${TEXTOS.volverMenu}`, 'respuesta_consulta', null)
  return conv.paso === 'monto' ? 'monto' : 'consulta'
}

/** Respuesta del beneficiario sobre una ayuda: confirmación, estado de la ayuda, cierre del seguimiento y alertas. */
async function registrarRespuesta(
  env: Env,
  ayudaId: string,
  respuesta: 'todo' | 'menos' | 'nada',
  monto: number | null
): Promise<number | null> {
  const c = await env.DB.prepare(
    `INSERT INTO confirmaciones (ayuda_id, canal, respuesta, monto_reportado, fecha) VALUES (?, 'whatsapp', ?, ?, ?) RETURNING id`
  ).bind(ayudaId, respuesta, monto, new Date().toISOString().slice(0, 10)).first<{ id: number }>()
  await env.DB.prepare(`UPDATE ayudas SET estado = ? WHERE id = ? AND estado IN ('reportada','confirmada','en_disputa')`)
    .bind(respuesta === 'todo' ? 'confirmada' : 'en_disputa', ayudaId).run()
  await cerrarSeguimiento(env, ayudaId)
  await generarAlertasAyuda(env, ayudaId)
  await publicarSiEsDemo(env, ayudaId)
  return c?.id ?? null
}

/**
 * Una ayuda de demostración (la prueba del jurado): su alerta sale ya en el portal con demo=1. Las de ayudas reales
 * nunca se publican (R11).
 */
async function publicarSiEsDemo(env: Env, ayudaId: string): Promise<void> {
  const a = await env.DB.prepare('SELECT sintetico FROM ayudas WHERE id = ?').bind(ayudaId).first<{ sintetico: number }>()
  if (a?.sintetico === 1) await publicarAlertasDemo(env.DB)
}

/**
 * Envía un mensaje con opciones de la Content API (lista o botones, sólo dentro de la conversación, sin aprobación de
 * Meta). Sin plantilla, o si falla, el mismo menú en texto numerado.
 */
async function enviarOpciones(
  env: Env,
  m: EntranteTwilio,
  plantilla: string | undefined,
  respaldo: string,
  variables: Record<string, string> = {}
) {
  if (plantilla && plantillaValida(plantilla)) {
    try {
      const r = await enviarPlantilla(env, m.telefono, plantilla, variables)
      await env.DB.prepare(
        `INSERT INTO notificaciones (ayuda_id, id_protegido, tipo, plantilla, twilio_sid, estado, creada_en) VALUES (NULL, NULL, 'respuesta_consulta', ?, ?, ?, ?)`
      ).bind(plantilla, r.sid, r.simulado ? 'simulado' : 'enviado', new Date().toISOString()).run()
      return
    } catch (err) {
      console.error('whatsapp-twilio: las opciones fallaron; va el menú en texto', resumenError(err))
    }
  }
  await responder(env, m, respaldo, 'respuesta_consulta', null)
}

/** Lista de tipos de documento (`TWILIO_PLANTILLA_TIPO_DOC`). */
const pedirTipo = (env: Env, m: EntranteTwilio) => enviarOpciones(env, m, env.TWILIO_PLANTILLA_TIPO_DOC, TEXTOS.pedirTipo)

/** Menú de inicio (`TWILIO_PLANTILLA_MENU`: «Consultar mis ayudas» / «No recibí una ayuda»); deja la conversación en el menú. */
async function enviarMenu(env: Env, m: EntranteTwilio, telHash: string) {
  await guardarConv(env.CACHE, telHash, { paso: 'menu' })
  await enviarOpciones(env, m, env.TWILIO_PLANTILLA_MENU, TEXTOS.menu)
}

/**
 * 'titular' si el documento, la fecha de expedición y el número de WhatsApp coinciden con la inscripción. 'demo' si
 * documento y fecha coinciden pero escribe otro número y la persona es de demostración (`sintetico = 1`): se deja
 * seguir para que el jurado pruebe, avisándole que con datos reales no pasaría. null en cualquier otro caso.
 */
async function verificar(env: Env, telHash: string, idProt: string, fechaHash: string): Promise<'titular' | 'demo' | null> {
  const b = await env.DB.prepare('SELECT telefono_hash, fecha_expedicion_hash, sintetico FROM beneficiarios WHERE id_protegido = ?')
    .bind(idProt).first<{ telefono_hash: string | null; fecha_expedicion_hash: string | null; sintetico: number }>()
  if (!b || !b.fecha_expedicion_hash || !timingSafeEqual(b.fecha_expedicion_hash, fechaHash)) return null
  const r = b.telefono_hash === telHash ? 'titular' : b.sintetico === 1 ? 'demo' : null
  if (r) await recordarVerificado(env.CACHE, telHash, idProt)
  return r
}

// ------------------------------------------------------------ persona ya verificada en este chat

/**
 * Tras verificar documento, fecha y teléfono, el `id_protegido` queda 30 minutos en KV bajo el HMAC del teléfono: si
 * luego elige consultar o «No recibí una ayuda», no se le vuelven a pedir los datos. Sólo sirve desde ese mismo número.
 */
const TTL_VERIFICADO_S = 30 * 60
const llaveVerificado = (telHash: string) => `wa-ver:${telHash}`

async function recordarVerificado(kv: KVNamespace, telHash: string, idProt: string) {
  try {
    await kv.put(llaveVerificado(telHash), idProt, { expirationTtl: TTL_VERIFICADO_S })
  } catch (err) {
    console.error('whatsapp-twilio: KV verificado', resumenError(err))
  }
}

/** El `id_protegido` verificado en los últimos 30 minutos, si el teléfono sigue inscrito para esa persona (o es de demostración). */
async function yaVerificado(env: Env, telHash: string): Promise<string | null> {
  let idProt: string | null = null
  try {
    idProt = await env.CACHE.get(llaveVerificado(telHash))
  } catch {
    return null
  }
  if (!idProt) return null
  const b = await env.DB.prepare('SELECT 1 AS ok FROM beneficiarios WHERE id_protegido = ? AND (telefono_hash = ? OR sintetico = 1)')
    .bind(idProt, telHash).first<{ ok: number }>()
  return b ? idProt : null
}

/** Las ayudas de `idProt`, sólo si el documento, la fecha de expedición y el teléfono coinciden con la inscripción. */
async function responderAyudas(
  env: Env,
  m: EntranteTwilio,
  telHash: string,
  idProt: string,
  fechaHash: string,
  escritos?: { tipo: string; numero: string; fecha: string }
): Promise<ResultadoTwilio> {
  const v = await verificar(env, telHash, idProt, fechaHash)
  if (!v) {
    await registrarConsulta(env, telHash, null, 'no_coincide')
    // se le muestran los datos que escribió en este chat (para que vea si se equivocó); del portal no se tienen
    const datos = escritos
      ? `para la ${NOMBRE_TIPO[escritos.tipo] ?? 'identificación'} ${escritos.numero}, con fecha de expedición ` +
        `${escritos.fecha.split('-').reverse().join('/')} y este número de WhatsApp`
      : 'con los datos que escribiste en la página y este número de WhatsApp'
    // botones «Intentar de nuevo» / «Reportar un error» / «Volver al menú» (`TWILIO_PLANTILLA_NO_COINCIDE`; sin ella,
    // el texto con 1 / 2 / MENÚ)
    await guardarConv(env.CACHE, telHash, { paso: 'error_consulta' })
    await enviarOpciones(env, m, env.TWILIO_PLANTILLA_NO_COINCIDE, TEXTOS.noCoincide(datos), { 1: datos })
    return 'consulta'
  }
  return mostrarAyudas(env, m, telHash, idProt, v === 'demo' ? TEXTOS.demoOtroNumero : undefined)
}

/** Las ayudas de una persona ya verificada. */
async function mostrarAyudas(env: Env, m: EntranteTwilio, telHash: string, idProt: string, aviso?: string): Promise<ResultadoTwilio> {
  const ayudas = await env.DB.prepare(
    `SELECT a.id, p.nombre AS programa, a.monto, a.fecha, a.estado FROM ayudas a LEFT JOIN programas p ON p.id = a.programa_id
     WHERE a.id_protegido = ? AND a.es_agregada = 0 ORDER BY a.fecha DESC, a.rowid DESC LIMIT 10`
  ).bind(idProt).all<AyudaReporte & { estado: string }>()
  if (!ayudas.results.length) {
    await registrarConsulta(env, telHash, idProt, 'sin_ayudas')
    await responder(env, m, aviso ? `${aviso}\n\n${TEXTOS.sinAyudas}` : TEXTOS.sinAyudas, 'respuesta_consulta', idProt)
    return 'consulta'
  }
  const lineas = ayudas.results.map(
    (a) => `• ${a.programa ?? 'Ayuda'}: ${pesos(a.monto ?? 0)} del ${fechaLarga(a.fecha)} (${ESTADO_LEGIBLE[a.estado] ?? a.estado})`
  )
  const texto = [...(aviso ? [aviso, ''] : []), 'Estas son tus ayudas registradas:', ...lineas, 'Si algo no cuadra, escribe REPORTAR.']
    .join('\n')
  await registrarConsulta(env, telHash, idProt, 'respondida')
  await responder(env, m, texto, 'respuesta_consulta', idProt)
  // la más reciente sin confirmar (o ya en revisión): «¿Recibiste…?» con los botones Sí, completo / No o incompleto /
  // Me pidieron algo (`TWILIO_PLANTILLA_CONFIRMAR`; sin ella, SÍ / NO / COBRO en texto)
  const pendiente = ayudas.results.find((a) => a.estado === 'reportada' || a.estado === 'en_disputa')
  if (pendiente) {
    const descripcion = describirAyuda(pendiente)
    await guardarConv(env.CACHE, telHash, { paso: 'confirmar', idProt, ayudaId: pendiente.id, descripcion })
    await enviarOpciones(env, m, env.TWILIO_PLANTILLA_CONFIRMAR, TEXTOS.confirmarAyuda(descripcion), { 1: descripcion })
  }
  return 'consulta'
}

type AyudaReporte = { id: string; programa: string | null; monto: number | null; fecha: string | null }
const describirAyuda = (a: AyudaReporte) => `${a.programa ?? 'la ayuda'} de ${pesos(a.monto ?? 0)} del ${fechaLarga(a.fecha)}`

/** Reportar: verificada la persona, lista sus ayudas para elegir la que no recibió (o describir otra). */
async function ofrecerAyudasReporte(
  env: Env,
  m: EntranteTwilio,
  telHash: string,
  idProt: string,
  fechaHash: string
): Promise<ResultadoTwilio> {
  const v = await verificar(env, telHash, idProt, fechaHash)
  if (!v) {
    await registrarConsulta(env, telHash, null, 'no_coincide')
    await guardarConv(env.CACHE, telHash, { paso: 'describir', idProt: null })
    await responder(env, m, TEXTOS.noCoincideReporte, 'respuesta_consulta', null)
    return 'consulta'
  }
  if (v === 'demo') await responder(env, m, TEXTOS.demoOtroNumero, 'respuesta_consulta', null)
  return listarAyudasReporte(env, m, telHash, idProt)
}

/** Reportar, con la persona ya verificada: sus ayudas para elegir la que no recibió (o describir otra). */
async function listarAyudasReporte(env: Env, m: EntranteTwilio, telHash: string, idProt: string): Promise<ResultadoTwilio> {
  const ayudas = (await env.DB.prepare(
    `SELECT a.id, p.nombre AS programa, a.monto, a.fecha FROM ayudas a LEFT JOIN programas p ON p.id = a.programa_id
     WHERE a.id_protegido = ? AND a.es_agregada = 0 AND a.estado IN ('reportada','confirmada','verificada','en_disputa')
     ORDER BY a.fecha DESC, a.rowid DESC LIMIT ?`
  ).bind(idProt, MAX_AYUDAS_REPORTE).all<AyudaReporte>()).results
  if (!ayudas.length) {
    await registrarConsulta(env, telHash, idProt, 'sin_ayudas')
    await guardarConv(env.CACHE, telHash, { paso: 'describir', idProt })
    await responder(env, m, TEXTOS.sinAyudasReporte, 'respuesta_consulta', idProt)
    return 'consulta'
  }
  await registrarConsulta(env, telHash, idProt, 'respondida')
  await guardarConv(env.CACHE, telHash, { paso: 'elegir_ayuda', idProt, ayudas: ayudas.map((a) => a.id) })
  const lineas = [...ayudas.map((a, i) => `${i + 1}. ${describirAyuda(a)}`), `${ayudas.length + 1}. Otra ayuda que no aparece aquí`]
  await responder(env, m, TEXTOS.elegirAyuda(lineas), 'respuesta_consulta', idProt)
  return 'consulta'
}

/** La opción elegida de la lista de ayudas: esa ayuda queda como no recibida; la última opción pide describirla. */
async function elegirAyudaReporte(
  env: Env,
  m: EntranteTwilio,
  telHash: string,
  conv: Extract<Conversacion, { paso: 'elegir_ayuda' }>
): Promise<ResultadoTwilio> {
  const total = conv.ayudas.length + 1
  const k = /^\d{1,2}$/.test(normal(m.texto).replace(/[.)]$/, '')) ? Number(normal(m.texto).replace(/[.)]$/, '')) : 0
  if (k < 1 || k > total) return noEntendido(env, m, telHash, conv, TEXTOS.elegirInvalido(total))
  if (k === total) {
    await guardarConv(env.CACHE, telHash, { paso: 'describir', idProt: conv.idProt })
    await responder(env, m, TEXTOS.pedirDescripcion, 'respuesta_consulta', conv.idProt)
    return 'consulta'
  }
  await guardarConv(env.CACHE, telHash, null)
  // la ayuda sigue siendo de esa persona (la lista vive en KV hasta 30 minutos)
  const a = await env.DB.prepare(
    `SELECT a.id, p.nombre AS programa, a.monto, a.fecha FROM ayudas a LEFT JOIN programas p ON p.id = a.programa_id
     WHERE a.id = ? AND a.id_protegido = ? AND a.es_agregada = 0`
  ).bind(conv.ayudas[k - 1]!, conv.idProt).first<AyudaReporte>()
  if (!a) {
    await enviarMenu(env, m, telHash)
    return 'ayuda'
  }
  const descripcion = describirAyuda(a)
  await guardarConv(env.CACHE, telHash, { paso: 'que_paso', idProt: conv.idProt, ayudaId: a.id, descripcion })
  await enviarOpciones(env, m, env.TWILIO_PLANTILLA_QUE_PASO, TEXTOS.quePaso(descripcion), { 1: descripcion })
  return 'consulta'
}

const QUE_PASO = ['que_nada', 'que_menos', 'que_cobro', 'que_otro'] as const

/** «¿Qué pasó?»: no llegó, llegó menos, me cobraron u otro (botón de la lista o 1…4). */
async function elegirQuePaso(
  env: Env,
  m: EntranteTwilio,
  telHash: string,
  conv: Extract<Conversacion, { paso: 'que_paso' }>
): Promise<ResultadoTwilio> {
  const t = normal(m.texto).replace(/[.)]$/, '')
  const i = m.boton ? QUE_PASO.indexOf(m.boton as (typeof QUE_PASO)[number]) : /^[1-4]$/.test(t) ? Number(t) - 1 : -1
  if (i < 0) return noEntendido(env, m, telHash, conv, TEXTOS.quePasoInvalido)
  const { idProt, ayudaId, descripcion } = conv
  if (QUE_PASO[i] === 'que_nada') return noRecibidaConCaso(env, m, telHash, idProt, ayudaId, descripcion)
  if (QUE_PASO[i] === 'que_cobro') return reportarCobro(env, m, telHash, idProt, ayudaId)
  if (QUE_PASO[i] === 'que_otro') {
    await guardarConv(env.CACHE, telHash, { paso: 'describir', idProt, ayudaId })
    await responder(env, m, TEXTOS.pedirOtro, 'respuesta_consulta', idProt, ayudaId)
    return 'consulta'
  }
  // llegó menos: queda la respuesta y se pregunta cuánto
  const confirmacionId = await registrarRespuesta(env, ayudaId, 'menos', null)
  if (confirmacionId === null) {
    await enviarMenu(env, m, telHash)
    return 'ayuda'
  }
  await guardarConv(env.CACHE, telHash, { paso: 'monto', confirmacionId })
  await responder(env, m, TEXTOS.pedirMonto, 'acuse', idProt, ayudaId)
  return 'confirmacion'
}

/**
 * «Me pidieron algo a cambio»: un caso y una alerta alta `cobro_indebido` para la veeduría. No cambia el estado de la
 * ayuda ni cuenta como confirmación; cierra los recordatorios.
 */
async function reportarCobro(env: Env, m: EntranteTwilio, telHash: string, idProt: string, ayudaId: string): Promise<ResultadoTwilio> {
  await guardarConv(env.CACHE, telHash, null)
  const caso = await insertarReporte(env, {
    canal: 'whatsapp',
    ayudaId,
    texto: 'Le pidieron algo a cambio de la ayuda (reportado por WhatsApp)',
    telefonoHash: telHash
  })
  await env.DB.prepare(
    `INSERT INTO alertas (ayuda_id, tipo, severidad, estado, detalle) VALUES (?, 'cobro_indebido', 'alta', 'abierta', ?)`
  ).bind(ayudaId, `Reporte ciudadano ${caso}: le pidieron algo a cambio (WhatsApp)`).run()
  await cerrarSeguimiento(env, ayudaId)
  await responder(env, m, TEXTOS.cobro(numeroCaso(caso)), 'acuse', idProt, ayudaId)
  return 'reporte'
}

/** «Programa de $monto del fecha» de una ayuda, para las preguntas. */
async function descripcionAyuda(env: Env, ayudaId: string): Promise<string> {
  const a = await env.DB.prepare(
    `SELECT a.id, p.nombre AS programa, a.monto, a.fecha FROM ayudas a LEFT JOIN programas p ON p.id = a.programa_id WHERE a.id = ?`
  ).bind(ayudaId).first<AyudaReporte>()
  return a ? describirAyuda(a) : 'tu ayuda'
}

/** «No la recibí» de una ayuda ya identificada: respuesta `nada`, alerta y un caso con número. */
async function noRecibidaConCaso(
  env: Env,
  m: EntranteTwilio,
  telHash: string,
  idProt: string,
  ayudaId: string,
  descripcion: string
): Promise<ResultadoTwilio> {
  await guardarConv(env.CACHE, telHash, null)
  await registrarRespuesta(env, ayudaId, 'nada', null)
  // el caso: un reporte ciudadano ligado a la ayuda (sin texto de la persona)
  const caso = await insertarReporte(env, {
    canal: 'whatsapp',
    ayudaId,
    texto: 'No recibió la ayuda (reportado por WhatsApp)',
    telefonoHash: telHash
  })
  await responder(env, m, TEXTOS.noRecibida(descripcion, numeroCaso(caso)), 'acuse', idProt, ayudaId)
  return 'confirmacion'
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
