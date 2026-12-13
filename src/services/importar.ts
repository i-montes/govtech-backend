import { eq, getTableColumns, inArray } from 'drizzle-orm'
import { documentoContratistaGuardable, normalizarDocumento } from '../lib/documentos.ts'
import type { SQLiteColumn, SQLiteTable } from 'drizzle-orm/sqlite-core'
import { z } from 'zod'
import { getDb } from '../db/client.ts'
import { ayudas, contratos, entidades, fuentes, programas } from '../db/schema.ts'
import { CsvError, csvAFilas, type ErrorFila } from '../lib/csv.ts'
import { ApiError, resumenError } from '../lib/errors.ts'
import { guardarCrudo } from './archivos.ts'

export const MAX_CUERPO = 5 * 1024 * 1024
export const MAX_ERRORES = 100
/**
 * Tope de filas por petición. Con ~2 consultas D1 por lote de 50, y aun si todos los lotes caen al
 * reintento fila por fila, queda margen bajo el límite de consultas D1 por invocación.
 */
export const MAX_FILAS = 500
const LOTE = 50

export const TIPOS_IMPORT = ['entidades', 'programas', 'ayudas', 'contratos'] as const
export type TipoImport = (typeof TIPOS_IMPORT)[number]

type Fila = Record<string, unknown>

const demasiadoGrande = () =>
  new ApiError(413, 'cuerpo_demasiado_grande', 'El cuerpo supera el máximo de 5 MB.')

/**
 * Lee el cuerpo con un tope de bytes. Rechaza con 413 por `content-length` antes de leer y,
 * como ese header puede faltar o mentir, también al pasar el tope mientras lee.
 */
export async function leerCuerpo(req: Request, max: number): Promise<ArrayBuffer> {
  const declarado = Number(req.headers.get('content-length'))
  if (Number.isFinite(declarado) && declarado > max) throw demasiadoGrande()
  if (!req.body) return new ArrayBuffer(0)

  const reader = req.body.getReader()
  const trozos: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) {
      await reader.cancel().catch(() => {})
      throw demasiadoGrande()
    }
    trozos.push(value)
  }
  const out = new Uint8Array(total)
  let pos = 0
  for (const t of trozos) {
    out.set(t, pos)
    pos += t.byteLength
  }
  return out.buffer
}

/** `csv` o `json` según el content-type; 415 si es otro. */
export function extDeContenido(contentType: string | undefined): 'csv' | 'json' {
  const mime = contentType?.split(';')[0]!.trim().toLowerCase()
  if (mime === 'text/csv') return 'csv'
  if (mime === 'application/json') return 'json'
  throw new ApiError(
    415,
    'tipo_de_contenido_no_soportado',
    'El cuerpo debe ser text/csv o application/json.'
  )
}

const invalida = (mensaje: string) => new ApiError(400, 'solicitud_invalida', mensaje)

const esObjeto = (v: unknown): v is Fila =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

export type CuerpoParseado = {
  ext: 'csv' | 'json'
  /** Encabezado del CSV, o la unión de llaves de los objetos JSON. */
  columnas: string[]
  filas: (Fila | null)[]
  errores: ErrorFila[]
}

/** Cuerpo → filas (null = fila ya descartada, con su error en `errores`). */
export function parsearCuerpo(contentType: string | undefined, cuerpo: ArrayBuffer): CuerpoParseado {
  const ext = extDeContenido(contentType)
  let texto: string
  try {
    texto = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(cuerpo)
  } catch {
    throw invalida('El cuerpo no es UTF-8 válido.')
  }

  if (ext === 'csv') {
    try {
      return { ext, ...csvAFilas(texto) }
    } catch (err) {
      if (err instanceof CsvError) throw invalida(`CSV mal formado: ${err.message}`)
      throw err
    }
  }

  let datos: unknown
  try {
    datos = JSON.parse(texto)
  } catch {
    throw invalida('El cuerpo no es JSON válido.')
  }
  if (!Array.isArray(datos) || !datos.every(esObjeto)) {
    throw invalida('El cuerpo JSON debe ser un arreglo de objetos.')
  }
  // Solo valores planos: un objeto o arreglo anidado podría esconder columnas (p. ej. `meta.cedula`).
  if (datos.some((d) => Object.values(d).some((v) => typeof v === 'object' && v !== null))) {
    throw new ApiError(
      400,
      'formato_invalido',
      'Cada objeto del JSON debe tener solo valores planos (texto, número o null), sin objetos ni arreglos anidados.'
    )
  }
  const columnas = [...new Set(datos.flatMap((d) => Object.keys(d)))]
  return { ext, columnas, filas: datos, errores: [] }
}

