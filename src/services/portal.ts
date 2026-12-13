/**
 * Cifras del portal (Diseño parte 1: vistas de búsqueda específica y de veeduría). Todo sale agregado y con
 * k-anonimato: una celda con menos de `K` beneficiarios distintos se devuelve `suprimido: true` y sin cifras.
 *
 * `demo = true` lee sólo los datos sintéticos (`sintetico = 1`); si no, sólo los reales. Nunca se mezclan.
 *
 * Definiciones (las mismas del spec `docs/superpowers/specs/2026-12-12-diseno-parte-1-vistas-y-endpoints.md`):
 * - atendidos: beneficiarios distintos con al menos una ayuda (+ `n_beneficiarios` de las ayudas agregadas);
 * - reportado: suma de `monto`; confirmado: ayudas `confirmada` o `verificada`;
 * - auditado: ayudas `verificada` o con una auditoría `conforme`;
 * - elegibles: beneficiarios con elegibilidad `elegible`; si la entidad aún no registró ninguna, los registrados;
 * - por atender = elegibles − atendidos; cobertura = atendidos / elegibles.
 * - `mes` (YYYY-MM) es un corte acumulado: todo lo entregado hasta ese mes inclusive.
 */

export const K = 5

export type Filtros = {
  demo: boolean
  mes?: string
  municipio?: string
  comuna?: string
  programa?: string
}

type Fila = Record<string, string | number | null>

const ATENDIDOS = `COUNT(DISTINCT CASE WHEN a.es_agregada = 0 THEN a.id_protegido END)
  + COALESCE(SUM(CASE WHEN a.es_agregada = 1 THEN a.n_beneficiarios END), 0)`

const DINERO = `COALESCE(SUM(a.monto), 0) AS reportado,
  COALESCE(SUM(CASE WHEN a.estado IN ('confirmada','verificada') THEN a.monto END), 0) AS confirmado,
  COALESCE(SUM(CASE WHEN a.estado = 'verificada'
    OR EXISTS (SELECT 1 FROM auditorias x WHERE x.ayuda_id = a.id AND x.resultado = 'conforme')
    THEN a.monto END), 0) AS auditado`

/** WHERE de ayudas con sus parámetros. Municipio y comuna se comparan sin distinguir mayúsculas. */
function dondeAyudas(f: Filtros): { sql: string; args: (string | number)[] } {
  const w = ['a.sintetico = ?']
  const args: (string | number)[] = [f.demo ? 1 : 0]
  if (f.mes) (w.push("substr(a.fecha, 1, 7) <= ?"), args.push(f.mes))
  if (f.municipio) (w.push('upper(a.municipio) = upper(?)'), args.push(f.municipio))
  if (f.comuna) (w.push('upper(a.comuna) = upper(?)'), args.push(f.comuna))
  if (f.programa) (w.push('a.programa_id = ?'), args.push(f.programa))
  return { sql: w.join(' AND '), args }
}

async function todas(db: D1Database, sql: string, args: (string | number)[]): Promise<Fila[]> {
  return (await db.prepare(sql).bind(...args).all<Fila>()).results
}

const n = (v: unknown): number => (typeof v === 'number' ? v : Number(v ?? 0))
const redondeo = (x: number) => Math.round(x * 1000) / 1000

