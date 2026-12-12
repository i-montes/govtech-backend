import { ayudaParaConfirmar, insertarConfirmacion, insertarReporte } from '../db/queries.ts'
import { hmacHex, timingSafeEqual } from '../lib/crypto.ts'
import { resumenError } from '../lib/errors.ts'
import { generarAlertasAyuda } from './alerts.ts'
import { hashTelefono } from './beneficiarios.ts'

// Nada de este módulo registra `from`, el texto, el id del mensaje ni el payload: solo conteos y
// `resumenError`.

// ------------------------------------------------------------ firma y verificación

/**
 * `X-Hub-Signature-256` = `sha256=<hex HMAC-SHA256(app secret, cuerpo crudo)>`. Se calcula sobre
 * los bytes tal como llegaron, no sobre un JSON re-serializado. Sin secreto, nada es válido.
 */
export async function verificarFirma(
  secreto: string,
  cuerpo: ArrayBuffer,
  firma: string | undefined
): Promise<boolean> {
  if (!secreto || !firma) return false
  const esperada = `sha256=${await hmacHex(secreto, cuerpo)}`
  return timingSafeEqual(firma, esperada)
}

/** `hub.challenge` que se devuelve tal cual: solo hasta 128 de `[A-Za-z0-9_-]`. */
export const desafioValido = (desafio: string | undefined): desafio is string =>
  desafio !== undefined && /^[A-Za-z0-9_-]{1,128}$/.test(desafio)

// ------------------------------------------------------------ mensajes entrantes

export type MensajeEntrante = {
  id: string
  from: string
  timestamp: string
  /** Texto del mensaje o título del botón. */
  texto: string
  /** id/payload del botón pulsado, si lo hubo. */
  botonId: string | null
}

const objeto = (v: unknown): Record<string, unknown> | null =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null
const lista = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const cadena = (v: unknown): string | null => (typeof v === 'string' ? v : null)

const FROM = /^\d{7,15}$/
/** id de Meta (`wamid.…`): ASCII visible y corto, para que `wa:<id>` sea una llave KV válida. */
const ID_MENSAJE = /^[\x21-\x7e]{1,200}$/

function textoYBoton(m: Record<string, unknown>): { texto: string; botonId: string | null } | null {
  switch (m.type) {
    case 'text': {
      const body = cadena(objeto(m.text)?.body)
      return body === null ? null : { texto: body, botonId: null }
    }
    case 'interactive': {
      const i = objeto(m.interactive)
      const r = objeto(i?.button_reply) ?? objeto(i?.list_reply)
      const id = cadena(r?.id)
      return id === null ? null : { texto: cadena(r?.title) ?? '', botonId: id }
    }
    case 'button': {
      const b = objeto(m.button)
      const payload = cadena(b?.payload)
      return payload === null ? null : { texto: cadena(b?.text) ?? '', botonId: payload }
    }
    default:
      return null
  }
}

/**
 * Recorre `entry[].changes[].value.messages[]` del payload de Meta. Toma solo mensajes `text`,
 * `interactive` y `button` con `from` numérico e `id` válido; ignora el resto (estados, imágenes,
 * formas inesperadas) sin lanzar.
 */
export function extraerMensajes(payload: unknown): MensajeEntrante[] {
  const out: MensajeEntrante[] = []
  for (const entry of lista(objeto(payload)?.entry)) {
    for (const change of lista(objeto(entry)?.changes)) {
      for (const raw of lista(objeto(objeto(change)?.value)?.messages)) {
        const m = objeto(raw)
        if (!m) continue
        const from = cadena(m.from)
        const id = cadena(m.id)
        if (from === null || !FROM.test(from) || id === null || !ID_MENSAJE.test(id)) continue
        const contenido = textoYBoton(m)
        if (!contenido) continue
        out.push({ id, from, timestamp: cadena(m.timestamp) ?? '', ...contenido })
      }
    }
  }
  return out
}

/** Segundos Unix de Meta → `YYYY-MM-DD` UTC. Si no se puede leer, la fecha de `ahoraMs`. */
export function fechaDeTimestamp(timestamp: string, ahoraMs: number): string {
  const s = /^\d{1,11}$/.test(timestamp) ? Number(timestamp) : NaN
  const d = new Date(Number.isFinite(s) ? s * 1000 : ahoraMs)
  return (Number.isNaN(d.getTime()) ? new Date(ahoraMs) : d).toISOString().slice(0, 10)
}

export type Respuesta = { respuesta: 'todo' | 'menos' | 'nada'; montoReportado: number | null }

/** ids de los botones de confirmación (cuando se envíen); se aceptan desde ya. */
const BOTONES: Record<string, Respuesta['respuesta']> = {
  respuesta_todo: 'todo',
  respuesta_menos: 'menos',
  respuesta_nada: 'nada'
}

/** Minúsculas, sin tildes, sin espacios ni signos de apertura/cierre en los bordes. */
function normalizar(t: string): string {
  return t
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .trim()
    .replace(/^[¡¿!?.,;:\s]+|[¡¿!?.,;:\s]+$/g, '')
}

/** Primer entero del texto; acepta separadores de miles (`150.000`, `1,200,000`). */
function primerEntero(t: string): number | null {
  const m = /\d{1,3}(?:[.,]\d{3})+(?!\d)|\d+/.exec(t)
  if (!m) return null
  const n = Number(m[0].replace(/[.,]/g, ''))
  return Number.isSafeInteger(n) ? n : null
}

/**
 * `todo`, `nada` o `menos [monto]` (sin importar mayúsculas, tildes ni espacios), o el id de un
 * botón. Cualquier otro texto → null (va a reportes ciudadanos).
 */