// ------------------------------------------------------------ validación por tipo

const txt = (max = 500) => z.string().trim().min(1).max(max)
const opt = <T extends z.ZodType>(s: T) => s.nullable().optional()
const NUMERO = /^-?\d+(\.\d+)?$/
const num = z
  .union([z.number(), z.string().trim().regex(NUMERO).transform(Number)])
  .pipe(z.number().finite())
const entero = num.pipe(z.number().int().min(0))
const bandera = num.pipe(z.union([z.literal(0), z.literal(1)]))
const fecha = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}/)

const ESQUEMAS = {
  entidades: z.strictObject({
    id: txt(200),
    nombre: txt(),
    tipo: z.enum([
      'alcaldia',
      'gobernacion',
      'nacion',
      'privado',
      'operador_pago',
      'camara_comercio',
      'otro_publico'
    ]),
    nit: opt(txt(50).transform(normalizarDocumento)),
    municipio: opt(txt(200)),
    departamento: opt(txt(200)),
    orden: opt(txt(100))
  }),
  programas: z.strictObject({
    id: txt(200),
    nombre: txt(),
    entidad_id: opt(txt(200)),
    operador_id: opt(txt(200)),
    municipio: opt(txt(200)),
    tipo_apoyo: opt(txt(200)),
    poblacion: opt(txt(1000)),
    incluye_informales: opt(bandera),
    monto_anunciado: opt(num),
    norma: opt(txt(1000)),
    fecha_inicio: opt(fecha),
    fecha_fin: opt(fecha),
    fuente_id: opt(txt(200)),
    url_referencia: opt(txt(2000))
  }),
  ayudas: z
    .strictObject({
      id: txt(200),
      id_protegido: opt(z.string().regex(/^[0-9a-f]{64}$/)),
      entidad_id: txt(200),
      programa_id: opt(txt(200)),
      monto: opt(num),
      tipo: opt(txt(200)),
      fecha: opt(fecha),
      fuente: z.enum(['resolucion', 'csv', 'api', 'secop', 'agregado', 'whatsapp']),
      fuente_id: opt(txt(200)),
      estado: z.enum(['reportada', 'confirmada', 'verificada', 'en_disputa']).optional(),
      estado_fuente: opt(txt(200)),
      municipio: opt(txt(200)),
      departamento: opt(txt(200)),
      divipola: opt(z.string().regex(/^\d{5}$/)),
      comuna: opt(txt(200)),
      es_agregada: bandera.optional(),
      n_beneficiarios: opt(entero)
    })
    // Misma regla que `entregaSchema`: una individual es siempre de un beneficiario identificado
    // (cuenta en k ≥ 5 por id_protegido distinto); una agregada cuenta personas sin identificarlas.
    .superRefine((a, ctx) => {
      const err = (col: string, message: string) => ctx.addIssue({ code: 'custom', path: [col], message })
      const conId = a.id_protegido != null
      const conN = a.n_beneficiarios != null
      if ((a.es_agregada ?? 0) === 1) {
        if (!conN || a.n_beneficiarios! < 1)
          err('n_beneficiarios', 'n_beneficiarios: obligatoria y mayor o igual a 1 si es_agregada=1')
        if (conId) err('id_protegido', 'id_protegido: no se admite si es_agregada=1')
      } else {
        if (!conId) err('id_protegido', 'id_protegido: obligatoria si es_agregada=0 (ayuda individual)')
        if (conN) err('n_beneficiarios', 'n_beneficiarios: no se admite si es_agregada=0')
      }
    }),
  contratos: z.strictObject({
    id_contrato: txt(200),
    referencia: opt(txt(500)),
    proceso: opt(txt(200)),
    entidad_id: opt(txt(200)),
    programa_id: opt(txt(200)),
    contratista: opt(txt()),
    // sólo el NIT normalizado de una empresa: el documento de una persona natural no se guarda
    documento_contratista: opt(txt(50).transform(documentoContratistaGuardable)),
    tipo_contrato: opt(txt(200)),
    modalidad: opt(txt(200)),
    objeto: opt(txt(10000)),
    valor: opt(num),
    valor_facturado: opt(num),
    valor_pagado: opt(num),
    fecha_firma: opt(fecha),
    fecha_inicio: opt(fecha),
    fecha_fin: opt(fecha),
    estado: opt(txt(200)),
    municipio: opt(txt(200)),
    departamento: opt(txt(200)),
    url_proceso: opt(txt(2000)),
    origen: txt(100),
    valor_tablero: opt(num),
    fuente_id: opt(txt(200))
  })
} satisfies Record<TipoImport, z.ZodType>

