import {
  consumirCodigoAcceso,
  contarCodigosRecientes,
  crearCodigoAcceso,
  insertarDispositivoPendiente,
  insertarSesion,
  listarJornadasDelDia,
  obtenerCodigoAcceso,
  obtenerDispositivo,
  obtenerUsuarioConEntidad,
  obtenerUsuarioPorDocumento,
  registrarIntentoFallido
} from '../db/operador.ts'
import { esLocal } from '../lib/entorno.ts'
import { resumenError } from '../lib/errors.ts'
import { exigirSecreto, hmacHex, randomToken, sha256Hex, timingSafeEqual } from '../lib/crypto.ts'
import { fechaCo, finDelDiaCo, instanteCo } from '../lib/hora-co.ts'
import { idProtegido } from './identity.ts'
import { celularEnmascarado, celularFalso, formatoSesion } from './sesion-token.ts'
import { nuevoTokenId } from './tokens.ts'
import { enviarTexto } from './whatsapp.ts'

// Nada de este módulo registra documento, fecha, código (salvo en local), teléfono ni token: solo
// `resumenError`.

const MINUTO_MS = 60 * 1000
const VIGENCIA_MS = 5 * MINUTO_MS
const HORA_MS = 60 * MINUTO_MS
/** Vida del contador de una solicitud sin fila, y edad desde la que una real cuenta como desconocida. */
const VIDA_SOLICITUD_MS = 24 * HORA_MS
export const INTENTOS_MAX = 3
const MAX_POR_HORA_ORIGEN = 5
const MAX_POR_HORA_TOTAL = 15
const CODIGO_DEMO = '1234'

export type TipoDocumentoOperador = 'CC' | 'PPT' | 'PA'

export type RespuestaCodigo = {
  solicitud: string
  celular: string
  canal: 'whatsapp'
  expira_en: string
  intentos_max: 3
}

export type ResultadoVerificacion =
  | {
      tipo: 'sesion'
      token: string
      expira_en: string
      usuario: { nombre: string; entidad: string | null }
      jornada: { id: string } | null
    }
  | { tipo: 'pendiente' }
  | { tipo: 'fallo'; intentos_restantes: number }

type Ctx = { waitUntil(p: Promise<unknown>): void }

export function mensajeCodigo(codigo: string): string {
  return `Verídia: tu código para iniciar la jornada es ${codigo}. Vence en 5 minutos. No lo compartas con nadie.`
}

/** 4 dígitos uniformes: rechazo de los valores ≥ 60000 para que `% 10000` no tenga sesgo. */
export function codigoAleatorio(): string {
  for (;;) {
    for (const v of crypto.getRandomValues(new Uint16Array(8))) {
      if (v < 60000) return String(v % 10000).padStart(4, '0')
    }
  }
}

/** ¿El bloqueo manual sigue vigente en `ahoraIso`? Un valor ilegible cuenta como vigente. */
function bloqueado(bloqueadoHasta: string | null, ahoraIso: string): boolean {
  if (!bloqueadoHasta) return false
  const t = Date.parse(bloqueadoHasta)
  return Number.isNaN(t) || t > Date.parse(ahoraIso)
}

/** Operador activo, no bloqueado y con la fecha de expedición correcta. */
export function operadorHabilitado(
  u: { rol: string; estado: string; bloqueadoHasta: string | null; fechaExpedicionHash: string } | null,
  fechaHash: string,
  ahoraIso: string
): boolean {
  // La comparación de la fecha corre siempre, exista o no el usuario.
  const fechaOk = timingSafeEqual(u?.fechaExpedicionHash ?? '', fechaHash)
  return (
    u !== null && fechaOk && u.rol === 'operador' && u.estado === 'activo' && !bloqueado(u.bloqueadoHasta, ahoraIso)
  )
}

/**
 * `POST /operador/sesion/codigo`. Ambos caminos (operador real o no) hacen lo mismo antes de
 * responder: generan el id de la solicitud, calculan `documento_hash`, `fecha_expedicion_hash` y el
 * celular falso, y leen `usuarios` una vez. Los límites, la escritura y el envío van en `waitUntil`.
 * Pasado el límite no se escribe ni se envía, y la respuesta es la misma.
 */
