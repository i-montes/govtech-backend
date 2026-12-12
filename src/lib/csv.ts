/** CSV mal formado (comillas sin cerrar, encabezado inválido). */
export class CsvError extends Error {}

/**
 * Parser RFC 4180: campos separados por coma, registros por CRLF o LF, campos entre comillas
 * con `""` como comilla escapada y saltos de línea dentro. Quita el BOM inicial. Un salto de
 * línea final no crea un registro vacío.
 */
export function parsearCsv(texto: string): string[][] {
  const s = texto.charCodeAt(0) === 0xfeff ? texto.slice(1) : texto
  const registros: string[][] = []
  let registro: string[] = []
  let campo = ''
  let i = 0
  const n = s.length
  if (n === 0) return registros

  while (i < n) {
    const ch = s[i]!
    if (ch === '"' && campo === '') {
      // Campo entre comillas.
      i++
      for (;;) {
        if (i >= n) throw new CsvError('Comillas sin cerrar.')
        const q = s[i]!
        if (q === '"') {
          if (s[i + 1] === '"') {
            campo += '"'
            i += 2
            continue
          }
          i++
          break
        }
        campo += q
        i++
      }
      const sig = s[i]
      if (sig !== undefined && sig !== ',' && sig !== '\n' && sig !== '\r') {
        throw new CsvError('Texto después de una comilla de cierre.')
      }
      continue
    }
    if (ch === ',') {
      registro.push(campo)
      campo = ''
      i++
      continue
    }
    if (ch === '\r' || ch === '\n') {
      registro.push(campo)
      registros.push(registro)
      registro = []
      campo = ''
      i += ch === '\r' && s[i + 1] === '\n' ? 2 : 1
      continue
    }
    campo += ch
    i++
  }
  // Último registro sin salto de línea final.
  const terminaEnSalto = s.endsWith('\n') || s.endsWith('\r')
  if (!terminaEnSalto) {
    registro.push(campo)
    registros.push(registro)
  }
  return registros
}

export type ErrorFila = { fila: number; mensaje: string }

/**
 * CSV con encabezado → objetos. `filas[i]` es la fila de datos `i + 1`; las filas con otro número
 * de columnas quedan en `null` y su error en `errores`.
 */
export function csvAFilas(texto: string): {
  columnas: string[]
  filas: (Record<string, string> | null)[]
  errores: ErrorFila[]
} {
  const [encabezado, ...datos] = parsearCsv(texto)
  if (!encabezado) throw new CsvError('El CSV no tiene encabezado.')
  const columnas = encabezado.map((c) => c.trim())
  if (columnas.some((c) => c === '')) throw new CsvError('El encabezado tiene una columna vacía.')
  if (new Set(columnas).size !== columnas.length) {
    throw new CsvError('El encabezado tiene columnas repetidas.')
  }

  const filas: (Record<string, string> | null)[] = []
  const errores: ErrorFila[] = []
  datos.forEach((valores, i) => {
    if (valores.length !== columnas.length) {
      filas.push(null)
      errores.push({
        fila: i + 1,
        mensaje: `La fila tiene ${valores.length} columnas y el encabezado ${columnas.length}.`
      })
      return
    }
    filas.push(Object.fromEntries(columnas.map((c, j) => [c, valores[j]!])))
  })
  return { columnas, filas, errores }
}
