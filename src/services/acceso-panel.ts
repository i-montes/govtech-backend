import {
  bloquearUsuario,
  consumirCodigoPanel,
  contarCodigosPanelDesde,
  crearCodigoPanel,
  insertarSesionPanel,
  obtenerCodigoPanel,
  obtenerUsuarioPanelPorId,
  obtenerUsuarioPorCorreo,
  registrarAcceso,
  registrarIntentoFallidoPanel,
  type EventoAcceso
} from '../db/panel.ts'
import { enviarCorreo } from './correo.ts'
import { esLocal } from '../lib/entorno.ts'
import { resumenError } from '../lib/errors.ts'
import { exigirSecreto, hmacHex, randomToken, timingSafeEqual } from '../lib/crypto.ts'
import {
  anclarSolicitud,
  contadorDe,
  falloSinFila,
  INTENTOS_MAX,
  restantesCodigo
} from './acceso-operador.ts'
import { celularEnmascarado, celularFalso, correoEnmascarado, formatoSesion, normalizarCorreo } from './sesion-token.ts'
import { nuevoTokenId } from './tokens.ts'
import { enviarTexto } from './whatsapp.ts'

// Nada de este módulo registra el correo, el código (salvo en local), el teléfono ni el token: solo
// `resumenError`. La bitácora guarda `origen` (HMAC de la IP) y el id de usuario, nunca el correo.

const MINUTO_MS = 60 * 1000
const HORA_MS = 60 * MINUTO_MS
const VIGENCIA_MS = 10 * MINUTO_MS
const VIGENCIA_SESION_MS = 8 * HORA_MS
const BLOQUEO_MS = 15 * MINUTO_MS
const MAX_POR_HORA = 5
export const CODIGO_DEMO_PANEL = '123456'
const ROLES_PANEL = ['funcionario', 'veeduria']

export type RespuestaCodigoPanel = {
  solicitud: string
  enviado_a: { correo: string; celular: string }
  expira_en: string
  intentos_max: 3
}

export type ResultadoVerificacionPanel =
  | {
      ok: true
      token: string
      expiraEn: string
      usuario: { nombre: string; rol: string; entidad: { id: string; nombre: string; nit: string | null } | null }
    }
  | { ok: false; intentosRestantes: number }

type Ctx = { waitUntil(p: Promise<unknown>): void }

export function mensajeCodigoPanel(codigo: string): string {
  return `Tu código de acceso a Verídia es ${codigo}. Vence en 10 minutos. No lo compartas con nadie.`
}

/** 6 dígitos uniformes: rechazo de los valores ≥ 4294000000 para que `% 1000000` no tenga sesgo. */
export function codigoAleatorioPanel(): string {
  for (;;) {
    for (const v of crypto.getRandomValues(new Uint32Array(8))) {
      if (v < 4_294_000_000) return String(v % 1_000_000).padStart(6, '0')
    }
  }
}

/** ¿El bloqueo sigue vigente en `ahoraMs`? Un valor ilegible cuenta como vigente. */
function bloqueado(bloqueadoHasta: string | null, ahoraMs: number): boolean {
  if (!bloqueadoHasta) return false
  const t = Date.parse(bloqueadoHasta)
  return Number.isNaN(t) || t > ahoraMs
}

/** Cuenta que puede pedir y usar un código: rol del panel, activa y sin bloqueo vigente. */
function habilitada(
  u: { rol: string; estado: string; bloqueadoHasta: string | null } | null,
  ahoraMs: number
): boolean {
  return u !== null && ROLES_PANEL.includes(u.rol) && u.estado === 'activo' && !bloqueado(u.bloqueadoHasta, ahoraMs)
}

/** Escribe un evento de la bitácora; el llamador lo espera dentro de un `waitUntil`. */
function anotar(env: Env, evento: EventoAcceso, usuarioId: string | null, origen: string, ahoraMs: number) {
  return registrarAcceso(env, {
    id: nuevoTokenId(),
    usuarioId,
    evento,
    origen,
    creadoEn: new Date(ahoraMs).toISOString()
  })
}

