import {
  anclarContadorSolicitud,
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
  registrarIntentoFallido,
  obtenerSesionVigente,
  revocarSesionesPorId,
  sumarFalloContador
} from '../db/operador.ts'
import { registrarAcceso, type EventoAcceso } from '../db/panel.ts'
import { esLocal } from '../lib/entorno.ts'
import { resumenError } from '../lib/errors.ts'
import { exigirSecreto, hmacHex, randomToken, sha256Hex, timingSafeEqual } from '../lib/crypto.ts'
import { fechaCo, finDelDiaCo, instanteCo } from '../lib/hora-co.ts'
import { idProtegido } from './identity.ts'
import { celularEnmascarado, celularFalso, formatoSesion, parsearSesion } from './sesion-token.ts'
import { expirado, nuevoTokenId } from './tokens.ts'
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

  // R7': todo camino ancla su contador al momento de emisión, después de responder. El real
  // escribe su fila en `codigos_acceso` (o, pasado el límite, en `contadores_solicitud`); el
  // falso, en `contadores_solicitud`.
  ctx.waitUntil(
    (real && usuario
      ? emitirCodigo(env, usuario, solicitud, origen, ahoraMs)
      : anclarSolicitud(env, solicitud, ahoraMs)
    ).catch((err) => console.error('operador codigo', resumenError(err)))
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
  if (conteo.total >= MAX_POR_HORA_TOTAL || conteo.desdeOrigen >= MAX_POR_HORA_ORIGEN) {
    // Sin fila: la solicitud se comporta como una falsa, anclada también a la emisión.
    await anclarSolicitud(env, solicitud, ahoraMs)
    return
  }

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
 * Ancla en D1 (`contadores_solicitud`) el contador de una solicitud sin fila en `codigos_acceso`
 * (falsa o pasada del límite) al momento de emisión: 0 intentos, vence en emisión + 24 h. Así vence
 * a la misma hora que una real pasa a este contador (R7'). Si ya existe, no la toca.
 */
export async function anclarSolicitud(env: Pick<Env, 'DB'>, solicitud: string, ahoraMs: number): Promise<void> {
  await anclarContadorSolicitud(env, solicitud, new Date(ahoraMs + VIDA_SOLICITUD_MS).toISOString())
}

/**
 * Falla contada en `contadores_solicitud`: solicitud falsa, pasada del límite, desconocida o real
 * de 24 h o más. Un solo upsert atómico (R10): varias fallas simultáneas dan 2, 1, 0 como en
 * `codigos_acceso`. Una falla no cambia el vencimiento absoluto; sin fila, o vencida, arranca un
 * contador nuevo de 24 h.
 */
export async function falloSinFila(env: Pick<Env, 'DB'>, solicitud: string, ahoraMs: number) {
  const n = await sumarFalloContador(
    env,
    solicitud,
    new Date(ahoraMs + VIDA_SOLICITUD_MS).toISOString(),
    new Date(ahoraMs).toISOString()
  )
  return { tipo: 'fallo' as const, intentos_restantes: INTENTOS_MAX - Math.min(n, INTENTOS_MAX) }
}

/** ¿La solicitud real tiene 24 h o más? Entonces se trata como desconocida. Ilegible cuenta como caducada. */
export function solicitudCaducada(creadoEn: string, ahoraMs: number): boolean {
  const t = Date.parse(creadoEn)
  return Number.isNaN(t) || ahoraMs - t >= VIDA_SOLICITUD_MS
}

/**
 * Dónde vive el contador: `codigos_acceso.intentos` solo para una fila real de menos de 24 h; todo
 * lo demás, `contadores_solicitud`.
 */
export function contadorDe(fila: { creadoEn: string } | null, ahoraMs: number): 'codigo' | 'solicitud' {
  return fila && !solicitudCaducada(fila.creadoEn, ahoraMs) ? 'codigo' : 'solicitud'
}

/** Intentos restantes tras `registrarIntentoFallido` (null = ya estaba en 3). */
export function restantesCodigo(intentosTrasFallo: number | null): number {
  return intentosTrasFallo === null ? 0 : INTENTOS_MAX - intentosTrasFallo
}

/**
 * `POST /operador/sesion/verificar`. Toda falla resta un intento y responde igual. El acierto
 * consume el código de forma atómica y luego mira el dispositivo.
 */
export async function verificarCodigo(
  env: Env,
  entrada: { solicitud: string; codigo: string; dispositivo: string },
  ahoraMs: number = Date.now(),
  acceso?: { ctx: { waitUntil(p: Promise<unknown>): void }; origen: string }
): Promise<ResultadoVerificacion> {
  const pepper = exigirSecreto(env.TOKEN_PEPPER)
  const ahoraIso = new Date(ahoraMs).toISOString()
  const fila = await obtenerCodigoAcceso(env, entrada.solicitud)
  if (!fila || contadorDe(fila, ahoraMs) === 'solicitud') return falloSinFila(env, entrada.solicitud, ahoraMs)

  const fallo = async () => {
    const n = await registrarIntentoFallido(env, fila.id)
    return { tipo: 'fallo' as const, intentos_restantes: restantesCodigo(n) }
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
  // R-P3: el ingreso del operador queda en la bitácora del equipo de su entidad, después de responder.
  if (acceso) registrarAccesoDiferido(env, acceso.ctx, 'ingreso', usuario.id, acceso.origen, ahoraMs)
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

/** Escribe un evento de la bitácora de accesos (id nuevo, hora `ahoraMs`); el llamador lo espera. */
export function anotarAcceso(env: Env, evento: EventoAcceso, usuarioId: string | null, origen: string, ahoraMs: number) {
  return registrarAcceso(env, {
    id: nuevoTokenId(),
    usuarioId,
    evento,
    origen,
    creadoEn: new Date(ahoraMs).toISOString()
  })
}

/** Como `anotarAcceso`, dentro de `waitUntil` y sin que un fallo de la bitácora afecte la respuesta. */
export function registrarAccesoDiferido(
  env: Env,
  ctx: { waitUntil(p: Promise<unknown>): void },
  evento: EventoAcceso,
  usuarioId: string | null,
  origen: string,
  ahoraMs: number = Date.now()
): void {
  ctx.waitUntil(
    anotarAcceso(env, evento, usuarioId, origen, ahoraMs).catch((err) =>
      console.error('bitacora', resumenError(err))
    )
  )
}

export type SesionValida = {
  sesionId: string
  usuarioId: string
  dispositivoId: string
  jornadaId: string | null
  expiraEn: string
}

type SesionCacheada = {
  hash: string
  usuarioId: string
  dispositivoId: string
  jornadaId: string | null
  expiraEn: string
  revocada: boolean
  usuarioEstado: string
  dispositivoEstado: string
}

/** Vida de la caché `ses:`; la marca `rses:` dura más para ganarle a una recarga concurrente. */
const TTL_CACHE_SESION = 60
const TTL_MARCA_SESION = 120

/**
 * Valida un `vso_…` como `verificarToken`: marca `rses:<id>` → caché `ses:<id>` → D1. Exige hash
 * igual, sin vencer ni revocar, usuario `activo` y dispositivo `aprobado`. Null en cualquier otro caso.
 */
export async function verificarSesion(env: Env, raw: string): Promise<SesionValida | null> {
  const pepper = exigirSecreto(env.TOKEN_PEPPER)
  const parsed = parsearSesion(raw)
  if (!parsed) return null
  const { id, secreto } = parsed
  const clave = `ses:${id}`

  if ((await env.CACHE.get(`rses:${id}`)) !== null) return null

  let datos = await env.CACHE.get<SesionCacheada>(clave, 'json')
  if (!datos) {
    const fila = await obtenerSesionVigente(env, id)
    if (!fila) return null
    datos = {
      hash: fila.hash,
      usuarioId: fila.usuarioId,
      dispositivoId: fila.dispositivoId,
      jornadaId: fila.jornadaId,
      expiraEn: fila.expiraEn,
      revocada: fila.revocadaEn !== null,
      usuarioEstado: fila.usuarioEstado,
      dispositivoEstado: fila.dispositivoEstado
    }
    await env.CACHE.put(clave, JSON.stringify(datos), { expirationTtl: TTL_CACHE_SESION })
  }

  const hash = await hmacHex(pepper, secreto)
  if (!timingSafeEqual(hash, datos.hash)) return null
  if (
    datos.revocada ||
    datos.usuarioEstado !== 'activo' ||
    datos.dispositivoEstado !== 'aprobado' ||
    expirado(datos.expiraEn)
  ) {
    return null
  }
  return {
    sesionId: id,
    usuarioId: datos.usuarioId,
    dispositivoId: datos.dispositivoId,
    jornadaId: datos.jornadaId,
    expiraEn: datos.expiraEn
  }
}

/**
 * Revoca sesiones con efecto inmediato, en el orden de `revocarToken`: primero la marca `rses:<id>`
 * (TTL 120 > 60 de `ses:`) para que una recarga concurrente de la caché no las resucite, luego D1
 * y al final se borra la caché.
 */
export async function revocarSesiones(env: Env, sesionIds: string[]): Promise<void> {
  if (sesionIds.length === 0) return
  await Promise.all(sesionIds.map((id) => env.CACHE.put(`rses:${id}`, '1', { expirationTtl: TTL_MARCA_SESION })))
  await revocarSesionesPorId(env, sesionIds, new Date().toISOString())
  await Promise.all(sesionIds.map((id) => env.CACHE.delete(`ses:${id}`)))
}