/** Universo de elegibles agrupado por `agrupar` (municipio, comuna o nada). */
async function elegibles(
  db: D1Database,
  f: Filtros,
  agrupar: 'municipio' | 'comuna' | null
): Promise<{ fuente: 'elegibilidad' | 'registrados'; por: Map<string, number> }> {
  const sint = f.demo ? 1 : 0
  const hay = await db
    .prepare(
      `SELECT 1 FROM elegibilidad e JOIN beneficiarios b ON b.id_protegido = e.id_protegido
       WHERE b.sintetico = ? ${f.programa ? 'AND e.programa_id = ?' : ''} LIMIT 1`
    )
    .bind(...(f.programa ? [sint, f.programa] : [sint]))
    .first()
  const col = agrupar ? `b.${agrupar}` : "''"
  const w = ['b.sintetico = ?']
  const args: (string | number)[] = [sint]
  if (f.municipio) (w.push('upper(b.municipio) = upper(?)'), args.push(f.municipio))
  if (f.comuna) (w.push('upper(b.comuna) = upper(?)'), args.push(f.comuna))
  let sql: string
  if (hay) {
    w.push("e.estado = 'elegible'")
    if (f.programa) (w.push('e.programa_id = ?'), args.push(f.programa))
    sql = `SELECT ${col} AS k, COUNT(DISTINCT e.id_protegido) AS n FROM elegibilidad e
           JOIN beneficiarios b ON b.id_protegido = e.id_protegido WHERE ${w.join(' AND ')} GROUP BY 1`
  } else {
    sql = `SELECT ${col} AS k, COUNT(*) AS n FROM beneficiarios b WHERE ${w.join(' AND ')} GROUP BY 1`
  }
  const por = new Map<string, number>()
  for (const r of await todas(db, sql, args)) por.set(String(r.k ?? '').toUpperCase(), n(r.n))
  return { fuente: hay ? 'elegibilidad' : 'registrados', por }
}

export type Resumen =
  | { suprimido: true }
  | {
      suprimido: false
      atendidos: number
      reportado: number
      confirmado: number
      auditado: number
      elegibles: number | null
      por_atender: number | null
      cobertura: number | null
    }

function resumen(r: Fila | undefined, eleg: number | undefined): Resumen {
  const atendidos = n(r?.atendidos)
  if (atendidos < K) return { suprimido: true }
  const e = eleg !== undefined && eleg >= K ? eleg : null
  return {
    suprimido: false,
    atendidos,
    reportado: n(r?.reportado),
    confirmado: n(r?.confirmado),
    auditado: n(r?.auditado),
    elegibles: e,
    por_atender: e === null ? null : Math.max(e - atendidos, 0),
    cobertura: e === null ? null : redondeo(Math.min(atendidos / e, 1))
  }
}

async function corte(db: D1Database, f: Filtros): Promise<string | null> {
  const w = dondeAyudas(f)
  const r = await db.prepare(`SELECT MAX(a.fecha) AS corte FROM ayudas a WHERE ${w.sql}`).bind(...w.args).first<Fila>()
  return (r?.corte as string | null) ?? null
}

/**
 * `fecha_corte` sólo se publica con la celda: en una suprimida diría que hay entre 1 y 4 personas (una vacía da null)
 * y la fecha de la última entrega, justo lo que la supresión oculta.
 */
export const corteVisible = (r: Resumen, c: string | null): string | null => (r.suprimido ? null : c)

async function meses(db: D1Database, demo: boolean): Promise<string[]> {
  const filas = await todas(
    db,
    `SELECT substr(a.fecha, 1, 7) AS mes FROM ayudas a WHERE a.sintetico = ? AND a.fecha IS NOT NULL
     GROUP BY 1 HAVING ${ATENDIDOS} >= ${K} ORDER BY 1`,
    [demo ? 1 : 0]
  )
  return filas.map((r) => String(r.mes))
}

/**
 * La confirmación: qué dijeron los beneficiarios de lo que la entidad reportó. `cuadra` = recibió todo; `no_cuadra`
 * = recibió menos o nada. `diferencia` = lo reportado menos lo que las personas dicen haber recibido, en las que no
 * cuadran. Cada conteo es de personas distintas y se suprime si es menor que K.
 */