type ConfigTabla = { tabla: SQLiteTable; pk: SQLiteColumn; pkProp: string }

const TABLAS: Record<TipoImport, ConfigTabla> = {
  entidades: { tabla: entidades, pk: entidades.id, pkProp: 'id' },
  programas: { tabla: programas, pk: programas.id, pkProp: 'id' },
  ayudas: { tabla: ayudas, pk: ayudas.id, pkProp: 'id' },
  contratos: { tabla: contratos, pk: contratos.idContrato, pkProp: 'idContrato' }
}

/** Columna SQL (snake_case) → propiedad Drizzle (camelCase), por tabla. */
const COLUMNAS: Record<TipoImport, Map<string, string>> = Object.fromEntries(
  TIPOS_IMPORT.map((t) => [
    t,
    new Map(Object.entries(getTableColumns(TABLAS[t].tabla)).map(([prop, col]) => [col.name, prop]))
  ])
) as Record<TipoImport, Map<string, string>>

/**
 * Columnas con PII en claro (en minúsculas). La importación nunca las acepta: los datos personales
 * solo entran por el registro de beneficiarios. `nombre` es legítimo en entidades y programas.
 */
const COLUMNAS_PII = [
  'documento',
  'cedula',
  'nombre',
  'telefono',
  'nombre_normalizado',
  'telefono_hash'
]

export type FilaValida = { ok: true; pk: string; valores: Record<string, unknown> }
export type FilaInvalida = { ok: false; mensaje: string }

/** Sin acentos (NFD sin marcas combinantes), sin espacios alrededor y en minúsculas. */
const canonica = (c: string) =>
  c.normalize('NFD').replace(/\p{M}/gu, '').trim().toLowerCase()

/**
 * Guardas que van antes de archivar el crudo; si fallan no se guarda ni se importa nada.
 * Allowlist: toda columna (sin espacios alrededor) debe ser una columna de la tabla. Una columna
 * ajena cuyo nombre canónico es de PII da `columnas_prohibidas`; cualquier otra,
 * `columnas_desconocidas`. Los mensajes dan conteos y las columnas permitidas, nunca los nombres
 * recibidos.
 */
