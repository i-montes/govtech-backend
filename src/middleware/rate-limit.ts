import type { Context, MiddlewareHandler } from 'hono'
import { segundosHasta } from '../lib/cuota.ts'
import { ApiError, resumenError } from '../lib/errors.ts'
import type { Scope } from '../services/tokens.ts'
import type { AppEnv } from '../types.ts'
import { requireToken } from './auth.ts'

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/
const GRUPO_V6 = /^[0-9a-f]{1,4}$/

/** Grupos de 16 bits de una IPv6 sin `::`; null si alguno no es válido. */
function gruposV6(parte: string): number[] | null {
  if (parte === '') return []
  const grupos: number[] = []
  const trozos = parte.split(':')
  for (let i = 0; i < trozos.length; i++) {
    const t = trozos[i]!
    // Una IPv4 incrustada solo puede ir al final y vale dos grupos.
    if (i === trozos.length - 1 && t.includes('.')) {
      if (!IPV4.test(t)) return null
      const [a, b, c, d] = t.split('.').map(Number) as [number, number, number, number]
      grupos.push((a << 8) | b, (c << 8) | d)
    } else {
      if (!GRUPO_V6.test(t)) return null
      grupos.push(parseInt(t, 16))
    }
  }
  return grupos
}

/**
 * Balde de rate limit para una IP. IPv4 tal cual. IPv6 agrupada por su prefijo /64 (un cliente
 * suele tener un /64 entero), con `::` expandido. Sin IP → `desconocida`; mal formada →
 * `invalida`, un único balde para que no sirva para rotar llaves.
 */
export function agruparIp(ip: string | undefined): string {
  const v = ip?.trim().toLowerCase() ?? ''
  if (v === '') return 'desconocida'
  if (!v.includes(':')) return IPV4.test(v) ? v : 'invalida'

  const mapeada = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v)
  if (mapeada) return IPV4.test(mapeada[1]!) ? mapeada[1]! : 'invalida'

  const partes = v.split('::')
  if (partes.length > 2) return 'invalida'
  const cabeza = gruposV6(partes[0]!)
  const cola = partes.length === 2 ? gruposV6(partes[1]!) : []
  if (!cabeza || !cola) return 'invalida'
  const faltan = 8 - cabeza.length - cola.length
  if (partes.length === 2 ? faltan < 1 : faltan !== 0) return 'invalida'
  const grupos = [...cabeza, ...Array<number>(faltan).fill(0), ...cola]
  return `${grupos.slice(0, 4).map((g) => g.toString(16)).join(':')}::/64`
}

/** Llave de rate limit por IP. Solo `cf-connecting-ip`: `X-Forwarded-For` lo controla el cliente. */
export function claveIp(c: Context<AppEnv>): string {
  return `ip:${agruparIp(c.req.header('cf-connecting-ip'))}`
}

/** Consulta un limitador. Si el binding falla, deja pasar solo esta capa y lo registra. */
async function permitido(limitador: RateLimit, key: string, capa: string): Promise<boolean> {
  try {
    return (await limitador.limit({ key })).success
  } catch (err) {
    console.error(`rate limit ${capa}: el limitador falló; se deja pasar`, resumenError(err))
    return true
  }
}

const REINTENTO_MINUTO = { 'Retry-After': '60' }

export const rateLimitIp: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!(await permitido(c.env.RL_IP, claveIp(c), 'ip'))) {
    throw new ApiError(
      429,
      'limite_ip',
      'Demasiadas solicitudes desde esta dirección. Intenta de nuevo en un minuto.',
      REINTENTO_MINUTO
    )
  }
  await next()
}

/** Va después de `requireToken`. */
export const rateLimitToken: MiddlewareHandler<AppEnv> = async (c, next) => {
  const tokenId = c.get('tokenId')
  if (!tokenId) throw new Error('rateLimitToken requiere requireToken antes')
  if (!(await permitido(c.env.RL_TOKEN, `tok:${tokenId}`, 'token'))) {
    throw new ApiError(
      429,
      'limite_token',
      'Demasiadas solicitudes con este token. Intenta de nuevo en un minuto.',
      REINTENTO_MINUTO
    )
  }
  await next()
}

/**
 * Stub del Durable Object de cuota del token, vía `ctx.exports` (el Worker llega a su propio DO
 * sin binding). Hono tipa `c.executionCtx` sin `exports`; el objeto real es el de Workers.
 */
export function cuotaDe(c: Context<AppEnv>, tokenId: string) {
  const ctx = c.executionCtx as unknown as ExecutionContext
  return ctx.exports.CuotaToken.getByName(tokenId)
}