export async function confirmaciones(db: D1Database, f: Filtros) {
  const w = dondeAyudas(f)
  const filas = await todas(
    db,
    `SELECT c.respuesta, COUNT(DISTINCT a.id_protegido) AS personas, COUNT(*) AS respuestas,
       COALESCE(SUM(a.monto), 0) AS reportado, COALESCE(SUM(c.monto_reportado), 0) AS dicen_recibido
     FROM confirmaciones c JOIN ayudas a ON a.id = c.ayuda_id WHERE ${w.sql} GROUP BY c.respuesta`,
    w.args
  )
  const de = (r: string) => filas.find((x) => x.respuesta === r)
  const celda = (r: string) => {
    const x = de(r)
    return x && n(x.personas) >= K ? { personas: n(x.personas), respuestas: n(x.respuestas), reportado: n(x.reportado) } : null
  }
  const noCuadra = ['menos', 'nada'].map(de).filter((x): x is Fila => x !== undefined)
  const pNo = noCuadra.reduce((s, x) => s + n(x.personas), 0)
  const diferencia = noCuadra.reduce(
    (s, x) => s + n(x.reportado) - (x.respuesta === 'nada' ? 0 : n(x.dicen_recibido)),
    0
  )
  return {
    cuadra: celda('todo'),
    recibio_menos: celda('menos'),
    no_recibio: celda('nada'),
    no_cuadra: pNo >= K ? { personas: pNo, diferencia } : null
  }
}

/** Panorama general: una fila por ciudad, con el total y los meses disponibles. */
export async function panorama(db: D1Database, f: Filtros) {
  const w = dondeAyudas(f)
  const [filas, total, eleg, ms, c] = await Promise.all([
    todas(
      db,
      `SELECT a.municipio, ${ATENDIDOS} AS atendidos, ${DINERO} FROM ayudas a
       WHERE ${w.sql} AND a.municipio IS NOT NULL GROUP BY a.municipio ORDER BY atendidos DESC`,
      w.args
    ),
    db.prepare(`SELECT ${ATENDIDOS} AS atendidos, ${DINERO} FROM ayudas a WHERE ${w.sql}`).bind(...w.args).first<Fila>(),
    elegibles(db, f, 'municipio'),
    meses(db, f.demo),
    corte(db, f)
  ])
  const totAt = n(total?.atendidos)
  const ciudades = filas.map((r) => {
    const m = String(r.municipio)
    const res = resumen(r, eleg.por.get(m.toUpperCase()))
    return res.suprimido
      ? { municipio: m, ...res }
      : { municipio: m, pct_del_total: totAt ? redondeo(res.atendidos / totAt) : null, ...res }
  })
  const totEleg = [...eleg.por.values()].reduce((s, x) => s + x, 0)
  const tot = resumen(total ?? undefined, totEleg)
  return {
    mes: f.mes ?? null,
    meses: ms,
    fecha_corte: corteVisible(tot, c),
    elegibles_fuente: eleg.fuente,
    total: tot,
    ciudades
  }
}