/**
 * `POST /panel/sesion/codigo`. Existan o no, todos los caminos generan el id de la solicitud, calculan
 * el celular falso y leen `usuarios` una vez; la escritura, el envío y la bitácora van en `waitUntil`.
 * Un operador, un usuario desactivado y un correo desconocido responden igual: el celular real
 * solo aparece para una cuenta del panel activa, esté o no bloqueada (R-P4); la bloqueada no guarda
 * código ni envía nada, y su solicitud se ancla como una falsa.
 */
export async function solicitarCodigoPanel(
  env: Env,
  ctx: Ctx,
  entrada: { correo: string; origen: string; ahoraMs?: number }
): Promise<RespuestaCodigoPanel> {
  exigirSecreto(env.TOKEN_PEPPER)
  const ahoraMs = entrada.ahoraMs ?? Date.now()
  const correo = normalizarCorreo(entrada.correo)
  const solicitud = nuevoTokenId()
  const falso = await celularFalso(env, correo)
  const usuario = await obtenerUsuarioPorCorreo(env, correo)
  // R-P4: una cuenta del panel activa se ve igual bloqueada o no (celular real), porque quien
  // pide códigos puede bloquearla y no debe poder distinguirla por el cambio de celular. Una
  // desactivada o de otro rol conserva el celular falso: nadie puede provocar ese estado.
  const delPanel = usuario !== null && ROLES_PANEL.includes(usuario.rol) ? usuario : null
  const visible = delPanel !== null && delPanel.estado === 'activo' ? delPanel : null
  const real = delPanel !== null && habilitada(delPanel, ahoraMs) ? delPanel : null

  ctx.waitUntil(
    (async () => {
      await Promise.all([
        real
          ? emitirCodigo(env, { ...real, correo }, solicitud, entrada.origen, ahoraMs)
          : anclarSolicitud(env, solicitud, ahoraMs),
        anotar(env, 'codigo_solicitado', delPanel?.id ?? null, entrada.origen, ahoraMs)
      ])
    })().catch((err) => console.error('panel codigo', resumenError(err)))
  )

  return {
    solicitud,
    enviado_a: { correo: correoEnmascarado(correo), celular: visible ? celularEnmascarado(visible.telefono) : falso },
    expira_en: new Date(ahoraMs + VIGENCIA_MS).toISOString(),
    intentos_max: INTENTOS_MAX
  }
}

/** Trabajo posterior a la respuesta: límite por hora, insertar y enviar. */
async function emitirCodigo(
  env: Env,
  usuario: { id: string; correo: string; telefono: string; esDemo: number },
  solicitud: string,
  origen: string,
  ahoraMs: number
): Promise<void> {
  const recientes = await contarCodigosPanelDesde(env, usuario.id, new Date(ahoraMs - HORA_MS).toISOString())
  if (recientes >= MAX_POR_HORA) {
    // Sin fila: la solicitud se comporta como una falsa, anclada también a la emisión.
    await anclarSolicitud(env, solicitud, ahoraMs)
    return
  }

  const esDemo = usuario.esDemo === 1
  const codigo = esDemo ? CODIGO_DEMO_PANEL : codigoAleatorioPanel()
  await crearCodigoPanel(env, {
    id: solicitud,
    usuarioId: usuario.id,
    codigoHash: await hmacHex(exigirSecreto(env.TOKEN_PEPPER), `${solicitud}:${codigo}`),
    expiraEn: new Date(ahoraMs + VIGENCIA_MS).toISOString(),
    creadoEn: new Date(ahoraMs).toISOString(),
    origen
  })

  if (esDemo) return
  if (esLocal(env)) {
    // Solo en local (BASE_URL de localhost): el código va al log y no sale a ningún canal.
    console.log(`[codigo local] ${mensajeCodigoPanel(codigo)}`)
    return
  }
  const texto = mensajeCodigoPanel(codigo)
  const [correo, celular] = await Promise.allSettled([
    enviarCorreo(env, { para: usuario.correo, asunto: 'Tu código de acceso a Verídia', texto }),
    enviarTexto(env, usuario.telefono.replace(/^\+/, ''), texto)
  ])
  for (const [canal, r] of [['correo', correo], ['WhatsApp', celular]] as const) {
    if (r.status === 'rejected') console.error(`panel codigo: el envío por ${canal} falló`, resumenError(r.reason))
  }
}