/** Límite diario del consumidor; si no es un número válido se usa `CUOTA_DIARIA_DEFAULT`. */
function limiteDiario(c: Context<AppEnv>): number {
  const propio = c.get('consumidor')?.cuotaDiaria
  return Math.floor(
    typeof propio === 'number' && Number.isFinite(propio)
      ? propio
      : Number(c.env.CUOTA_DIARIA_DEFAULT)
  )
}

/**
 * Cuota diaria en el Durable Object `CuotaToken` (uno por token). Va después de `requireToken`.
 * Si el DO falla deja pasar la petición sin headers `X-RateLimit-*` (las capas de IP y de token
 * siguen activas) y registra solo el tokenId.
 */
export const cuota: MiddlewareHandler<AppEnv> = async (c, next) => {
  const tokenId = c.get('tokenId')
  if (!tokenId) throw new Error('cuota requiere requireToken antes')
  const limite = limiteDiario(c)
  const ahora = Date.now()

  let r: { permitido: boolean; restante: number; reiniciaEnMs: number }
  try {
    r = await cuotaDe(c, tokenId).consumir(limite, ahora)
  } catch (err) {
    console.error(`cuota: el Durable Object falló para el token ${tokenId}; se deja pasar`, resumenError(err))
    return next()
  }

  const headers: Record<string, string> = {
    'X-RateLimit-Limit': String(limite),
    'X-RateLimit-Remaining': String(r.restante),
    'X-RateLimit-Reset': String(Math.floor(r.reiniciaEnMs / 1000))
  }
  if (!r.permitido) {
    throw new ApiError(
      429,
      'cuota_agotada',
      'Se agotó la cuota diaria de este token. Se reinicia a la medianoche UTC.',
      { ...headers, 'Retry-After': String(segundosHasta(r.reiniciaEnMs, ahora)) }
    )
  }
  for (const [k, v] of Object.entries(headers)) c.header(k, v)
  await next()
}

/** Cadena para rutas con token, tras `rateLimitIp`: auth → límite por token → cuota diaria. */
export const conToken = (scope: Scope) => [requireToken(scope), rateLimitToken, cuota] as const

/** Cadena de las rutas internas (Fase B), tras `rateLimitIp`: auth `interno` → límite por token, sin cuota diaria. */
export const conTokenInterno = () => [requireToken('interno'), rateLimitToken] as const

/**
 * `/v1/*` con límite por IP, salvo exactamente `POST /v1/registro` (tiene su propio límite) y el
 * OpenAPI. `/v1/registro/verificar` sí pasa por el límite por IP.
 */
export function excluidaDeLimiteIp(path: string): boolean {
  return path === '/v1/registro' || path === '/v1/openapi.json'
}

/** Stub del Durable Object `LimiteEstricto` de una llave (capa + IP), vía `ctx.exports` como `cuotaDe`. */
function limiteDe(c: Context<AppEnv>, llave: string) {
  const ctx = c.executionCtx as unknown as ExecutionContext
  return ctx.exports.LimiteEstricto.getByName(llave)
}

export const VENTANA_ESTRICTA_MS = 60_000

/**
 * Límite exacto por IP (Durable Object `LimiteEstricto`) para rutas sensibles y de poco tráfico: login, registro y
 * `/admin`. El limitador de Cloudflare es aproximado y una ráfaga lo supera; éste no. Si el DO falla, cae al
 * limitador aproximado `respaldo` (si lo hay) y lo registra: nunca deja la ruta sin ningún límite.
 */
export function limiteEstricto(opciones: {
  capa: string
  limite: number
  codigo: string
  mensaje: string
  respaldo?: (env: Env) => RateLimit
}): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const ahora = Date.now()
    let ok: boolean
    let reiniciaEnMs = ahora + VENTANA_ESTRICTA_MS
    try {
      const r = await limiteDe(c, `${opciones.capa}:${claveIp(c)}`).consumir(opciones.limite, VENTANA_ESTRICTA_MS, ahora)
      ok = r.permitido
      reiniciaEnMs = r.reiniciaEnMs
    } catch (err) {
      console.error(`limite estricto ${opciones.capa}: el Durable Object falló; se usa el respaldo`, resumenError(err))
      ok = opciones.respaldo ? await permitido(opciones.respaldo(c.env), claveIp(c), opciones.capa) : true
    }
    if (!ok) {
      throw new ApiError(429, opciones.codigo, opciones.mensaje, { 'Retry-After': String(segundosHasta(reiniciaEnMs, ahora)) })
    }
    await next()
  }
}