export function revisarAntesDeArchivar(
  tipo: TipoImport,
  columnas: string[],
  filas: readonly unknown[]
): void {
  const propias = COLUMNAS[tipo]
  const ajenas = columnas.map((c) => c.trim()).filter((c) => !propias.has(c))
  const prohibidas = ajenas.filter((c) => {
    const n = canonica(c)
    return COLUMNAS_PII.includes(n) && !propias.has(n)
  })
  // Los mensajes nunca nombran las columnas recibidas: en un CSV sin encabezado son datos.
  if (prohibidas.length > 0) {
    throw new ApiError(
      400,
      'columnas_prohibidas',
      `${prohibidas.length} columnas contienen datos personales y no se aceptan. Los beneficiarios se registran por /beneficiarios.`
    )
  }
  if (ajenas.length > 0) {
    throw new ApiError(
      400,
      'columnas_desconocidas',
      `${ajenas.length} columnas no reconocidas. Columnas permitidas para ${tipo}: ${[...propias.keys()].join(', ')}.`
    )
  }
  if (filas.length > MAX_FILAS) {
    throw new ApiError(
      413,
      'demasiadas_filas',
      `El archivo tiene ${filas.length} filas y el máximo es ${MAX_FILAS}. Divide el archivo en partes de hasta ${MAX_FILAS} filas.`
    )
  }
}

/**
 * Valida una fila (columnas en snake_case, como la tabla) y la pasa a propiedades Drizzle.
 * Las celdas vacías se omiten (no se actualizan); `null` en JSON sí limpia la columna. Si la tabla
 * tiene `fuente_id` y la fila no lo trae, se usa la fuente del import. Los mensajes nombran
 * columnas, nunca valores.
 */
export function validarFila(tipo: TipoImport, fila: Fila, fuenteId: string): FilaValida | FilaInvalida {
  const columnas = COLUMNAS[tipo]

  const limpia = Object.fromEntries(Object.entries(fila).filter(([, v]) => v !== ''))
  if (columnas.has('fuente_id') && limpia.fuente_id === undefined) limpia.fuente_id = fuenteId

  const r = ESQUEMAS[tipo].safeParse(limpia)
  if (!r.success) {
    const mensajes = r.error.issues.map((i) => {
      // Inalcanzable tras `revisarAntesDeArchivar`; sin repetir los nombres por si son datos.
      if (i.code === 'unrecognized_keys') return 'columnas desconocidas'
      // Mensajes propios (regla individual/agregada): nombran la columna, nunca el valor.
      if (i.code === 'custom') return i.message
      const col = String(i.path[0] ?? '')
      return limpia[col] === undefined || limpia[col] === null
        ? `${col}: obligatoria`
        : `${col}: valor inválido`
    })
    return { ok: false, mensaje: [...new Set(mensajes)].join('; ') }
  }

  const valores: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(r.data)) {
    if (v !== undefined) valores[columnas.get(k)!] = v
  }
  return { ok: true, pk: String(valores[TABLAS[tipo].pkProp]), valores }
}

// ------------------------------------------------------------ upsert

/**
 * Columnas que el upsert nunca pisa en una fila existente, por tipo. En ayudas: `estado` lo mueve
 * el flujo de confirmaciones, y `id_protegido`, `es_agregada` y `n_beneficiarios` definen cómo
 * cuenta la fila en el k-anonimato de `v_publico_ayudas`; un import no debe poder cambiarlos.
 */
const NO_ACTUALIZABLES: Partial<Record<TipoImport, readonly string[]>> = {
  ayudas: ['estado', 'idProtegido', 'esAgregada', 'nBeneficiarios']
}

/** `set` del ON CONFLICT DO UPDATE: los valores sin la PK ni las columnas no actualizables. */
export function setAlActualizar(
  tipo: TipoImport,
  valores: Record<string, unknown>
): Record<string, unknown> {
  const fuera = new Set([TABLAS[tipo].pkProp, ...(NO_ACTUALIZABLES[tipo] ?? [])])
  return Object.fromEntries(Object.entries(valores).filter(([k]) => !fuera.has(k)))
}

export type ResultadoImport = {
  insertados: number
  actualizados: number
  errores: ErrorFila[]
  errores_total: number
}