/**
 * `POST /panel/sesion/verificar`. Toda falla resta un intento y responde igual, sea por código
 * errado, solicitud falsa o desconocida, cuenta no habilitada o carrera perdida. Al tercer fallo de
 * una solicitud real se bloquea la cuenta 15 minutos; el 401 es el mismo que el de una falsa.
 */
export async function verificarCodigoPanel(
  env: Env,
  ctx: Ctx,
  entrada: { solicitud: string; codigo: string; origen: string; ahoraMs?: number }
): Promise<ResultadoVerificacionPanel> {
  const pepper = exigirSecreto(env.TOKEN_PEPPER)
  const ahoraMs = entrada.ahoraMs ?? Date.now()
  const ahoraIso = new Date(ahoraMs).toISOString()
  const fila = await obtenerCodigoPanel(env, entrada.solicitud)

  const sinFila = async (): Promise<ResultadoVerificacionPanel> => {
    const r = await falloSinFila(env, entrada.solicitud, ahoraMs)
    ctx.waitUntil(
      anotar(env, 'codigo_fallido', null, entrada.origen, ahoraMs).catch((err) =>
        console.error('panel bitacora', resumenError(err))
      )
    )
    return { ok: false, intentosRestantes: r.intentos_restantes }
  }
  if (!fila || contadorDe(fila, ahoraMs) === 'solicitud') return sinFila()

  const fallo = async (): Promise<ResultadoVerificacionPanel> => {
    const n = await registrarIntentoFallidoPanel(env, fila.id)
    // Al llegar al tope, la cuenta se bloquea; todo va después de responder.
    const agota = n === INTENTOS_MAX
    ctx.waitUntil(
      (async () => {
        await anotar(env, 'codigo_fallido', fila.usuarioId, entrada.origen, ahoraMs)
        // R-P6: el código de una cuenta demo es público; bloquearla solo permitiría tumbar la demo.
        const dueno = agota ? await obtenerUsuarioPanelPorId(env, fila.usuarioId) : null
        if (dueno && dueno.esDemo !== 1) {
          await bloquearUsuario(env, fila.usuarioId, new Date(ahoraMs + BLOQUEO_MS).toISOString())
          await anotar(env, 'bloqueo', fila.usuarioId, entrada.origen, ahoraMs)
        }
      })().catch((err) => console.error('panel bitacora', resumenError(err)))
    )
    return { ok: false, intentosRestantes: restantesCodigo(n) }
  }

  const hash = await hmacHex(pepper, `${fila.id}:${entrada.codigo}`)
  if (!timingSafeEqual(hash, fila.codigoHash)) return fallo()
  // Usado, invalidado, vencido, sin intentos o ganado por otra petición simultánea.
  if (!(await consumirCodigoPanel(env, fila.id, ahoraIso))) return fallo()

  const usuario = await obtenerUsuarioPanelPorId(env, fila.usuarioId)
  if (!usuario || !habilitada(usuario, ahoraMs)) return fallo()

  const id = nuevoTokenId()
  const secreto = randomToken(32)
  const expiraEn = new Date(ahoraMs + VIGENCIA_SESION_MS).toISOString()
  await insertarSesionPanel(env, {
    id,
    usuarioId: usuario.id,
    hash: await hmacHex(pepper, secreto),
    expiraEn,
    creadoEn: ahoraIso
  })
  ctx.waitUntil(
    anotar(env, 'ingreso', usuario.id, entrada.origen, ahoraMs).catch((err) =>
      console.error('panel bitacora', resumenError(err))
    )
  )
  return {
    ok: true,
    token: formatoSesion(id, secreto, 'vsp'),
    expiraEn,
    usuario: {
      nombre: usuario.nombre,
      rol: usuario.rol,
      entidad: usuario.entidadId
        ? { id: usuario.entidadId, nombre: usuario.entidadNombre ?? '', nit: usuario.entidadNit }
        : null
    }
  }
}
