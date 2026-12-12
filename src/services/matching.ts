export interface PerfilDuplicado {
  idProtegido: string
  nombreNormalizado: string | null
  municipio: string
  telefonoHash: string | null
}

export interface CandidatoDuplicado {
  idProtegido: string
  metodo: string
  score: number
}

const UMBRAL_NOMBRE = 0.92

export function normalizarNombre(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .sort()
    .join(' ')
}

function jaro(a: string, b: string): number {
  if (a === b) return 1
  if (!a.length || !b.length) return 0
  const ventana = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1)
  const ma = new Array<boolean>(a.length).fill(false)
  const mb = new Array<boolean>(b.length).fill(false)
  let m = 0
  for (let i = 0; i < a.length; i++) {
    const ini = Math.max(0, i - ventana)
    const fin = Math.min(b.length - 1, i + ventana)
    for (let j = ini; j <= fin; j++) {
      if (!mb[j] && a[i] === b[j]) {
        ma[i] = true
        mb[j] = true
        m++
        break
      }
    }
  }
  if (m === 0) return 0
  let t = 0
  let k = 0
  for (let i = 0; i < a.length; i++) {
    if (!ma[i]) continue
    while (!mb[k]) k++
    if (a[i] !== b[k]) t++
    k++
  }
  return (m / a.length + m / b.length + (m - t / 2) / m) / 3
}

/** Jaro-Winkler (escala de prefijo 0.1, prefijo máximo 4), en 0..1. */
export function similitud(a: string, b: string): number {
  const j = jaro(a, b)
  let l = 0
  while (l < 4 && l < a.length && l < b.length && a[l] === b[l]) l++
  return j + l * 0.1 * (1 - j)
}

export function candidatosDuplicado(
  nuevo: PerfilDuplicado,
  existentes: PerfilDuplicado[]
): CandidatoDuplicado[] {
  const out: CandidatoDuplicado[] = []
  for (const e of existentes) {
    if (e.idProtegido === nuevo.idProtegido) continue
    if (nuevo.telefonoHash && e.telefonoHash === nuevo.telefonoHash) {
      out.push({ idProtegido: e.idProtegido, metodo: 'mismo_telefono', score: 1 })
      continue
    }
    if (nuevo.nombreNormalizado && e.nombreNormalizado && e.municipio === nuevo.municipio) {
      const score = similitud(nuevo.nombreNormalizado, e.nombreNormalizado)
      if (score >= UMBRAL_NOMBRE) {
        out.push({ idProtegido: e.idProtegido, metodo: 'nombre_similar+municipio', score })
      }
    }
  }
  return out
}