const ERROR_RESTRICCION =
  'La fila viola una restricción de la base de datos (referencia inexistente o valor no permitido).'

/**
 * Upsert por PK en lotes de 50 con `db.batch`. Antes de cada lote consulta qué PKs ya existen,
 * para contar insertados y actualizados; una PK repetida dentro del import cuenta como
 * actualización. Si el lote falla (p. ej. una llave foránea), se reintenta fila por fila y solo
 * las filas que fallan quedan como error.
 */
export async function upsertFilas(
  env: Env,
  tipo: TipoImport,
  filas: (Fila | null)[],
  erroresPrevios: ErrorFila[],
  fuenteId: string
): Promise<ResultadoImport> {
  const errores = [...erroresPrevios]
  const validas: { fila: number; pk: string; valores: Record<string, unknown> }[] = []
  filas.forEach((f, i) => {
    if (f === null) return
    const r = validarFila(tipo, f, fuenteId)
    if (r.ok) validas.push({ fila: i + 1, pk: r.pk, valores: r.valores })
    else errores.push({ fila: i + 1, mensaje: r.mensaje })
  })

  const db = getDb(env)
  const { tabla, pk } = TABLAS[tipo]
  const vistos = new Set<string>()
  let insertados = 0
  let actualizados = 0
  const contar = (llave: string, existentes: Set<string>) => {
    if (existentes.has(llave) || vistos.has(llave)) actualizados++
    else insertados++
    vistos.add(llave)
  }

  for (let i = 0; i < validas.length; i += LOTE) {
    const lote = validas.slice(i, i + LOTE)
    const pks = [...new Set(lote.map((f) => f.pk))]
    const existentes = new Set(
      (await db.select({ pk }).from(tabla).where(inArray(pk, pks))).map((r) => String(r.pk))
    )
    const sentencias = lote.map((f) =>
      db
        .insert(tabla)
        .values(f.valores)
        .onConflictDoUpdate({ target: pk, set: setAlActualizar(tipo, f.valores) })
    )

    try {
      await db.batch(sentencias as [(typeof sentencias)[0], ...typeof sentencias])
      for (const f of lote) contar(f.pk, existentes)
    } catch (err) {
      // Solo nombre y código: el mensaje de D1 trae los valores de las filas.
      console.error(`import ${tipo}: el lote falló, se reintenta fila por fila`, resumenError(err))
      for (const [j, f] of lote.entries()) {
        try {
          await sentencias[j]!.run()
          contar(f.pk, existentes)
        } catch {
          errores.push({ fila: f.fila, mensaje: ERROR_RESTRICCION })
        }
      }
    }
  }

  errores.sort((a, b) => a.fila - b.fila)
  return {
    insertados,
    actualizados,
    errores: errores.slice(0, MAX_ERRORES),
    errores_total: errores.length
  }
}

/**
 * Import completo de un cuerpo ya leído: parsea, aplica las guardas, guarda el crudo en R2,
 * marca la fuente como descargada y hace el upsert. Las guardas no tocan R2 ni D1.
 */
export async function importarCuerpo(
  env: Env,
  p: { tipo: TipoImport; fuenteId: string; contentType: string | undefined; cuerpo: ArrayBuffer }
): Promise<ResultadoImport & { fuente: { id: string; sha256: string; llave: string } }> {
  const { ext, columnas, filas, errores } = parsearCuerpo(p.contentType, p.cuerpo)
  revisarAntesDeArchivar(p.tipo, columnas, filas)

  const { llave, sha256 } = await guardarCrudo(env, p.fuenteId, p.cuerpo, ext)
  await getDb(env)
    .update(fuentes)
    .set({ sha256, descargadaEn: new Date().toISOString() })
    .where(eq(fuentes.id, p.fuenteId))

  const r = await upsertFilas(env, p.tipo, filas, errores, p.fuenteId)
  return { ...r, fuente: { id: p.fuenteId, sha256, llave } }
}