/** Panel de una ciudad: su resumen, ayudas por comuna y por programa (cada celda con k ≥ 5). */
export async function panoramaCiudad(db: D1Database, f: Filtros & { municipio: string }) {
  const w = dondeAyudas(f)
  const [tot, porComuna, porPrograma, eleg, elegComuna, c] = await Promise.all([
    db.prepare(`SELECT ${ATENDIDOS} AS atendidos, ${DINERO} FROM ayudas a WHERE ${w.sql}`).bind(...w.args).first<Fila>(),
    todas(
      db,
      `SELECT a.comuna, ${ATENDIDOS} AS atendidos, ${DINERO} FROM ayudas a
       WHERE ${w.sql} GROUP BY a.comuna ORDER BY atendidos DESC`,
      w.args
    ),
    todas(
      db,
      `SELECT a.programa_id, p.nombre AS programa, ${ATENDIDOS} AS atendidos, ${DINERO} FROM ayudas a
       LEFT JOIN programas p ON p.id = a.programa_id WHERE ${w.sql} GROUP BY a.programa_id ORDER BY atendidos DESC`,
      w.args
    ),
    elegibles(db, f, null),
    elegibles(db, f, 'comuna'),
    corte(db, f)
  ])
  if (n(tot?.atendidos) === 0) return null
  const conf = await confirmaciones(db, f)
  const visibles = <T extends Fila>(xs: T[]) => xs.filter((r) => n(r.atendidos) >= K)
  const sinMonto = (r: Fila) => ({ atendidos: n(r.atendidos), reportado: n(r.reportado), confirmado: n(r.confirmado), auditado: n(r.auditado) })
  const res = resumen(tot ?? undefined, eleg.por.get(''))
  return {
    municipio: f.municipio,
    mes: f.mes ?? null,
    fecha_corte: corteVisible(res, c),
    elegibles_fuente: eleg.fuente,
    resumen: res,
    confirmacion: conf,
    por_comuna: visibles(porComuna).map((r) => ({
      comuna: r.comuna,
      ...resumen(r, elegComuna.por.get(String(r.comuna ?? '').toUpperCase()))
    })),
    por_programa: visibles(porPrograma).map((r) => ({ programa_id: r.programa_id, programa: r.programa, ...sinMonto(r) })),
    celdas_suprimidas: porComuna.length - visibles(porComuna).length + porPrograma.length - visibles(porPrograma).length
  }
}

/** Comerciantes atendidos por ciudad y su porcentaje del total (Inicio · las ayudas en el territorio). */
export async function territorio(db: D1Database, f: Filtros) {
  const w = dondeAyudas(f)
  const [filas, total] = await Promise.all([
    todas(
      db,
      `SELECT a.municipio, ${ATENDIDOS} AS atendidos FROM ayudas a WHERE ${w.sql} AND a.municipio IS NOT NULL
       GROUP BY a.municipio ORDER BY atendidos DESC`,
      w.args
    ),
    db.prepare(`SELECT ${ATENDIDOS} AS atendidos FROM ayudas a WHERE ${w.sql}`).bind(...w.args).first<Fila>()
  ])
  const t = n(total?.atendidos)
  return {
    total: t >= K ? t : null,
    ciudades: filas.map((r) =>
      n(r.atendidos) >= K
        ? { municipio: r.municipio, suprimido: false, atendidos: n(r.atendidos), pct: t ? redondeo(n(r.atendidos) / t) : null }
        : { municipio: r.municipio, suprimido: true }
    )
  }
}

/** Impacto: atendidos vs elegibles, entregas incompatibles evitadas, recursos y avance por mes. */
export async function impacto(db: D1Database, f: Filtros) {
  const w = dondeAyudas(f)
  const sint = f.demo ? 1 : 0
  const [tot, eleg, porMes, bloqueos, duplicados] = await Promise.all([
    db.prepare(`SELECT ${ATENDIDOS} AS atendidos, ${DINERO} FROM ayudas a WHERE ${w.sql}`).bind(...w.args).first<Fila>(),
    elegibles(db, f, null),
    todas(
      db,
      `SELECT substr(a.fecha, 1, 7) AS mes, ${ATENDIDOS} AS atendidos, COALESCE(SUM(a.monto), 0) AS monto
       FROM ayudas a WHERE ${w.sql} AND a.fecha IS NOT NULL GROUP BY 1 ORDER BY 1`,
      w.args
    ),
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM verificaciones_beneficiario v JOIN beneficiarios b ON b.id_protegido = v.id_protegido
         WHERE v.bloqueo_validado = 1 AND b.sintetico = ?`
      )
      .bind(sint)
      .first<Fila>(),
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM posibles_duplicados d JOIN beneficiarios b ON b.id_protegido = d.id_protegido_a
         WHERE d.estado = 'confirmado' AND b.sintetico = ?`
      )
      .bind(sint)
      .first<Fila>()
  ])
  const r = resumen(tot ?? undefined, eleg.por.get(''))
  const conf = await confirmaciones(db, f)
  const evitadas = n(bloqueos?.n) + n(duplicados?.n)
  return {
    elegibles_fuente: eleg.fuente,
    resumen: r,
    // Conteo de casos, no de personas: igual se suprime si es menor que K.
    entregas_incompatibles_evitadas: evitadas >= K ? evitadas : null,
    recursos: r.suprimido ? null : { reportado: r.reportado, verificado: r.auditado },
    confirmacion: conf,
    avance_mensual: porMes.map((m) =>
      n(m.atendidos) >= K
        ? { mes: m.mes, suprimido: false, atendidos: n(m.atendidos), monto: n(m.monto) }
        : { mes: m.mes, suprimido: true }
    )
  }
}