export async function solicitarCodigo(
  env: Env,
  ctx: Ctx,
  entrada: { tipo_documento: TipoDocumentoOperador; numero: string; fecha_expedicion: string },
  origen: string,
  ahoraMs: number = Date.now()
): Promise<RespuestaCodigo> {
  const secreto = exigirSecreto(env.HMAC_SECRET)
  exigirSecreto(env.TOKEN_PEPPER)
  const ahoraIso = new Date(ahoraMs).toISOString()
  const expiraEn = new Date(ahoraMs + VIGENCIA_MS).toISOString()
  const solicitud = nuevoTokenId()

  const documentoHash = await idProtegido(env, entrada.tipo_documento, entrada.numero)
  const [fechaHash, falso] = await Promise.all([
    hmacHex(secreto, `fexp:${documentoHash}:${entrada.fecha_expedicion}`),
    celularFalso(env, documentoHash)
  ])
  const usuario = await obtenerUsuarioPorDocumento(env, documentoHash)
  const real = operadorHabilitado(usuario, fechaHash, ahoraIso)
  // R6: el celular depende solo de si existe un usuario con ese documento, nunca de la fecha, el
  // rol, el estado ni el límite; si no, una fecha correcta se delataría por el celular real.
  const celular = usuario ? celularEnmascarado(usuario.telefono) : falso

  ctx.waitUntil(
    real && usuario
      ? emitirCodigo(env, usuario, solicitud, origen, ahoraMs).catch((err) =>
          console.error('operador codigo', resumenError(err))
        )
      : Promise.resolve()
  )

  return {
    solicitud,
    celular,
    canal: 'whatsapp',
    expira_en: expiraEn,
    intentos_max: INTENTOS_MAX
  }
}

/** Trabajo posterior a la respuesta: límites por hora, invalidar, insertar y enviar. */
async function emitirCodigo(
  env: Env,
  usuario: { id: string; telefono: string; esDemo: number },
  solicitud: string,
  origen: string,
  ahoraMs: number
): Promise<void> {
  const conteo = await contarCodigosRecientes(
    env,
    usuario.id,
    origen,
    new Date(ahoraMs - HORA_MS).toISOString()
  )
  if (conteo.total >= MAX_POR_HORA_TOTAL || conteo.desdeOrigen >= MAX_POR_HORA_ORIGEN) return

  const esDemo = usuario.esDemo === 1
  const codigo = esDemo ? CODIGO_DEMO : codigoAleatorio()
  await crearCodigoAcceso(env, {
    id: solicitud,
    usuarioId: usuario.id,
    codigoHash: await hmacHex(exigirSecreto(env.TOKEN_PEPPER), `${solicitud}:${codigo}`),
    expiraEn: new Date(ahoraMs + VIGENCIA_MS).toISOString(),
    creadoEn: new Date(ahoraMs).toISOString(),
    origen
  })

  if (esDemo) return
  if (esLocal(env)) {
    // Solo en local (BASE_URL de localhost), como el enlace de `correo.ts`.
    console.log(`[codigo local] ${mensajeCodigo(codigo)}`)
    return
  }
  try {
    await enviarTexto(env, usuario.telefono.replace(/^\+/, ''), mensajeCodigo(codigo))
  } catch (err) {
    console.error('operador codigo: el envío por WhatsApp falló', resumenError(err))
  }
}

/**
 * Falla en una solicitud sin fila (falsa, desconocida, pasada del límite o real de más de 24 h):
 * contador en KV `sol:<id>` que vive 24 h desde la primera falla (R7). Así una solicitud falsa no
 * vuelve a 3 intentos mientras una real conserva su conteo, y el tiempo no las distingue.
 */
export async function falloSinFila(env: Pick<Env, 'CACHE'>, solicitud: string, ahoraMs: number) {
  const clave = `sol:${solicitud}`
  const ahoraS = Math.floor(ahoraMs / 1000)
  const previo = await env.CACHE.get<{ n: number; exp: number }>(clave, 'json')
  const exp = typeof previo?.exp === 'number' ? previo.exp : ahoraS + VIDA_SOLICITUD_MS / 1000
  const n = Math.min((typeof previo?.n === 'number' ? previo.n : 0) + 1, INTENTOS_MAX)
  // KV exige un TTL de al menos 60 s.
  await env.CACHE.put(clave, JSON.stringify({ n, exp }), { expirationTtl: Math.max(60, exp - ahoraS) })
  return { tipo: 'fallo' as const, intentos_restantes: INTENTOS_MAX - n }
}

/** ¿La solicitud real tiene más de 24 h? Entonces se trata como desconocida. Ilegible cuenta como caducada. */
export function solicitudCaducada(creadoEn: string, ahoraMs: number): boolean {
  const t = Date.parse(creadoEn)
  return Number.isNaN(t) || ahoraMs - t > VIDA_SOLICITUD_MS
}

/**
 * `POST /operador/sesion/verificar`. Toda falla resta un intento y responde igual. El acierto
 * consume el código de forma atómica y luego mira el dispositivo.
 */
