const enc = new TextEncoder()

const toHex = (buf: ArrayBuffer): string =>
  [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')

/**
 * hex(HMAC-SHA256(llave = secret, mensaje = data)), en minúsculas. `data` puede ser texto (UTF-8)
 * o los bytes crudos de un cuerpo (p. ej. para verificar la firma de un webhook).
 */
export async function hmacHex(secret: string, data: string | ArrayBuffer | Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  )
  const bytes = typeof data === 'string' ? enc.encode(data) : data
  return toHex(await crypto.subtle.sign('HMAC', key, bytes))
}

/**
 * Devuelve el secreto o lanza un `Error` genérico si está vacío o sin definir. Un HMAC con llave
 * vacía daría hashes predecibles; el `errorHandler` global convierte este error en un 500 sin
 * detalles. El mensaje no nombra el secreto.
 */
export function exigirSecreto(valor: string | undefined): string {
  if (!valor) throw new Error('secreto no configurado')
  return valor
}

export async function sha256Hex(data: ArrayBuffer | string): Promise<string> {
  const buf = typeof data === 'string' ? enc.encode(data) : data
  return toHex(await crypto.subtle.digest('SHA-256', buf))
}

/** `bytes` bytes aleatorios codificados en base64url sin relleno. */
export function randomToken(bytes: number): string {
  const arr = crypto.getRandomValues(new Uint8Array(bytes))
  let bin = ''
  for (const b of arr) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Comparación sin corte temprano en el contenido; si el largo difiere devuelve false. */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}
