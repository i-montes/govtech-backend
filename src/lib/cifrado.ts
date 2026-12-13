/**
 * Cifrado simétrico (AES-256-GCM) para guardar datos que hay que poder leer de nuevo, como el teléfono al que se
 * le envían los avisos. La clave es `TELEFONO_CLAVE`: 32 bytes en base64. Formato: `v1:<base64(iv de 12 bytes +
 * texto cifrado)>`. Cambiar la clave deja ilegible lo guardado.
 */
const PREFIJO = 'v1:'

const aBytes = (b64: string): Uint8Array => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
const aBase64 = (b: Uint8Array): string => btoa(String.fromCharCode(...b))

async function clave(claveB64: string | undefined): Promise<CryptoKey> {
  const bruta = claveB64 ? aBytes(claveB64.trim()) : new Uint8Array()
  if (bruta.length !== 32) throw new Error('cifrado: la clave debe ser de 32 bytes en base64')
  return crypto.subtle.importKey('raw', bruta, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

export async function cifrar(claveB64: string | undefined, texto: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await clave(claveB64), new TextEncoder().encode(texto))
  )
  const todo = new Uint8Array(iv.length + ct.length)
  todo.set(iv)
  todo.set(ct, iv.length)
  return PREFIJO + aBase64(todo)
}

export async function descifrar(claveB64: string | undefined, cifrado: string): Promise<string> {
  if (!cifrado.startsWith(PREFIJO)) throw new Error('cifrado: formato desconocido')
  const todo = aBytes(cifrado.slice(PREFIJO.length))
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: todo.slice(0, 12) }, await clave(claveB64), todo.slice(12))
  return new TextDecoder().decode(pt)
}