export async function verificarCodigo(
  env: Env,
  entrada: { solicitud: string; codigo: string; dispositivo: string },
  ahoraMs: number = Date.now()
): Promise<ResultadoVerificacion> {
  const pepper = exigirSecreto(env.TOKEN_PEPPER)
  const ahoraIso = new Date(ahoraMs).toISOString()
  const fila = await obtenerCodigoAcceso(env, entrada.solicitud)
  if (!fila || solicitudCaducada(fila.creadoEn, ahoraMs)) return falloSinFila(env, entrada.solicitud, ahoraMs)

  const fallo = async () => {
    const n = await registrarIntentoFallido(env, fila.id)
    return { tipo: 'fallo' as const, intentos_restantes: n === null ? 0 : INTENTOS_MAX - n }
  }

  const hash = await hmacHex(pepper, `${fila.id}:${entrada.codigo}`)
  if (!timingSafeEqual(hash, fila.codigoHash)) return fallo()
  // Usado, invalidado, vencido, sin intentos o ganado por otra petición simultánea.
  if (!(await consumirCodigoAcceso(env, fila.id, ahoraIso))) return fallo()

  const usuario = await obtenerUsuarioConEntidad(env, fila.usuarioId)
  if (
    !usuario ||
    usuario.rol !== 'operador' ||
    usuario.estado !== 'activo' ||
    bloqueado(usuario.bloqueadoHasta, ahoraIso)
  ) {
    return fallo()
  }

  const huellaHash = await sha256Hex(entrada.dispositivo)
  const dispositivo = await obtenerDispositivo(env, usuario.id, huellaHash)
  if (!dispositivo) {
    await insertarDispositivoPendiente(env, {
      id: `disp_${nuevoTokenId()}`,
      usuarioId: usuario.id,
      huellaHash,
      creadoEn: ahoraIso
    })
    return { tipo: 'pendiente' }
  }
  if (dispositivo.estado === 'pendiente') return { tipo: 'pendiente' }
  if (dispositivo.estado !== 'aprobado') return fallo()

  const s = await crearSesion(env, usuario.id, dispositivo.id, ahoraMs)
  return {
    tipo: 'sesion',
    token: s.token,
    expira_en: s.expiraEn,
    usuario: { nombre: usuario.nombre, entidad: usuario.entidad },
    jornada: s.jornadaId ? { id: s.jornadaId } : null
  }
}

type JornadaCandidata = { id: string; fecha: string; horaInicio: string; horaFin: string; estado: string }

/**
 * Jornada de la sesión, en hora de Colombia: entre las de hoy que no están `cerrada`, la que está en
 * curso; si no hay, la próxima de hoy (la de `hora_inicio` más temprana). Vence en su `hora_fin`.
 * Sin ninguna: sin jornada y vence a las 23:59 de hoy en Colombia.
 */
export function elegirJornada(
  jornadas: JornadaCandidata[],
  ahoraMs: number
): { jornadaId: string | null; expiraEn: string } {
  const hoy = fechaCo(ahoraMs)
  const vivas = jornadas
    .filter((j) => j.fecha === hoy && j.estado !== 'cerrada')
    .map((j) => ({
      id: j.id,
      inicio: Date.parse(instanteCo(hoy, j.horaInicio)),
      fin: instanteCo(hoy, j.horaFin)
    }))
    .sort((a, b) => a.inicio - b.inicio)
  const elegida =
    vivas.find((j) => j.inicio <= ahoraMs && ahoraMs < Date.parse(j.fin)) ?? vivas.find((j) => j.inicio > ahoraMs)
  return elegida
    ? { jornadaId: elegida.id, expiraEn: elegida.fin }
    : { jornadaId: null, expiraEn: finDelDiaCo(ahoraMs) }
}

/** Crea la sesión (`vso_…`) atada al dispositivo, con la jornada y el vencimiento de `elegirJornada`. */
export async function crearSesion(
  env: Env,
  usuarioId: string,
  dispositivoId: string,
  ahoraMs: number
): Promise<{ token: string; expiraEn: string; jornadaId: string | null }> {
  const pepper = exigirSecreto(env.TOKEN_PEPPER)
  const candidatas = await listarJornadasDelDia(env, usuarioId, fechaCo(ahoraMs))
  const { jornadaId, expiraEn } = elegirJornada(candidatas, ahoraMs)
  const id = nuevoTokenId()
  const secreto = randomToken(32)
  await insertarSesion(env, {
    id,
    usuarioId,
    dispositivoId,
    jornadaId,
    hash: await hmacHex(pepper, secreto),
    expiraEn,
    creadoEn: new Date(ahoraMs).toISOString()
  })
  return { token: formatoSesion(id, secreto), expiraEn, jornadaId }
}