export function interpretarRespuesta(texto: string): Respuesta | null {
  const crudo = texto.trim()
  const boton = BOTONES[crudo]
  if (boton) return { respuesta: boton, montoReportado: null }
  const t = normalizar(texto)
  if (t === 'todo' || t === 'nada') return { respuesta: t, montoReportado: null }
  const menos = /^menos(?![a-z])(.*)$/s.exec(t)
  if (menos) return { respuesta: 'menos', montoReportado: primerEntero(menos[1]!) }
  return null
}

// ------------------------------------------------------------ procesamiento

export const TTL_MENSAJE_S = 7 * 86_400
const llaveMensaje = (id: string) => `wa:${id}`

/** true si el id ya se procesó. Si KV falla, false: mejor un duplicado que perder una confirmación. */
export async function yaProcesado(kv: KVNamespace, id: string): Promise<boolean> {
  try {
    return (await kv.get(llaveMensaje(id))) !== null
  } catch (err) {
    console.error('whatsapp: KV no disponible al leer; se procesa igual', resumenError(err))
    return false
  }
}

/** Marca el id como procesado por 7 días. Un fallo de KV no se propaga. */
export async function marcarProcesado(kv: KVNamespace, id: string): Promise<void> {
  try {
    await kv.put(llaveMensaje(id), '1', { expirationTtl: TTL_MENSAJE_S })
  } catch (err) {
    console.error('whatsapp: KV no disponible al marcar', resumenError(err))
  }
}

export type Resultado = 'confirmacion' | 'reporte' | 'omitido'

const MAX_TEXTO_REPORTE = 2000

/**
 * Una respuesta `todo`/`menos`/`nada` del único beneficiario con ese teléfono crea una
 * confirmación sobre su ayuda más reciente y reevalúa las alertas de esa ayuda. Todo lo demás
 * (texto libre, remitente desconocido o sin ayuda que confirmar) queda como reporte ciudadano.
 */
export async function procesarMensaje(env: Env, m: MensajeEntrante, ahoraMs = Date.now()): Promise<Resultado> {
  const telefonoHash = await hashTelefono(env, m.from)
  const r = (m.botonId !== null ? interpretarRespuesta(m.botonId) : null) ?? interpretarRespuesta(m.texto)
  if (r) {
    const ayudaId = await ayudaParaConfirmar(env, telefonoHash)
    if (ayudaId) {
      await insertarConfirmacion(env, {
        ayudaId,
        canal: 'whatsapp',
        respuesta: r.respuesta,
        montoReportado: r.montoReportado,
        fecha: fechaDeTimestamp(m.timestamp, ahoraMs)
      })
      await generarAlertasAyuda(env, ayudaId)
      return 'confirmacion'
    }
  }
  const texto = m.texto.slice(0, MAX_TEXTO_REPORTE)
  if (texto.trim() === '') return 'omitido'
  await insertarReporte(env, { canal: 'whatsapp', texto, telefonoHash })
  return 'reporte'
}

export type ConteoWebhook = {
  mensajes: number
  confirmaciones: number
  reportes: number
  omitidos: number
  duplicados: number
  errores: number
}

/**
 * Procesa los mensajes en orden. Meta reintenta webhooks: un id ya visto en KV se salta, y un id
 * se marca solo después de procesarlo bien. Si falla no se marca: si Meta reenvía el mismo id (ya
 * respondimos 200, así que no es seguro), se vuelve a intentar; un fallo a medias puede duplicar.
 */
export async function procesarWebhook(
  env: Env,
  payload: unknown,
  procesar: (env: Env, m: MensajeEntrante) => Promise<Resultado> = procesarMensaje
): Promise<ConteoWebhook> {
  const n: ConteoWebhook = { mensajes: 0, confirmaciones: 0, reportes: 0, omitidos: 0, duplicados: 0, errores: 0 }
  for (const m of extraerMensajes(payload)) {
    n.mensajes++
    if (await yaProcesado(env.CACHE, m.id)) {
      n.duplicados++
      continue
    }
    try {
      const r = await procesar(env, m)
      if (r === 'confirmacion') n.confirmaciones++
      else if (r === 'reporte') n.reportes++
      else n.omitidos++
      await marcarProcesado(env.CACHE, m.id)
    } catch (err) {
      n.errores++
      console.error('whatsapp: falló un mensaje', resumenError(err))
    }
  }
  console.log('whatsapp: webhook procesado', n)
  return n
}

// ------------------------------------------------------------ envío (aún no se usa)

const GRAPH = 'https://graph.facebook.com/v21.0'

/**
 * Envía un texto por la Graph API con `WHATSAPP_TOKEN`. Lanza si `WHATSAPP_PHONE_ID` está vacío
 * o no es numérico, o si la API responde error (el mensaje lleva solo el status).
 */
export async function enviarTexto(
  env: Pick<Env, 'WHATSAPP_PHONE_ID' | 'WHATSAPP_TOKEN'>,
  to: string,
  texto: string,
  fetcher: typeof fetch = fetch
): Promise<{ id: string | null }> {
  const phoneId = env.WHATSAPP_PHONE_ID.trim()
  if (!/^\d{1,30}$/.test(phoneId)) throw new Error('whatsapp: WHATSAPP_PHONE_ID vacío o inválido')
  if (!FROM.test(to)) throw new Error('whatsapp: destinatario inválido')
  if (texto.length === 0 || texto.length > 4096) throw new Error('whatsapp: texto vacío o demasiado largo')
  const res = await fetcher(`${GRAPH}/${phoneId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${env.WHATSAPP_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body: texto } })
  })
  if (!res.ok) {
    await res.body?.cancel()
    throw new Error(`whatsapp: la Graph API respondió ${res.status}`)
  }
  const data = objeto(await res.json().catch(() => null))
  return { id: cadena(objeto(lista(data?.messages)[0])?.id) }
}