/** «Consulta específica»: el resumen de una combinación de ciudad, comuna, mes y programa. */
export async function consulta(db: D1Database, f: Filtros) {
  const w = dondeAyudas(f)
  const [tot, eleg, c] = await Promise.all([
    db.prepare(`SELECT ${ATENDIDOS} AS atendidos, ${DINERO} FROM ayudas a WHERE ${w.sql}`).bind(...w.args).first<Fila>(),
    elegibles(db, f, null),
    corte(db, f)
  ])
  const res = resumen(tot ?? undefined, eleg.por.get(''))
  return {
    filtros: { ciudad: f.municipio ?? null, comuna: f.comuna ?? null, mes: f.mes ?? null, programa: f.programa ?? null },
    fecha_corte: corteVisible(res, c),
    elegibles_fuente: eleg.fuente,
    ...res
  }
}

// ------------------------------------------------------------ catálogos

export async function catalogoCiudades(db: D1Database, demo: boolean) {
  const filas = await todas(
    db,
    // departamento y divipola vienen de cada ayuda: buscarlos por nombre confunde municipios homónimos.
    `SELECT a.municipio, a.departamento, a.divipola
     FROM ayudas a WHERE a.sintetico = ? AND a.municipio IS NOT NULL
     GROUP BY a.municipio, a.departamento, a.divipola HAVING ${ATENDIDOS} >= ${K} ORDER BY a.municipio, a.divipola`,
    [demo ? 1 : 0]
  )
  return filas
}

export async function catalogoComunas(db: D1Database, demo: boolean, municipio: string) {
  return todas(
    db,
    `SELECT a.comuna, (SELECT c.nombre FROM comunas c WHERE upper(c.municipio) = upper(a.municipio) AND c.comuna = a.comuna) AS nombre
     FROM ayudas a WHERE a.sintetico = ? AND upper(a.municipio) = upper(?) AND a.comuna IS NOT NULL
     GROUP BY a.comuna HAVING ${ATENDIDOS} >= ${K}
     ORDER BY CASE WHEN a.comuna GLOB '[0-9]*' THEN CAST(a.comuna AS INTEGER) END, a.comuna`,
    [demo ? 1 : 0, municipio]
  )
}

export async function catalogoProgramas(db: D1Database, demo: boolean, municipio?: string) {
  const args: (string | number)[] = [demo ? 1 : 0]
  if (municipio) args.push(municipio)
  return todas(
    db,
    `SELECT a.programa_id, p.nombre, ps.foco FROM ayudas a JOIN programas p ON p.id = a.programa_id
     LEFT JOIN programa_seguimiento ps ON ps.programa_id = a.programa_id
     WHERE a.sintetico = ? ${municipio ? 'AND upper(a.municipio) = upper(?)' : ''}
     GROUP BY a.programa_id HAVING ${ATENDIDOS} >= ${K} ORDER BY p.nombre`,
    args
  )
}

export const catalogoPeriodos = meses

// ------------------------------------------------------------ alertas públicas

export const REFERENCIA = /^REC-\d{1,10}$/

/** Estado de la entrega que muestra el portal en cada alerta. */
export const ESTADOS_ENTREGA = ['autorizada', 'con_alerta', 'bloqueada'] as const

