import { sha256Hex } from '../lib/crypto.ts'
import { ApiError } from '../lib/errors.ts'

const SEGMENTO = /^[A-Za-z0-9._-]+$/

/** Valida un segmento de llave: sin `/`, sin `.`/`..` y sin `..` dentro. */
function segmento(valor: string): string {
  if (!SEGMENTO.test(valor) || valor === '.' || valor === '..' || valor.includes('..')) {
    throw new ApiError(400, 'clave_invalida', 'Identificador de archivo inválido.')
  }
  return valor
}

export function llaveFuente(fuenteId: string, sha: string, ext: string): string {
  return `fuentes/${segmento(fuenteId)}/${segmento(sha)}.${segmento(ext).toLowerCase()}`
}

export function llaveDocumento(id: string, ext: string): string {
  return `documentos/${segmento(id)}.${segmento(ext).toLowerCase()}`
}

/** Guarda el archivo crudo en R2 con llave por contenido. Idempotente: si existe, no reescribe. */
export async function guardarCrudo(
  env: Pick<Env, 'ARCHIVOS'>,
  fuenteId: string,
  body: ArrayBuffer,
  ext: string
): Promise<{ llave: string; sha256: string }> {
  const sha256 = await sha256Hex(body)
  const llave = llaveFuente(fuenteId, sha256, ext)
  if (!(await env.ARCHIVOS.head(llave))) {
    await env.ARCHIVOS.put(llave, body, { customMetadata: { sha256 } })
  }
  return { llave, sha256 }
}

/**
 * Llave R2 del archivo de un documento. Usa `ruta_local` si sigue el formato de `llaveDocumento`
 * (`documentos/<id>.<ext>`); si no, la arma con el id y la extensión. Lanza `ApiError` 400 si
 * el id o la extensión no son segmentos válidos, aunque `ruta_local` lo sea: el id y la extensión
 * también van en el nombre del adjunto.
 */
export function llaveArchivoDocumento(id: string, ext: string, rutaLocal?: string | null): string {
  const derivada = llaveDocumento(id, ext)
  if (rutaLocal) {
    const m = /^documentos\/([^/]+)\.([^./]+)$/.exec(rutaLocal)
    if (m) {
      try {
        if (llaveDocumento(m[1]!, m[2]!) === rutaLocal) return rutaLocal
      } catch {
        // ruta_local no válida: se usa la llave derivada.
      }
    }
  }
  return derivada
}

/** `content-type` según la extensión: solo PDF se declara; el resto va como binario opaco. */
export function tipoContenido(ext: string): string {
  return ext.toLowerCase() === 'pdf' ? 'application/pdf' : 'application/octet-stream'
}