/** Referencia pública de una alerta: `REC-` + su id con 4 dígitos como mínimo (REC-0248). */
export const referenciaDe = (id: number) => `REC-${String(id).padStart(4, '0')}`

const COLUMNAS_ALERTA = `al.referencia_publica AS referencia, al.tipo, al.municipio AS ciudad, al.comuna,
  al.programa_id, p.nombre AS programa, substr(al.creada, 1, 10) AS fecha, al.estado_entrega, al.titulo,
  al.detalle_disponible, al.alertado_por, al.fuente_nombre, al.fuente_url, al.fuente_fecha`

export type FiltrosAlertas = {
  demo: boolean
  referencia?: string
  ciudad?: string
  comuna?: string
  programa?: string
  mes?: string
  tipo?: string
  estado?: string
  pagina: number
  porPagina: number
}

/** Sólo alertas publicadas (con `referencia_publica`). Las de ayudas sintéticas sólo en la demo. */
export async function buscarAlertas(db: D1Database, f: FiltrosAlertas) {
  const w = ['al.referencia_publica IS NOT NULL', 'COALESCE(a.sintetico, 0) = ?']
  const args: (string | number)[] = [f.demo ? 1 : 0]
  if (f.referencia) (w.push('al.referencia_publica = ?'), args.push(f.referencia))
  if (f.ciudad) (w.push('upper(al.municipio) = upper(?)'), args.push(f.ciudad))
  if (f.comuna) (w.push('upper(al.comuna) = upper(?)'), args.push(f.comuna))
  if (f.programa) (w.push('al.programa_id = ?'), args.push(f.programa))
  if (f.mes) (w.push('substr(al.creada, 1, 7) = ?'), args.push(f.mes))
  if (f.tipo) (w.push('al.tipo = ?'), args.push(f.tipo))
  if (f.estado) (w.push('al.estado_entrega = ?'), args.push(f.estado))
  const desde = `FROM alertas al LEFT JOIN ayudas a ON a.id = al.ayuda_id LEFT JOIN programas p ON p.id = al.programa_id
    WHERE ${w.join(' AND ')}`
  const [total, filas] = await Promise.all([
    db.prepare(`SELECT COUNT(*) AS n ${desde}`).bind(...args).first<Fila>(),
    todas(
      db,
      `SELECT ${COLUMNAS_ALERTA} ${desde} ORDER BY al.creada DESC, al.id DESC LIMIT ? OFFSET ?`,
      [...args, f.porPagina, (f.pagina - 1) * f.porPagina]
    )
  ])
  return { pagina: f.pagina, por_pagina: f.porPagina, total: n(total?.n), datos: filas }
}

/** El recorrido de una alerta. El historial sólo sale si `detalle_disponible = 1`. */
export async function alertaPorReferencia(db: D1Database, demo: boolean, referencia: string) {
  const al = await db
    .prepare(
      `SELECT al.id, ${COLUMNAS_ALERTA}, al.descripcion_publica, al.proximo_paso, al.actualizada
       FROM alertas al LEFT JOIN ayudas a ON a.id = al.ayuda_id LEFT JOIN programas p ON p.id = al.programa_id
       WHERE al.referencia_publica = ? AND COALESCE(a.sintetico, 0) = ?`
    )
    .bind(referencia, demo ? 1 : 0)
    .first<Fila>()
  if (!al) return null
  const { id, ...publica } = al
  const historial =
    al.detalle_disponible === 1
      ? await todas(
          db,
          `SELECT titulo, descripcion_publica, fecha_evento FROM alertas_historial WHERE alerta_id = ?
           ORDER BY fecha_evento, id`,
          [id as number]
        )
      : []
  return {
    ...publica,
    descripcion_publica: al.detalle_disponible === 1 ? publica.descripcion_publica : null,
    historial
  }
}
