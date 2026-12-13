/**
 * Cifras del observatorio «Verídia Transparencia» (Diseño parte 2,
 * `docs/superpowers/specs/2026-12-13-diseno-parte-2-transparencia.md`).
 *
 * - Programas, contratos, documentos, verificaciones y plata son **reales** y salen de las tablas de seguimiento.
 * - Lo que cuenta personas (comunas, beneficiarios) lee `ayudas`: `demo = true` sólo lo sintético, si no sólo lo real.
 *   Todo conteo de personas es una celda con k ≥ 5: si no, `{ suprimido: true }` y sin cifras.
 * - Nunca sale una persona, un documento de contratista persona natural ni texto de informes.
 */
import { esNitPersonaJuridica, esPersonaNatural, normalizarDocumento } from '../lib/documentos.ts'
import { fechaCo } from '../lib/hora-co.ts'
import { K } from './portal.ts'

type Valor = string | number | null
type Fila = Record<string, Valor>
type Args = (string | number)[]

async function todas(db: D1Database, sql: string, args: Args = []): Promise<Fila[]> {
  return (await db.prepare(sql).bind(...args).all<Fila>()).results
}
async function una(db: D1Database, sql: string, args: Args = []): Promise<Fila | null> {
  return (await db.prepare(sql).bind(...args).first<Fila>()) ?? null
}

const n = (v: unknown): number => (typeof v === 'number' ? v : Number(v ?? 0))
/** Número o `null`: «sin dato» nunca es cero. */
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v))
const redondeo = (x: number) => Math.round(x * 1000) / 1000

export const SUPRIMIDO = { suprimido: true } as const
/** Conteo de personas publicable: con menos de `K` (también 0) se suprime. */
export const celda = (personas: number): number | typeof SUPRIMIDO => (personas >= K ? personas : SUPRIMIDO)

// ------------------------------------------------------------ territorio

export type Territorio = { departamento?: string; ciudad?: string }

const plano = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()
export const esCali = (ciudad?: string) => !!ciudad && ['cali', 'santiago de cali'].includes(plano(ciudad))
const esValle = (dep?: string) => !!dep && plano(dep) === 'valle del cauca'
/** Patrón LIKE literal: `%` y `_` del usuario no son comodines. */
const comoTexto = (s: string) => `%${s.replace(/[\\%_]/g, (m) => `\\${m}`)}%`

/** WHERE de contratos (alias `c`) por su municipio y departamento, sin distinguir mayúsculas. */
export function dondeContratos(t: Territorio): { sql: string; args: Args } {
  const w: string[] = []
  const args: Args = []
  if (t.ciudad) (w.push('upper(c.municipio) = upper(?)'), args.push(t.ciudad))
  if (t.departamento) (w.push('upper(c.departamento) = upper(?)'), args.push(t.departamento))
  return { sql: w.length ? w.join(' AND ') : '1 = 1', args }
}

/**
 * WHERE de programas (alias `s` = `programa_seguimiento`). `municipio` y `departamento` pueden listar varios
 * (`; `), así que se busca el texto. Cali y el Valle también toman `en_cali = 1` (el export aún no llena el
 * territorio de las líneas de Cali). Con departamento entran los programas `nacional`, como en `/v1/seguimiento`.
 */
export function dondeProgramas(t: Territorio): { sql: string; args: Args } {
  const w: string[] = []
  const args: Args = []
  if (t.ciudad) {
    w.push(`(s.municipio LIKE ? ESCAPE '\\'${esCali(t.ciudad) ? ' OR s.en_cali = 1' : ''})`)
    args.push(comoTexto(t.ciudad))
  }
  if (t.departamento) {
    w.push(`(s.departamento LIKE ? ESCAPE '\\' OR s.departamento = 'nacional'${esValle(t.departamento) ? ' OR s.en_cali = 1' : ''})`)
    args.push(comoTexto(t.departamento))
  }
  return { sql: w.length ? w.join(' AND ') : '1 = 1', args }
}

const conTerritorio = (t: Territorio) => !!(t.ciudad || t.departamento)
const territorioDe = (t: Territorio) => ({ departamento: t.departamento ?? null, ciudad: t.ciudad ?? null })

/** Departamentos y municipios con contratos, para el selector de la cabecera. */
/** Nombre de lugar comparable: sin tildes, en mayúsculas, sin signos ni espacios («Santafé De Antioquia» y
 * «SANTA FÉ DE ANTIOQUIA» quedan iguales). */
export const llaveLugar = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')

/** Nombres de SECOP que no coinciden con los del DANE ni sin tildes ni espacios. Cada uno, verificado en la DIVIPOLA. */
const ALIAS_DEPARTAMENTO: Record<string, string> = {
  DISTRITOCAPITALDEBOGOTA: 'BOGOTADC',
  SANANDRESPROVIDENCIAYSANTACATALINA: 'ARCHIPIELAGODESANANDRESPROVIDENCIAYSANTACATALINA'
}
const ALIAS_MUNICIPIO: Record<string, string> = {
  BOGOTA: 'BOGOTADC', // 11001
  CALI: 'SANTIAGODECALI', // 76001
  CUCUTA: 'SANJOSEDECUCUTA', // 54001
  PIENDAMO: 'PIENDAMOTUNIA', // 19548
  ELESPINAL: 'ESPINAL', // 73268
  MEDIOSANJUANANDAGOYA: 'MEDIOSANJUAN' // 27450
}

/** Código DIVIPOLA de un municipio dado por nombre, o null si no coincide con uno solo de la lista del DANE. */
export async function buscadorDivipola(db: D1Database) {
  const filas = await todas(db, 'SELECT codigo, cod_departamento, departamento, municipio FROM divipola')
  const deps = new Map<string, string>()
  const muns = new Map<string, string>()
  for (const f of filas) {
    const d = llaveLugar(String(f.departamento))
    deps.set(d, String(f.cod_departamento))
    muns.set(`${d}|${llaveLugar(String(f.municipio))}`, String(f.codigo))
  }
  const dep = (nombre: string) => {
    const k = llaveLugar(nombre)
    return ALIAS_DEPARTAMENTO[k] ?? k
  }
  return {
    departamento: (nombre: string) => deps.get(dep(nombre)) ?? null,
    municipio: (departamento: string, municipio: string) => {
      const k = llaveLugar(municipio)
      return muns.get(`${dep(departamento)}|${ALIAS_MUNICIPIO[k] ?? k}`) ?? null
    }
  }
}

export async function territorios(db: D1Database) {
  const [filas, codigos] = await Promise.all([
    todas(
      db,
      `SELECT departamento, municipio, COUNT(*) AS contratos FROM contratos
       WHERE departamento IS NOT NULL AND municipio IS NOT NULL AND municipio <> 'No Definido'
       GROUP BY departamento, municipio ORDER BY departamento, contratos DESC, municipio`
    ),
    buscadorDivipola(db)
  ])
  type Municipio = { municipio: string; divipola: string | null; contratos: number }
  const deps = new Map<string, { departamento: string; cod_departamento: string | null; contratos: number; municipios: Municipio[] }>()
  for (const f of filas) {
    const d = String(f.departamento)
    let dep = deps.get(d)
    if (!dep) deps.set(d, (dep = { departamento: d, cod_departamento: codigos.departamento(d), contratos: 0, municipios: [] }))
    dep.contratos += n(f.contratos)
    dep.municipios.push({ municipio: String(f.municipio), divipola: codigos.municipio(d, String(f.municipio)), contratos: n(f.contratos) })
  }
  return {
    fuente_divipola: 'DANE, DIVIPOLA (datos.gov.co gdxc-w37w)',
    departamentos: [...deps.values()].sort((a, b) => b.contratos - a.contratos)
  }
}

// ------------------------------------------------------------ cadena de 11 eslabones

export const ESLABONES = [
  { eslabon: 'anuncio', titulo: 'Anuncio', descripcion: 'Monto anunciado' },
  { eslabon: 'norma', titulo: 'Norma', descripcion: 'Acto que crea el programa' },
  { eslabon: 'asignación', titulo: 'Asignación', descripcion: 'Resolución o acta' },
  { eslabon: 'presupuesto', titulo: 'Presupuesto', descripcion: 'Proyecto BPIN' },
  { eslabon: 'compromiso', titulo: 'Compromiso', descripcion: 'Registro presupuestal' },
  { eslabon: 'giro', titulo: 'Giro', descripcion: 'Recursos transferidos' },
  { eslabon: 'contrato', titulo: 'Contrato', descripcion: 'Instrumento de ejecución' },
  { eslabon: 'ejecución', titulo: 'Ejecución', descripcion: 'Informes y obligaciones' },
  { eslabon: 'pagos', titulo: 'Pagos', descripcion: 'Facturas y pagos' },
  { eslabon: 'entrega', titulo: 'Entrega', descripcion: 'Apoyos a usuarios' },
  { eslabon: 'confirmación', titulo: 'Confirmación', descripcion: 'Respuesta del usuario' }
] as const

export const ESTADOS_ESLABON = ['si', 'parcial', 'no', 'pendiente', 'no_aplica', 'sin_dato'] as const
export type EstadoEslabon = (typeof ESTADOS_ESLABON)[number]

const estadoDe = (s: string): EstadoEslabon => {
  const e = plano(s)
  if (e === 'si') return 'si'
  if (e === 'no aplica') return 'no_aplica'
  if (e === 'parcial' || e === 'no' || e === 'pendiente') return e
  return 'sin_dato'
}

/** `que_se_puede_seguir` («anuncio: sí · norma: no · …») → estado de cada uno de los 11 eslabones. */
export function partirCadena(texto: string | null | undefined): Record<string, EstadoEslabon> {
  const leidos = new Map<string, EstadoEslabon>()
  for (const parte of (texto ?? '').split('·')) {
    const i = parte.indexOf(':')
    if (i < 0) continue
    leidos.set(plano(parte.slice(0, i)), estadoDe(parte.slice(i + 1)))
  }
  return Object.fromEntries(ESLABONES.map((e) => [e.eslabon, leidos.get(plano(e.eslabon)) ?? 'sin_dato']))
}

/** `falta` («asignación: … | pagos: …») → por qué falta cada eslabón. */
export function partirFalta(texto: string | null | undefined): Record<string, string> {
  const r: Record<string, string> = {}
  for (const parte of (texto ?? '').split(' | ')) {
    const i = parte.indexOf(':')
    if (i < 0) continue
    const e = ESLABONES.find((x) => plano(x.eslabon) === plano(parte.slice(0, i)))
    if (e) r[e.eslabon] = parte.slice(i + 1).trim()
  }
  return r
}

/** Cuántos programas hay en cada estado, eslabón por eslabón. */
export function contarCadena(textos: (string | null)[]) {
  return ESLABONES.map((e, i) => {
    const conteo = Object.fromEntries(ESTADOS_ESLABON.map((s) => [s, 0])) as Record<EstadoEslabon, number>
    for (const t of textos) conteo[partirCadena(t)[e.eslabon]!]++
    return { orden: i + 1, ...e, ...conteo }
  })
}

// ------------------------------------------------------------ 01 · panorama

const AGRUPAR_ETAPA: Record<string, 'precontractual' | 'contractual'> = {
  precontractual: 'precontractual',
  contractual: 'contractual'
}

/** Medidas que se calculan sobre la simulación (lado de los beneficiarios): sólo con `demo`. */
export const MEDIDAS_SIMULACION = ['M16', 'M17', 'M18']

/** WHERE de `verificaciones_objeto` (alias `vo`): simulación sólo con demo; con territorio, sus programas y ayudas. */
function dondeObjetos(t: Territorio, demo: boolean): { sql: string; args: Args } {
  const w: string[] = []
  const args: Args = []
  if (!demo) {
    w.push(`vo.regla NOT IN (${MEDIDAS_SIMULACION.map(() => '?').join(',')})`)
    args.push(...MEDIDAS_SIMULACION)
    w.push("NOT EXISTS (SELECT 1 FROM ayudas x WHERE vo.objeto_tipo = 'ayuda' AND x.id = vo.objeto_id AND x.sintetico = 1)")
  }
  if (conTerritorio(t)) {
    const p = dondeProgramas(t)
    const partes = [`(vo.objeto_tipo = 'programa' AND vo.objeto_id IN (SELECT s.programa_id FROM programa_seguimiento s WHERE ${p.sql}))`]
    args.push(...p.args)
    if (t.ciudad) {
      partes.push("(vo.objeto_tipo = 'ayuda' AND vo.objeto_id IN (SELECT x.id FROM ayudas x WHERE upper(x.municipio) = upper(?)))")
      args.push(t.ciudad)
    }
    w.push(`(${partes.join(' OR ')})`)
  }
  return { sql: w.length ? w.join(' AND ') : '1 = 1', args }
}

/** Fecha de corte: la actualización más reciente (histórico, workers, seguimiento o medidas), en hora de Colombia. */
export async function fechaCorte(db: D1Database): Promise<string | null> {
  const filas = await todas(
    db,
    `SELECT MAX(actualizado_en) AS f FROM sync_estado
     UNION ALL SELECT MAX(calculado_en) FROM programa_seguimiento
     UNION ALL SELECT MAX(actualizado_por_worker_en) FROM programa_seguimiento
     UNION ALL SELECT MAX(calculado_en) FROM verificaciones`
  )
  let max: number | null = null
  for (const f of filas) {
    if (typeof f.f !== 'string') continue
    // `YYYY-MM-DD HH:MM:SS` (CURRENT_TIMESTAMP de SQLite) y `…T…Z` son UTC.
    const ms = Date.parse(/[zZ]$|[+-]\d\d:\d\d$/.test(f.f) ? f.f : `${f.f.replace(' ', 'T')}Z`)
    if (!Number.isNaN(ms) && (max === null || ms > max)) max = ms
  }
  return max === null ? null : fechaCo(max)
}

/** Alertas que cuentan para un contrato: las de sus reglas y las de Verídia (las de ayudas individuales, no). */
const ALERTA_DE_CONTRATO = `(al.ayuda_id IS NULL OR al.alertado_por = 'veridia')`

async function alertasAbiertas(db: D1Database, t: Territorio) {
  const c = dondeContratos(t)
  const filas = await todas(
    db,
    `SELECT al.severidad, COUNT(*) AS total FROM alertas al JOIN contratos c ON c.id_contrato = al.contrato_id
     WHERE ${ALERTA_DE_CONTRATO} AND al.estado = 'abierta' AND ${c.sql} GROUP BY al.severidad`,
    c.args
  )
  const por = { alta: 0, media: 0, baja: 0 } as Record<string, number>
  for (const f of filas) por[String(f.severidad)] = n(f.total)
  return { total: filas.reduce((s, f) => s + n(f.total), 0), por_severidad: por }
}

export async function resumen(db: D1Database, t: Territorio, demo: boolean) {
  const c = dondeContratos(t)
  const p = dondeProgramas(t)
  const o = dondeObjetos(t, demo)
  const [docs, prog, ctr, vc, vo, alertas, corte] = await Promise.all([
    todas(
      db,
      conTerritorio(t)
        ? `SELECT d.etapa, COUNT(*) AS n FROM documentos d JOIN contratos c ON c.id_contrato = d.contrato_id WHERE ${c.sql} GROUP BY d.etapa`
        : 'SELECT d.etapa, COUNT(*) AS n FROM documentos d GROUP BY d.etapa',
      conTerritorio(t) ? c.args : []
    ),
    una(
      db,
      `SELECT (SELECT COUNT(*) FROM programa_seguimiento) AS inventario,
              (SELECT COUNT(*) FROM programa_seguimiento s WHERE ${p.sql}) AS territorio`,
      p.args
    ),
    una(db, `SELECT COUNT(*) AS n FROM contratos c WHERE ${c.sql}`, c.args),
    una(db, `SELECT COUNT(*) AS n FROM verificaciones v JOIN contratos c ON c.id_contrato = v.contrato_id WHERE ${c.sql}`, c.args),
    una(db, `SELECT COUNT(*) AS n FROM verificaciones_objeto vo WHERE ${o.sql}`, o.args),
    alertasAbiertas(db, t),
    fechaCorte(db)
  ])
  const porEtapa: Record<string, number> = {}
  const agrupado = { precontractual: 0, contractual: 0, otras: 0 }
  for (const d of docs) {
    const etapa = d.etapa === null ? 'sin_etapa' : String(d.etapa)
    porEtapa[etapa] = n(d.n)
    agrupado[AGRUPAR_ETAPA[etapa] ?? 'otras'] += n(d.n)
  }
  return {
    origen_datos: demo ? 'reales_y_sinteticos' : 'reales',
    territorio: territorioDe(t),
    fecha_corte: corte,
    documentos: { total: docs.reduce((s, d) => s + n(d.n), 0), agrupado, por_etapa: porEtapa },
    programas: { inventario: n(prog?.inventario), en_territorio: n(prog?.territorio) },
    contratos: { total: n(ctr?.n) },
    verificaciones: { total: n(vc?.n) + n(vo?.n), contratos: n(vc?.n), otros_objetos: n(vo?.n) },
    alertas_abiertas: alertas
  }
}

// ------------------------------------------------------------ 02 · programas

export const FOCOS = ['reactivacion_negocios', 'apoyo_hogares', 'otro'] as const
export type Foco = (typeof FOCOS)[number]

const COLS_PROGRAMA = `s.programa_id, p.nombre, e.nombre AS entidad, s.foco, s.unidad_beneficiaria, s.departamento, s.municipio,
  p.monto_anunciado, s.dispersado_reportado, s.valor_contratos, s.n_contratos, s.pagado_secop, s.pasos_si, s.pasos_aplican,
  s.que_se_puede_seguir`
const FROM_PROGRAMA = `FROM programa_seguimiento s JOIN programas p ON p.id = s.programa_id LEFT JOIN entidades e ON e.id = p.entidad_id`

async function programasDe(db: D1Database, t: Territorio): Promise<Fila[]> {
  const p = dondeProgramas(t)
  return todas(
    db,
    `SELECT ${COLS_PROGRAMA} ${FROM_PROGRAMA} WHERE ${p.sql}
     ORDER BY s.dispersado_reportado IS NULL, s.dispersado_reportado DESC, s.valor_contratos IS NULL, s.valor_contratos DESC, p.nombre`,
    p.args
  )
}

const filaPrograma = (f: Fila) => ({
  programa_id: String(f.programa_id),
  nombre: f.nombre as string | null,
  entidad: f.entidad as string | null,
  foco: f.foco as string | null,
  a_usuarios_publicado: num(f.dispersado_reportado),
  contratado: num(f.valor_contratos),
  contratos: n(f.n_contratos),
  pagado_secop: num(f.pagado_secop)
})

export async function programas(db: D1Database, t: Territorio, foco?: Foco) {
  const [inventario, todos] = await Promise.all([
    una(db, 'SELECT COUNT(*) AS n FROM programa_seguimiento'),
    programasDe(db, t)
  ])
  const filas = foco ? todos.filter((f) => f.foco === foco) : todos
  const porFoco = [...FOCOS, null].map((fo) => {
    const k = todos.filter((f) => (f.foco ?? null) === fo).length
    return { foco: fo, programas: k, pct: todos.length ? redondeo(k / todos.length) : null }
  }).filter((x) => x.programas > 0)
  return {
    territorio: territorioDe(t),
    foco: foco ?? null,
    inventario: n(inventario?.n),
    total: filas.length,
    por_foco: porFoco,
    cadena: contarCadena(filas.map((f) => f.que_se_puede_seguir as string | null)),
    programas: filas.map((f) => ({
      ...filaPrograma(f),
      monto_anunciado: num(f.monto_anunciado),
      eslabones_con_evidencia: n(f.pasos_si),
      eslabones_aplican: n(f.pasos_aplican)
    }))
  }
}

// ------------------------------------------------------------ ficha de un programa

export const RESULTADOS_CUMPLIMIENTO = [
  'realizada_con_evidencia',
  'realizada_sin_evidencia',
  'generica',
  'no_requerida',
  'no_reporta',
  'dudoso'
] as const

/** % de cumplimiento = (con evidencia + sin evidencia) / (todas menos `no_requerida`); `null` sin base. */
export function porcentajeCumplimiento(c: Partial<Record<string, number>>): number | null {
  const total = Object.values(c).reduce<number>((s, x) => s + (x ?? 0), 0) - (c.no_requerida ?? 0)
  if (total <= 0) return null
  return redondeo(((c.realizada_con_evidencia ?? 0) + (c.realizada_sin_evidencia ?? 0)) / total)
}

/** El nombre del contratista sólo si su documento es de una empresa (NIT). El documento nunca sale. */
export const contratistaPublico = (nombre: Valor, documento: Valor): string | null =>
  typeof nombre === 'string' && esNitPersonaJuridica(normalizarDocumento(documento)) ? nombre : null

export async function programa(db: D1Database, id: string) {
  const r = await una(
    db,
    `SELECT ${COLS_PROGRAMA}, s.en_cali, s.girado_nacion, s.hacienda_asignado, s.hacienda_comprometido, s.hacienda_pagado,
       s.pagos_reportados, s.brecha_sin_soporte, s.bpin, s.falta, s.entrega_detalle, s.fuente_url, s.calculado_en
     ${FROM_PROGRAMA} WHERE s.programa_id = ?`,
    [id]
  )
  if (!r) return null
  const contratos = await todas(
    db,
    `SELECT c.id_contrato, cp.relacion, e.nombre AS entidad, c.contratista, c.documento_contratista, c.objeto, c.tipo_contrato,
       c.valor, c.valor_pagado, c.fecha_firma, c.fecha_inicio, c.fecha_fin, c.estado, c.url_proceso, a.alcance,
       (SELECT COUNT(*) FROM documentos d WHERE d.contrato_id = c.id_contrato) AS documentos,
       (SELECT COUNT(*) FROM alertas al WHERE al.contrato_id = c.id_contrato AND ${ALERTA_DE_CONTRATO} AND al.estado = 'abierta') AS alertas_abiertas
     FROM contrato_programa cp JOIN contratos c ON c.id_contrato = cp.contrato_id
     LEFT JOIN entidades e ON e.id = c.entidad_id LEFT JOIN contrato_alcance a ON a.contrato_id = c.id_contrato
     WHERE cp.programa_id = ? ORDER BY cp.relacion IN ('ejecuta','constituye') DESC, c.valor DESC`,
    [id]
  )
  const ids = contratos.map((c) => String(c.id_contrato))
  const marcas = ids.map(() => '?').join(',')
  const [cumplimiento, medidas, proyectos, actos] = await Promise.all([
    ids.length
      ? todas(
          db,
          `SELECT contrato_id, resultado, COUNT(*) AS n, COUNT(DISTINCT id_documento) AS informes FROM actividades_informe
           WHERE contrato_id IN (${marcas}) AND n > 0 GROUP BY contrato_id, resultado`,
          ids
        )
      : Promise.resolve([]),
    ids.length
      ? todas(
          db,
          `SELECT contrato_id, regla, resultado FROM verificaciones WHERE contrato_id IN (${marcas})
           ORDER BY CAST(substr(regla, 2) AS INTEGER), regla`,
          ids
        )
      : Promise.resolve([]),
    (async () => {
      const bpins = String(r.bpin ?? '').split(';').map((b) => b.trim()).filter(Boolean)
      if (!bpins.length) return []
      return todas(
        db,
        `SELECT bpin, nombre, mi_valor_total, mi_valor_ejecutado, mi_estado, mi_url FROM proyectos
         WHERE bpin IN (${bpins.map(() => '?').join(',')}) GROUP BY bpin`,
        bpins
      )
    })(),
    todas(
      db,
      `SELECT a.acto, a.tipo, a.fecha_acto, d.nombre_archivo, d.url FROM actos_asignacion a
       LEFT JOIN documentos d ON d.id_documento = a.documento_id
       WHERE a.programa_id = ? AND a.tipo IN ('asigna_a_beneficiarios', 'aprueba_linea')
       ORDER BY a.tipo = 'asigna_a_beneficiarios' DESC, a.probabilidad DESC`,
      [id]
    )
  ])
  const estados = partirCadena(r.que_se_puede_seguir as string | null)
  const faltas = partirFalta(r.falta as string | null)
  return {
    programa_id: String(r.programa_id),
    nombre: r.nombre,
    entidad: r.entidad,
    foco: r.foco,
    unidad_beneficiaria: r.unidad_beneficiaria,
    departamento: r.departamento,
    municipio: r.municipio,
    en_cali: n(r.en_cali) === 1,
    eslabones_con_evidencia: n(r.pasos_si),
    eslabones_aplican: n(r.pasos_aplican),
    cadena: ESLABONES.map((e, i) => ({ orden: i + 1, ...e, estado: estados[e.eslabon]!, falta: faltas[e.eslabon] ?? null })),
    dinero: {
      anunciado: num(r.monto_anunciado),
      hacienda_asignado: num(r.hacienda_asignado),
      hacienda_comprometido: num(r.hacienda_comprometido),
      hacienda_pagado: num(r.hacienda_pagado),
      girado_nacion: num(r.girado_nacion),
      contratado: num(r.valor_contratos),
      pagado_secop: num(r.pagado_secop),
      a_usuarios_publicado: num(r.dispersado_reportado),
      pagos_reportados: num(r.pagos_reportados),
      brecha_sin_soporte: num(r.brecha_sin_soporte)
    },
    entrega_detalle: r.entrega_detalle,
    contratos: contratos.map((c) => {
      const propio = cumplimiento.filter((x) => x.contrato_id === c.id_contrato)
      const conteo = Object.fromEntries(RESULTADOS_CUMPLIMIENTO.map((k) => [k, 0])) as Record<string, number>
      for (const x of propio) conteo[String(x.resultado)] = n(x.n)
      return {
        id_contrato: String(c.id_contrato),
        relacion: c.relacion,
        entidad: c.entidad,
        contratista: contratistaPublico(c.contratista, c.documento_contratista),
        objeto: c.objeto,
        tipo_contrato: c.tipo_contrato,
        valor: num(c.valor),
        valor_pagado: num(c.valor_pagado),
        fecha_firma: c.fecha_firma,
        fecha_inicio: c.fecha_inicio,
        fecha_fin: c.fecha_fin,
        estado: c.estado,
        url_proceso: c.url_proceso,
        alcance: c.alcance,
        documentos: n(c.documentos),
        alertas_abiertas: n(c.alertas_abiertas),
        medidas: medidas.filter((m) => m.contrato_id === c.id_contrato).map((m) => ({ regla: m.regla, resultado: m.resultado })),
        cumplimiento: propio.length
          ? { informes: Math.max(...propio.map((x) => n(x.informes))), por_resultado: conteo, pct: porcentajeCumplimiento(conteo) }
          : null
      }
    }),
    proyectos,
    actos_asignacion: actos,
    fuente_url: r.fuente_url,
    calculado_en: r.calculado_en
  }
}

// ------------------------------------------------------------ 03 · subsidios frente a contratación

export async function subsidiosContratacion(db: D1Database, t: Territorio, demo: boolean) {
  const filas = await programasDe(db, t)
  const sint = new Map<string, { monto: number; personas: number }>()
  if (demo) {
    const args: Args = []
    let donde = ''
    if (t.ciudad) {
      donde = ' AND upper(a.municipio) = upper(?)'
      args.push(t.ciudad)
    }
    for (const f of await todas(
      db,
      `SELECT a.programa_id, COALESCE(SUM(a.monto), 0) AS monto, COUNT(DISTINCT a.id_protegido) AS personas
       FROM ayudas a WHERE a.sintetico = 1 AND a.programa_id IS NOT NULL${donde} GROUP BY a.programa_id`,
      args
    )) {
      sint.set(String(f.programa_id), { monto: n(f.monto), personas: n(f.personas) })
    }
  }
  const datos = filas.map((f) => {
    const base = filaPrograma(f)
    if (!demo) return base
    const s = sint.get(base.programa_id)
    // dinero sintético de un programa sólo si lo recibieron 5 o más personas
    const a_usuarios_sintetico = s && s.personas >= K ? s.monto : null
    return {
      ...base,
      a_usuarios_sintetico,
      coincide_con_simulacion:
        base.a_usuarios_publicado !== null && a_usuarios_sintetico !== null && Math.abs(base.a_usuarios_publicado - a_usuarios_sintetico) < 1
    }
  })
  const suma = (xs: (number | null)[]) => (xs.some((x) => x !== null) ? xs.reduce<number>((s, x) => s + (x ?? 0), 0) : null)
  const publicado = suma(datos.map((d) => d.a_usuarios_publicado))
  // Demostración en un territorio sin ningún dato publicado (p. ej. Pereira): el total a usuarios sale de la simulación,
  // marcado en `a_usuarios_origen`, para que no se vea vacío. Si hay algún dato real, va sólo el real: nunca se suman.
  const sintetico = demo && publicado === null ? suma(datos.map((d) => ('a_usuarios_sintetico' in d ? d.a_usuarios_sintetico : null))) : null
  return {
    origen_datos: demo ? 'reales_y_sinteticos' : 'reales',
    territorio: territorioDe(t),
    totales: {
      programas: datos.length,
      a_usuarios_publicado: publicado ?? sintetico,
      a_usuarios_origen: publicado !== null ? 'reales' : sintetico !== null ? 'sinteticos' : null,
      contratado: suma(datos.map((d) => d.contratado)),
      contratos: datos.reduce((s, d) => s + d.contratos, 0),
      programas_con_contratos: datos.filter((d) => d.contratos > 0).length,
      pagado_secop: suma(datos.map((d) => d.pagado_secop))
    },
    programas: datos
  }
}

// ------------------------------------------------------------ 04 · distribución territorial (personas)

const FUERA = 'fuera_de_comunas'
const esFuera = (c: Valor) => c === null || c === '' || c === FUERA
const ordenComuna = (c: Valor) => (esFuera(c) ? -1 : /^\d+$/.test(String(c)) ? Number(c) : 10_000)

/**
 * Por comuna: personas distintas, negocios, ayudas, monto y promedio. Sólo cuentan las ayudas individuales: las
 * agregadas (totales del tablero de la Alcaldía) no dicen cuántas personas son (`n_beneficiarios` cuenta registros
 * de pago), así que van aparte en `agregados_publicados`, sin personas.
 */
export async function territorioComunas(db: D1Database, ciudad: string | undefined, demo: boolean) {
  const args: Args = [demo ? 1 : 0]
  if (ciudad) args.push(ciudad)
  const donde = `a.sintetico = ? AND a.municipio IS NOT NULL ${ciudad ? 'AND upper(a.municipio) = upper(?)' : ''}`
  const metricasSql = `COUNT(DISTINCT a.id_protegido) AS personas,
         COUNT(DISTINCT CASE WHEN pa.unidad_beneficiaria = 'negocio' THEN a.id_protegido END) AS negocios,
         COUNT(*) AS ayudas, COALESCE(SUM(a.monto), 0) AS monto, MAX(a.fecha) AS fecha_corte`
  const desde = `FROM ayudas a LEFT JOIN programa_atributos pa ON pa.programa_id = a.programa_id`
  const [filas, porMunicipio, agregados] = await Promise.all([
    todas(
      db,
      `SELECT a.municipio, MAX(a.divipola) AS divipola, a.comuna, ${metricasSql}
       ${desde} WHERE ${donde} AND a.es_agregada = 0 GROUP BY a.municipio, a.comuna`,
      args
    ),
    todas(
      db,
      `SELECT a.municipio, MAX(a.departamento) AS departamento, MAX(a.divipola) AS divipola, ${metricasSql}
       ${desde} WHERE ${donde} AND a.es_agregada = 0 GROUP BY a.municipio ORDER BY a.municipio`,
      args
    ),
    todas(
      db,
      `SELECT a.municipio, MAX(a.departamento) AS departamento, MAX(a.divipola) AS divipola,
         COALESCE(SUM(a.n_beneficiarios), 0) AS registros_de_pago, COALESCE(SUM(a.monto), 0) AS monto, MAX(a.fecha) AS fecha_corte
       FROM ayudas a WHERE ${donde} AND a.es_agregada = 1 GROUP BY a.municipio ORDER BY a.municipio`,
      args
    )
  ])
  /** Personas distintas por debajo de k: la celda sale suprimida entera, sin ceros ni restas posibles. */
  const metricas = (f: Fila) => {
    const personas = n(f.personas)
    if (personas < K) return { suprimido: true as const }
    return {
      suprimido: false as const,
      personas,
      negocios: celda(n(f.negocios)),
      ayudas: n(f.ayudas),
      monto: n(f.monto),
      promedio_por_persona: Math.round(n(f.monto) / personas)
    }
  }
  filas.sort((x, y) => String(x.municipio).localeCompare(String(y.municipio), 'es') || ordenComuna(x.comuna) - ordenComuna(y.comuna))
  const comunas = filas.map((f) => {
    const fuera = esFuera(f.comuna)
    return {
      municipio: String(f.municipio),
      divipola: (f.divipola as string | null) ?? null,
      comuna: fuera ? null : (f.comuna as string),
      fuera_de_comunas: fuera,
      ...metricas(f)
    }
  })
  const municipios = porMunicipio.map((f) => ({
    municipio: String(f.municipio),
    departamento: (f.departamento as string | null) ?? null,
    divipola: (f.divipola as string | null) ?? null,
    fecha_corte: (f.fecha_corte as string | null) ?? null,
    ...metricas(f)
  }))
  const visibles = comunas.filter((c): c is Extract<typeof c, { suprimido: false }> => !c.suprimido)
  const mayor = visibles.reduce<(typeof visibles)[number] | null>((m, c) => (m === null || c.personas > m.personas ? c : m), null)
  const fechas = [...porMunicipio, ...agregados].map((f) => f.fecha_corte).filter((f): f is string => typeof f === 'string')
  return {
    origen_datos: demo ? 'sinteticos' : 'reales',
    ciudad: ciudad ?? null,
    fecha_corte: fechas.length ? fechas.sort().at(-1)! : null,
    agrupaciones: comunas.length,
    celdas_suprimidas: comunas.length - visibles.length,
    mayor_grupo: mayor ? { municipio: mayor.municipio, comuna: mayor.comuna, personas: mayor.personas, monto: mayor.monto } : null,
    metricas: METRICAS_TERRITORIO,
    municipios,
    comunas,
    agregados_publicados: agregados.map((a) => ({
      municipio: a.municipio,
      departamento: (a.departamento as string | null) ?? null,
      divipola: (a.divipola as string | null) ?? null,
      fecha_corte: (a.fecha_corte as string | null) ?? null,
      registros_de_pago: n(a.registros_de_pago),
      monto: n(a.monto)
    }))
  }
}

/** Contrato de las métricas del mapa: qué mide cada una y cómo se agrega entre comunas. */
export const METRICAS_TERRITORIO = [
  { id: 'personas', etiqueta: 'Personas', tipo: 'conteo', unidad: 'personas distintas', agregacion: 'distintas',
    nota: 'No se suman comunas: una persona puede tener ayudas en más de una. El total es la fila del municipio.' },
  { id: 'negocios', etiqueta: 'Negocios', tipo: 'conteo', unidad: 'negocios distintos', agregacion: 'distintas',
    nota: 'Igual que personas: el total es la fila del municipio.' },
  { id: 'ayudas', etiqueta: 'Ayudas', tipo: 'conteo', unidad: 'registros de apoyo', agregacion: 'suma',
    nota: 'Suma de comunas publicadas ≤ total del municipio: las celdas suprimidas no se publican.' },
  { id: 'monto', etiqueta: 'Monto', tipo: 'dinero', unidad: 'COP', agregacion: 'suma',
    nota: 'Suma de comunas publicadas ≤ total del municipio: las celdas suprimidas no se publican.' },
  { id: 'promedio_por_persona', etiqueta: 'Promedio por persona', tipo: 'dinero', unidad: 'COP por persona',
    agregacion: 'ninguna', nota: 'Monto / personas de la misma fila; no se promedia entre filas.' }
] as const

// ------------------------------------------------------------ 05 · beneficiarios y combinaciones

export const RANGOS = [
  { rango: 'menos_de_1m', etiqueta: 'Menos de $1 M', hasta: 1_000_000 },
  { rango: '1m_a_3m', etiqueta: '$1 M a $3 M', hasta: 3_000_000 },
  { rango: '3m_a_5m', etiqueta: '$3 M a $5 M', hasta: 5_000_000 },
  { rango: '5m_o_mas', etiqueta: '$5 M o más', hasta: null }
] as const
const CASE_RANGO = `CASE WHEN monto < 1000000 THEN 'menos_de_1m' WHEN monto < 3000000 THEN '1m_a_3m'
  WHEN monto < 5000000 THEN '3m_a_5m' ELSE '5m_o_mas' END`
const CASE_PROGRAMAS = `CASE WHEN programas >= 3 THEN '3_o_mas' ELSE CAST(programas AS TEXT) END`
export const GRUPOS_PROGRAMAS = [
  { programas: '1', etiqueta: 'Un programa' },
  { programas: '2', etiqueta: 'Dos programas' },
  { programas: '3_o_mas', etiqueta: 'Tres o más' }
] as const

export async function beneficiarios(db: D1Database, ciudad: string | undefined, demo: boolean) {
  const args: Args = [demo ? 1 : 0]
  if (ciudad) args.push(ciudad)
  const base = `FROM ayudas a WHERE a.sintetico = ? AND a.es_agregada = 0 AND a.id_protegido IS NOT NULL
    ${ciudad ? 'AND upper(a.municipio) = upper(?)' : ''}`
  const pp = `WITH pp AS (SELECT a.id_protegido, COUNT(DISTINCT a.programa_id) AS programas, SUM(a.monto) AS monto ${base}
    GROUP BY a.id_protegido)`
  const [grupos, porPersona, combinaciones, total] = await Promise.all([
    todas(db, `${pp} SELECT ${CASE_PROGRAMAS} AS g, COUNT(*) AS personas FROM pp GROUP BY 1`, args),
    todas(
      db,
      `${pp} SELECT ${CASE_PROGRAMAS} AS g, ${CASE_RANGO} AS rango, COUNT(*) AS personas, COALESCE(SUM(monto), 0) AS monto
       FROM pp GROUP BY 1, 2 HAVING COUNT(*) >= ${K} ORDER BY 1, 2`,
      args
    ),
    todas(
      db,
      `WITH x AS (SELECT DISTINCT a.id_protegido, a.programa_id ${base} AND a.programa_id IS NOT NULL)
       SELECT x.programa_id AS programa_a, pa.nombre AS nombre_a, y.programa_id AS programa_b, pb.nombre AS nombre_b,
         COUNT(*) AS personas
       FROM x JOIN x y ON y.id_protegido = x.id_protegido AND y.programa_id > x.programa_id
       LEFT JOIN programas pa ON pa.id = x.programa_id LEFT JOIN programas pb ON pb.id = y.programa_id
       GROUP BY x.programa_id, y.programa_id HAVING COUNT(*) >= ${K} ORDER BY personas DESC, programa_a, programa_b LIMIT 20`,
      [...args]
    ),
    una(db, `${pp} SELECT COUNT(*) AS n FROM pp`, args)
  ])
  const tot = n(total?.n)
  const totalVisible = tot >= K ? tot : null
  return {
    origen_datos: demo ? 'sinteticos' : 'reales',
    ciudad: ciudad ?? null,
    total_personas: totalVisible === null ? SUPRIMIDO : totalVisible,
    por_numero_de_programas: GRUPOS_PROGRAMAS.map((g) => {
      const personas = n(grupos.find((x) => x.g === g.programas)?.personas)
      return personas >= K
        ? { ...g, suprimido: false as const, personas, pct: totalVisible ? redondeo(personas / totalVisible) : null }
        : { ...g, suprimido: true as const }
    }),
    combinaciones: combinaciones.map((c) => ({ ...c, personas: n(c.personas) })),
    subsidios_por_persona: porPersona.map((f) => {
      const personas = n(f.personas)
      const rango = RANGOS.find((r) => r.rango === f.rango)!
      return {
        programas: String(f.g),
        rango: rango.rango,
        etiqueta: rango.etiqueta,
        personas,
        monto: n(f.monto),
        promedio: Math.round(n(f.monto) / personas)
      }
    })
  }
}

// ------------------------------------------------------------ 06 · contratos

export async function contratos(db: D1Database, t: Territorio) {
  const c = dondeContratos(t)
  const [inv, alcance, filas] = await Promise.all([
    una(
      db,
      `SELECT COUNT(*) AS contratos, SUM(c.valor) AS valor, SUM(c.valor_pagado) AS pagado,
         SUM(CASE WHEN EXISTS (SELECT 1 FROM alertas al WHERE al.contrato_id = c.id_contrato
           AND ${ALERTA_DE_CONTRATO} AND al.estado NOT IN ('resuelta', 'descartada')) THEN 1 ELSE 0 END) AS con_alertas
       FROM contratos c WHERE ${c.sql}`,
      c.args
    ),
    todas(
      db,
      `SELECT COALESCE(a.alcance, 'sin_clasificar') AS alcance, COUNT(*) AS contratos, SUM(c.valor) AS valor
       FROM contratos c LEFT JOIN contrato_alcance a ON a.contrato_id = c.id_contrato WHERE ${c.sql}
       GROUP BY 1 ORDER BY contratos DESC, alcance`,
      c.args
    ),
    programasDe(db, t)
  ])
  const conContratos = filas
    .map(filaPrograma)
    .filter((f) => f.contratos > 0)
    .sort((a, b) => (b.contratado ?? 0) - (a.contratado ?? 0))
  return {
    territorio: territorioDe(t),
    inventario: {
      contratos: n(inv?.contratos),
      valor: num(inv?.valor),
      pagado: num(inv?.pagado),
      con_alertas_abiertas: n(inv?.con_alertas)
    },
    por_alcance: alcance.map((a) => ({ alcance: a.alcance, contratos: n(a.contratos), valor: num(a.valor) })),
    relaciones_con_programas: conContratos.reduce((s, f) => s + f.contratos, 0),
    programas_con_contratos: conContratos.length,
    por_programa: conContratos.map((f) => ({
      programa_id: f.programa_id,
      nombre: f.nombre,
      foco: f.foco,
      contratos: f.contratos,
      valor_contratado: f.contratado,
      pagado_secop: f.pagado_secop
    }))
  }
}

/** Filtros de la lista de contratos individuales. */
export type FiltrosContratos = Territorio & {
  alcance?: string
  programa?: string
  conAlertas?: boolean
  pagina: number
  porPagina: number
}

const COLS_CONTRATO = `c.id_contrato, e.nombre AS entidad, c.contratista, c.documento_contratista, c.objeto, c.tipo_contrato,
  c.modalidad, c.valor, c.valor_pagado, c.fecha_firma, c.fecha_inicio, c.fecha_fin, c.estado, c.municipio, c.departamento,
  c.url_proceso, COALESCE(ca.alcance, 'sin_clasificar') AS alcance,
  (SELECT group_concat(cp.programa_id, ';') FROM contrato_programa cp WHERE cp.contrato_id = c.id_contrato) AS programas,
  (SELECT COUNT(*) FROM alertas al WHERE al.contrato_id = c.id_contrato AND ${ALERTA_DE_CONTRATO}
     AND al.estado NOT IN ('resuelta', 'descartada')) AS alertas_abiertas`
const FROM_CONTRATO = `FROM contratos c LEFT JOIN entidades e ON e.id = c.entidad_id
  LEFT JOIN contrato_alcance ca ON ca.contrato_id = c.id_contrato`

const filaContrato = (c: Fila) => ({
  id_contrato: String(c.id_contrato),
  entidad: c.entidad,
  // persona natural: ni nombre ni documento (Ley 1581); empresa: el nombre
  contratista:
    contratistaPublico(c.contratista, c.documento_contratista) ??
    (esPersonaNatural(c.documento_contratista) ? 'Persona natural' : null),
  objeto: c.objeto,
  tipo_contrato: c.tipo_contrato,
  modalidad: c.modalidad,
  valor: num(c.valor),
  valor_pagado: num(c.valor_pagado),
  fecha_firma: c.fecha_firma,
  fecha_inicio: c.fecha_inicio,
  fecha_fin: c.fecha_fin,
  estado: c.estado,
  municipio: c.municipio,
  departamento: c.departamento,
  alcance: c.alcance,
  programas: c.programas ? String(c.programas).split(';') : [],
  alertas_abiertas: n(c.alertas_abiertas),
  url_secop: c.url_proceso
})

/** Contratos uno por uno, paginados: los de apoyos primero y, dentro, los de mayor valor. */
export async function listaContratos(db: D1Database, f: FiltrosContratos) {
  const c = dondeContratos(f)
  const w = [c.sql]
  const args: Args = [...c.args]
  if (f.alcance) (w.push(`COALESCE(ca.alcance, 'sin_clasificar') = ?`), args.push(f.alcance))
  if (f.programa) (w.push('EXISTS (SELECT 1 FROM contrato_programa cp WHERE cp.contrato_id = c.id_contrato AND cp.programa_id = ?)'), args.push(f.programa))
  if (f.conAlertas) {
    w.push(`EXISTS (SELECT 1 FROM alertas al WHERE al.contrato_id = c.id_contrato AND ${ALERTA_DE_CONTRATO}
      AND al.estado NOT IN ('resuelta', 'descartada'))`)
  }
  const donde = `${FROM_CONTRATO} WHERE ${w.join(' AND ')}`
  const [total, filas] = await Promise.all([
    una(db, `SELECT COUNT(*) AS n ${donde}`, args),
    todas(
      db,
      `SELECT ${COLS_CONTRATO} ${donde}
       ORDER BY COALESCE(ca.alcance, 'sin_clasificar') = 'no_entrega_apoyos', c.valor DESC, c.id_contrato
       LIMIT ? OFFSET ?`,
      [...args, f.porPagina, (f.pagina - 1) * f.porPagina]
    )
  ])
  return {
    territorio: territorioDe(f),
    pagina: f.pagina,
    por_pagina: f.porPagina,
    total: n(total?.n),
    datos: filas.map(filaContrato)
  }
}

/**
 * Un contrato con sus alertas (las de sus reglas y las de Verídia, con su fuente). El `detalle` interno nunca sale;
 * título y descripción sólo si la alerta está publicada. null si no existe.
 */
export async function detalleContrato(db: D1Database, id: string) {
  const c = await una(db, `SELECT ${COLS_CONTRATO} ${FROM_CONTRATO} WHERE c.id_contrato = ?`, [id])
  if (!c) return null
  const alertas = await todas(
    db,
    `SELECT al.tipo, al.severidad, al.estado, substr(al.creada, 1, 10) AS fecha, al.referencia_publica AS referencia,
       CASE WHEN al.referencia_publica IS NOT NULL THEN al.titulo END AS titulo,
       CASE WHEN al.referencia_publica IS NOT NULL AND al.detalle_disponible = 1 THEN al.descripcion_publica END AS descripcion_publica,
       al.alertado_por, al.fuente_nombre, al.fuente_url, al.fuente_fecha
     FROM alertas al WHERE al.contrato_id = ? AND ${ALERTA_DE_CONTRATO} ORDER BY al.creada DESC, al.id DESC`,
    [id]
  )
  return { ...filaContrato(c), alertas }
}

/**
 * Lo que Verídia encontró en fuentes oficiales, junto a nuestra cifra de la misma ciudad. Regla fija para la nuestra:
 * el agregado que reportó la entidad u operador y, si un programa no tiene, la suma de los registros individuales
 * (personas distintas, k ≥ 5). Sin `demo` sólo lo real; con `demo=1` sólo los registros sintéticos.
 */
export async function cifrasOficiales(db: D1Database, ciudad: string | undefined, demo: boolean) {
  const w = ciudad ? 'WHERE upper(o.municipio) = upper(?)' : ''
  const args: Args = ciudad ? [ciudad] : []
  const enCiudad = ciudad ? 'AND upper(a.municipio) = upper(?)' : ''
  const [oficiales, agregadas, individuales] = await Promise.all([
    todas(
      db,
      `SELECT o.municipio, o.divipola, o.programa_id, o.programa_nombre AS programa, o.indicador, o.valor, o.fecha_dato,
         o.fuente_nombre, o.fuente_url, o.cita, o.revisada_en FROM cifras_oficiales o ${w}
       ORDER BY o.municipio, o.programa_nombre, o.indicador`,
      args
    ),
    demo
      ? Promise.resolve([] as Fila[])
      : todas(
          db,
          `SELECT a.municipio, a.divipola, a.programa_id, COALESCE(p.nombre, c.objeto) AS descripcion, a.n_beneficiarios AS beneficiarios,
             a.monto, a.fecha, f.nombre AS fuente, f.url AS fuente_url
           FROM ayudas a LEFT JOIN programas p ON p.id = a.programa_id LEFT JOIN fuentes f ON f.id = a.fuente_id
           LEFT JOIN contratos c ON c.id_contrato = substr(a.id, 5) AND a.id LIKE 'inf\\_%' ESCAPE '\\'
           WHERE a.sintetico = 0 AND a.es_agregada = 1 ${enCiudad}
           ORDER BY a.municipio, a.id`,
          args
        ),
    todas(
      db,
      `SELECT a.municipio, a.divipola, a.programa_id, p.nombre AS descripcion, COUNT(DISTINCT a.id_protegido) AS beneficiarios,
         SUM(a.monto) AS monto, MAX(a.fecha) AS fecha
       FROM ayudas a LEFT JOIN programas p ON p.id = a.programa_id
       WHERE a.sintetico = ? AND a.es_agregada = 0 AND a.id_protegido IS NOT NULL ${enCiudad}
         AND NOT EXISTS (SELECT 1 FROM ayudas g WHERE g.sintetico = a.sintetico AND g.es_agregada = 1
           AND g.municipio = a.municipio AND g.programa_id IS a.programa_id)
       GROUP BY a.municipio, a.divipola, a.programa_id HAVING COUNT(DISTINCT a.id_protegido) >= ${K}
       ORDER BY a.municipio, beneficiarios DESC`,
      [demo ? 1 : 0, ...args]
    )
  ])
  return {
    origen_datos: demo ? 'sinteticos' : 'reales',
    ciudad: ciudad ?? null,
    oficiales: oficiales.map((o) => ({ ...o, valor: num(o.valor) })),
    reportadas: [
      ...agregadas.map((r) => ({ ...r, origen: 'agregado', unidad: unidadAgregado(r.fuente), beneficiarios: num(r.beneficiarios), monto: num(r.monto) })),
      ...individuales.map((r) => ({
        ...r,
        origen: 'registros_individuales',
        unidad: 'personas',
        fuente: demo ? 'Registros individuales de Verídia (sintéticos, demo)' : 'Registros individuales de Verídia',
        fuente_url: null,
        beneficiarios: num(r.beneficiarios),
        monto: num(r.monto)
      }))
    ]
  }
}

/** El tablero de Cali cuenta registros de pago (un hogar recibe varios giros); los informes, beneficiarios. */
const unidadAgregado = (fuente: Valor) => (/tablero/i.test(String(fuente ?? '')) ? 'registros_de_pago' : 'beneficiarios')

// ------------------------------------------------------------ 07 · ruta del dinero

export const ETAPAS_DINERO = [
  { etapa: 'planeado', titulo: 'Planeado', descripcion: 'Monto previsto o anunciado', evidencia_esperada: 'Anuncio o ficha de programa', eslabones: ['anuncio'] },
  { etapa: 'asignado', titulo: 'Asignado', descripcion: 'Acto y presupuesto', evidencia_esperada: 'Acto de asignación / presupuesto', eslabones: ['asignación', 'presupuesto', 'compromiso'] },
  { etapa: 'contratado', titulo: 'Contratado', descripcion: 'Obligación contractual', evidencia_esperada: 'Contrato SECOP o documento equivalente', eslabones: ['contrato'] },
  { etapa: 'girado', titulo: 'Girado', descripcion: 'Transferencia de recursos', evidencia_esperada: 'Registro del giro', eslabones: ['giro'] },
  { etapa: 'pagado', titulo: 'Pagado', descripcion: 'Pago respaldado', evidencia_esperada: 'Factura o pago confirmado', eslabones: ['pagos'] },
  { etapa: 'recibido', titulo: 'Recibido', descripcion: 'Entrega o confirmación', evidencia_esperada: 'Registro de entrega y confirmación', eslabones: ['entrega', 'confirmación'] }
] as const

/** Columna de `programa_seguimiento`/`programas` que da el monto de cada etapa. */
const COLUMNA_ETAPA: Record<string, string> = {
  planeado: 'p.monto_anunciado',
  asignado: 's.hacienda_asignado',
  contratado: 's.valor_contratos',
  girado: 's.girado_nacion',
  pagado: 's.pagado_secop',
  recibido: 's.dispersado_reportado'
}

/** La asignación de Hacienda se comparte entre líneas (un mismo rubro): sumarla entre programas la duplicaría. */
const NO_SUMABLE = new Set(['asignado'])

/** Documentos de SECOP que acreditan cada etapa. Los de la persona del contratista (cédula, idoneidad, ARL,
 * seguridad social) no se enlazan nunca. */
const DOCUMENTO_ETAPA: Record<string, { etapa: string; titulo: string }> = {
  cdp: { etapa: 'asignado', titulo: 'Certificado de disponibilidad presupuestal' },
  registro_presupuestal: { etapa: 'asignado', titulo: 'Registro presupuestal' },
  ficha_proyecto: { etapa: 'asignado', titulo: 'Ficha del proyecto de inversión' },
  contrato: { etapa: 'contratado', titulo: 'Contrato' },
  acta_inicio: { etapa: 'contratado', titulo: 'Acta de inicio' },
  cuenta_cobro: { etapa: 'pagado', titulo: 'Cuenta de cobro' },
  orden_pago: { etapa: 'pagado', titulo: 'Orden de pago' },
  informe_supervision: { etapa: 'recibido', titulo: 'Informe de supervisión' },
  informe_tecnico: { etapa: 'recibido', titulo: 'Informe técnico' },
  informe_contratista: { etapa: 'recibido', titulo: 'Informe del contratista' },
  acta_cierre: { etapa: 'recibido', titulo: 'Acta de cierre' }
}
/** Actos que asignan (los dudosos, los que citan otra norma y los que solo describen el procedimiento, no). */
const ACTOS_QUE_ASIGNAN: Record<string, string> = {
  aprueba_linea: 'Acto que aprueba la línea',
  asigna_a_beneficiarios: 'Acto que asigna a los beneficiarios'
}
const MAX_EVIDENCIAS = 10

export type Evidencia = {
  tipo: 'documento_secop' | 'proceso_secop' | 'acto' | 'proyecto' | 'fuente'
  titulo: string
  url: string
  fecha: string | null
  fecha_tipo: 'carga' | 'firma' | 'acto' | 'factura' | 'corte' | 'dato' | null
  contrato_id: string | null
  nota?: string
}

const fechaIso = (v: Valor) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null)

/** Documentos publicados que acreditan cada etapa de un programa, con enlace y fecha. Solo lo que existe:
 * una etapa sin documentos queda con `evidencia_publicada = false`. */
export async function evidenciasPrograma(db: D1Database, programaId: string) {
  const cs = `WITH cs AS (SELECT id_contrato AS id FROM contratos WHERE programa_id = ?1
    UNION SELECT contrato_id FROM contrato_programa WHERE programa_id = ?1 AND relacion IN ('ejecuta','constituye'))`
  const [prog, contratosP, docs, actos, proyecto, hacienda, giros, ayudasP] = await Promise.all([
    una(db, `SELECT p.url_referencia, f.nombre AS fuente, f.fecha_corte FROM programas p LEFT JOIN fuentes f ON f.id = p.fuente_id WHERE p.id = ?1`, [programaId]),
    todas(db, `${cs} SELECT c.id_contrato, c.url_proceso, c.fecha_firma, c.documento_contratista,
        (SELECT COUNT(*) FROM pagos g WHERE g.contrato_id = c.id_contrato) AS facturas,
        (SELECT MAX(fecha_factura) FROM pagos g WHERE g.contrato_id = c.id_contrato) AS ultima_factura
      FROM contratos c JOIN cs ON cs.id = c.id_contrato`, [programaId]),
    todas(db, `${cs} SELECT d.contrato_id, d.categoria, d.url, d.fecha_carga FROM documentos d JOIN cs ON cs.id = d.contrato_id
      WHERE d.url IS NOT NULL AND d.categoria IN (${Object.keys(DOCUMENTO_ETAPA).map((k) => `'${k}'`).join(',')})`, [programaId]),
    todas(db, `SELECT a.acto, a.tipo, a.contrato_id, a.fecha_acto, d.url, d.fecha_carga FROM actos_asignacion a
      JOIN documentos d ON d.id_documento = a.documento_id
      WHERE a.programa_id = ?1 AND a.tipo IN (${Object.keys(ACTOS_QUE_ASIGNAN).map((k) => `'${k}'`).join(',')}) AND d.url IS NOT NULL`, [programaId]),
    todas(db, `SELECT p.bpin, p.nombre, p.mi_url FROM programa_seguimiento s JOIN proyectos p ON p.bpin = s.bpin
      WHERE s.programa_id = ?1 AND p.mi_url IS NOT NULL`, [programaId]),
    todas(db, `SELECT DISTINCT f.nombre, f.url, f.fecha_corte FROM programa_seguimiento s
      JOIN presupuesto_hacienda h ON h.bpin = s.bpin JOIN fuentes f ON f.id = h.fuente_id
      WHERE s.programa_id = ?1 AND s.hacienda_asignado IS NOT NULL AND f.url IS NOT NULL`, [programaId]),
    todas(db, `SELECT DISTINCT f.nombre, f.url, f.fecha_corte FROM programa_seguimiento s
      JOIN flujos fl ON fl.etapa = 'girado' AND fl.evidencia_tipo = 'fuente' JOIN fuentes f ON f.id = fl.evidencia_id
      WHERE s.programa_id = ?1 AND s.girado_nacion IS NOT NULL AND f.url IS NOT NULL`, [programaId]),
    todas(db, `${cs} SELECT f.nombre, f.url, MAX(a.fecha) AS fecha, NULL AS contrato_id FROM ayudas a JOIN fuentes f ON f.id = a.fuente_id
        WHERE a.programa_id = ?1 AND a.sintetico = 0 AND a.es_agregada = 1 AND f.url IS NOT NULL GROUP BY f.id
      UNION ALL SELECT 'Informe del operador con las entregas', d.url, a.fecha, d.contrato_id FROM ayudas a
        JOIN cs ON a.id = 'inf_' || cs.id JOIN documentos d ON d.id_documento = a.referencia_origen
        WHERE a.sintetico = 0 AND d.url IS NOT NULL`, [programaId])
  ])

  // Contratos de personas naturales: ni su proceso ni sus documentos se enlazan.
  const publicos = new Map(
    contratosP
      .filter((c) => !esPersonaNatural(c.documento_contratista))
      .map((c) => [String(c.id_contrato), c])
  )
  const porEtapa = new Map<string, Evidencia[]>(ETAPAS_DINERO.map((e) => [e.etapa, []]))
  const poner = (etapa: string, e: Evidencia) => porEtapa.get(etapa)!.push(e)
  const fuente = (etapa: string, f: Fila, fechaTipo: Evidencia['fecha_tipo']) => {
    const fecha = fechaIso(f.fecha ?? f.fecha_corte)
    const corte = typeof f.fecha_corte === 'string' && !fecha ? f.fecha_corte : undefined
    poner(etapa, {
      tipo: 'fuente', titulo: String(f.nombre), url: String(f.url), fecha, fecha_tipo: fecha ? fechaTipo : null,
      contrato_id: (f.contrato_id as string | null) ?? null, ...(corte ? { nota: `Corte: ${corte}` } : {})
    })
  }

  if (typeof prog?.url_referencia === 'string') {
    const fecha = fechaIso(prog.fecha_corte)
    poner('planeado', { tipo: 'fuente', titulo: 'Anuncio o ficha del programa', url: prog.url_referencia, fecha, fecha_tipo: fecha ? 'corte' : null, contrato_id: null })
  }
  for (const a of actos) {
    if (a.contrato_id && !publicos.has(String(a.contrato_id))) continue
    const fa = fechaIso(a.fecha_acto)
    poner('asignado', {
      tipo: 'acto', titulo: `${ACTOS_QUE_ASIGNAN[String(a.tipo)]}: ${String(a.acto).slice(0, 120)}`, url: String(a.url),
      fecha: fa ?? fechaIso(a.fecha_carga), fecha_tipo: fa ? 'acto' : fechaIso(a.fecha_carga) ? 'carga' : null,
      contrato_id: (a.contrato_id as string | null) ?? null
    })
  }
  for (const p of proyecto)
    poner('asignado', { tipo: 'proyecto', titulo: `Proyecto de inversión BPIN ${p.bpin} (MapaInversiones)`, url: String(p.mi_url), fecha: null, fecha_tipo: null, contrato_id: null })
  for (const h of hacienda) fuente('asignado', h, 'corte')
  for (const g of giros) fuente('girado', g, 'corte')
  for (const c of publicos.values()) {
    if (typeof c.url_proceso !== 'string') continue
    poner('contratado', {
      tipo: 'proceso_secop', titulo: `Proceso ${c.id_contrato} en SECOP`, url: c.url_proceso,
      fecha: fechaIso(c.fecha_firma), fecha_tipo: fechaIso(c.fecha_firma) ? 'firma' : null, contrato_id: String(c.id_contrato)
    })
    if (n(c.facturas) > 0)
      poner('pagado', {
        tipo: 'proceso_secop', titulo: `${n(c.facturas)} factura(s) del contrato ${c.id_contrato} en SECOP`, url: c.url_proceso,
        fecha: fechaIso(c.ultima_factura), fecha_tipo: fechaIso(c.ultima_factura) ? 'factura' : null, contrato_id: String(c.id_contrato)
      })
  }
  for (const d of docs) {
    if (!publicos.has(String(d.contrato_id))) continue
    const m = DOCUMENTO_ETAPA[String(d.categoria)]!
    poner(m.etapa, {
      tipo: 'documento_secop', titulo: m.titulo, url: String(d.url), fecha: fechaIso(d.fecha_carga),
      fecha_tipo: fechaIso(d.fecha_carga) ? 'carga' : null, contrato_id: String(d.contrato_id)
    })
  }
  for (const a of ayudasP) {
    if (a.contrato_id && !publicos.has(String(a.contrato_id))) continue
    fuente('recibido', a, 'dato')
  }

  const resultado: Record<string, { evidencia_publicada: boolean; evidencias_total: number; evidencias: Evidencia[] }> = {}
  for (const [etapa, lista] of porEtapa) {
    const unicas = [...new Map(lista.map((e) => [`${e.tipo}|${e.url}`, e])).values()]
    unicas.sort((a, b) => (b.fecha ?? '').localeCompare(a.fecha ?? ''))
    resultado[etapa] = { evidencia_publicada: unicas.length > 0, evidencias_total: unicas.length, evidencias: unicas.slice(0, MAX_EVIDENCIAS) }
  }
  return resultado
}

export async function rutaDelDinero(db: D1Database, t: Territorio, programaId?: string) {
  const flujos = await todas(
    db,
    `SELECT etapa, tipo, COUNT(*) AS tramos, COALESCE(SUM(monto), 0) AS monto,
       SUM(CASE WHEN confianza = 0 THEN 1 ELSE 0 END) AS tramos_sin_soporte,
       COALESCE(SUM(CASE WHEN confianza = 0 THEN monto END), 0) AS monto_sin_soporte
     FROM flujos GROUP BY etapa, tipo ORDER BY etapa, monto DESC`
  )
  const modelo = ETAPAS_DINERO.map((e) => ({
    etapa: e.etapa,
    tipos: flujos
      .filter((f) => f.etapa === e.etapa)
      .map((f) => ({
        tipo: f.tipo,
        tramos: n(f.tramos),
        monto: n(f.monto),
        sin_soporte: { tramos: n(f.tramos_sin_soporte), monto: n(f.monto_sin_soporte) }
      }))
  }))

  if (programaId) {
    const r = await una(
      db,
      `SELECT ${Object.entries(COLUMNA_ETAPA).map(([k, v]) => `${v} AS ${k}`).join(', ')}, s.hacienda_comprometido,
         s.hacienda_pagado, s.brecha_sin_soporte, s.que_se_puede_seguir, s.falta, p.nombre
       ${FROM_PROGRAMA} WHERE s.programa_id = ?`,
      [programaId]
    )
    if (!r) return null
    const evidencias = await evidenciasPrograma(db, programaId)
    const estados = partirCadena(r.que_se_puede_seguir as string | null)
    const faltas = partirFalta(r.falta as string | null)
    return {
      territorio: territorioDe(t),
      programa: { programa_id: programaId, nombre: r.nombre },
      etapas: ETAPAS_DINERO.map((e, i) => ({
        orden: i + 1,
        etapa: e.etapa,
        titulo: e.titulo,
        descripcion: e.descripcion,
        evidencia_esperada: e.evidencia_esperada,
        ...evidencias[e.etapa]!,
        monto: num(r[e.etapa]),
        ...(e.etapa === 'asignado' ? { comprometido: num(r.hacienda_comprometido) } : {}),
        ...(e.etapa === 'pagado' ? { pagado_hacienda: num(r.hacienda_pagado) } : {}),
        eslabones: e.eslabones.map((s) => ({ eslabon: s, estado: estados[s]!, falta: faltas[s] ?? null }))
      })),
      indicadores: {
        a_usuarios_publicado: num(r.recibido),
        pagado_secop: num(r.pagado),
        brecha_sin_soporte: num(r.brecha_sin_soporte)
      },
      flujos: modelo
    }
  }

  const p = dondeProgramas(t)
  const cols = Object.entries(COLUMNA_ETAPA)
    .map(([k, v]) => `SUM(${v}) AS ${k}, COUNT(${v}) AS ${k}_n`)
    .join(', ')
  const r = await una(db, `SELECT COUNT(*) AS programas, ${cols}, SUM(s.brecha_sin_soporte) AS brecha ${FROM_PROGRAMA} WHERE ${p.sql}`, p.args)
  const conDato = (k: string) => n(r?.[`${k}_n`])
  return {
    territorio: territorioDe(t),
    programa: null,
    programas: n(r?.programas),
    etapas: ETAPAS_DINERO.map((e, i) => ({
      orden: i + 1,
      etapa: e.etapa,
      titulo: e.titulo,
      descripcion: e.descripcion,
      evidencia_esperada: e.evidencia_esperada,
      monto: NO_SUMABLE.has(e.etapa) || conDato(e.etapa) === 0 ? null : n(r?.[e.etapa]),
      programas_con_dato: conDato(e.etapa),
      ...(NO_SUMABLE.has(e.etapa)
        ? { nota: 'Varias líneas comparten el mismo rubro de Hacienda; el monto se consulta por programa.' }
        : {})
    })),
    indicadores: {
      a_usuarios_publicado: conDato('recibido') ? n(r?.recibido) : null,
      pagado_secop: conDato('pagado') ? n(r?.pagado) : null,
      brecha_sin_soporte: num(r?.brecha)
    },
    flujos: modelo
  }
}

// ------------------------------------------------------------ 08 · control y verificación

/** Medidas M1–M18 (`pipeline/p06_evaluar.py`). M16–M18 se calculan sobre la simulación. */
export const MEDIDAS = [
  { regla: 'M1', grupo: 'cumplimiento_contratos', objeto: 'contrato', nombre: 'Informes cargados frente a meses transcurridos' },
  { regla: 'M2', grupo: 'cumplimiento_contratos', objeto: 'contrato', nombre: 'Cada factura con su soporte de ejecución' },
  { regla: 'M3', grupo: 'cumplimiento_contratos', objeto: 'contrato', nombre: 'Cuadre de lo pagado: SECOP, facturas y documentos' },
  { regla: 'M4', grupo: 'cumplimiento_contratos', objeto: 'contrato', nombre: 'Pagado por encima del valor del contrato' },
  { regla: 'M5', grupo: 'cumplimiento_contratos', objeto: 'contrato', nombre: 'Aportes a seguridad social frente a la cuota mensual' },
  { regla: 'M6', grupo: 'cumplimiento_contratos', objeto: 'contrato', nombre: 'Informes clonados entre meses o contratistas' },
  { regla: 'M7', grupo: 'cumplimiento_contratos', objeto: 'contrato', nombre: 'Soportes reciclados entre contratos' },
  { regla: 'M8', grupo: 'cumplimiento_contratos', objeto: 'contrato', nombre: 'Contrato vencido sin pagos o sin informes' },
  { regla: 'M9', grupo: 'cumplimiento_contratos', objeto: 'contrato', nombre: 'Contratos simultáneos del mismo contratista' },
  { regla: 'M10', grupo: 'cadena_de_la_plata', objeto: 'contrato_y_ayuda', nombre: 'Operador de pago nombrado en un contrato' },
  { regla: 'M11', grupo: 'cadena_de_la_plata', objeto: 'contrato', nombre: 'Cuadre del intermediario: girado, pagado y valor' },
  { regla: 'M12', grupo: 'cadena_de_la_plata', objeto: 'ayuda', nombre: 'Cuadre del operador frente al tablero' },
  { regla: 'M13', grupo: 'cadena_de_la_plata', objeto: 'ayuda', nombre: 'Apoyos pagados sin soporte contractual ni confirmación' },
  { regla: 'M14', grupo: 'cumplimiento_contratos', objeto: 'contrato', nombre: 'Obligaciones que ningún informe reporta en concreto' },
  { regla: 'M15', grupo: 'cadena_de_la_plata', objeto: 'giro', nombre: 'Giro de la Nación frente a lo esperado y lo dispersado' },
  { regla: 'M16', grupo: 'lado_beneficiarios', objeto: 'programa', nombre: 'Monto de cada ayuda frente al anunciado' },
  { regla: 'M17', grupo: 'lado_beneficiarios', objeto: 'programa', nombre: 'Beneficiarios por encima del tope de mensualidades' },
  { regla: 'M18', grupo: 'lado_beneficiarios', objeto: 'programa', nombre: 'Confirmaciones: recibió todo, menos o nada' }
] as const

export const RESULTADOS_MEDIDA = ['cumple', 'no_cumple', 'sin_info', 'no_aplica'] as const

export async function control(db: D1Database, t: Territorio, demo: boolean) {
  const c = dondeContratos(t)
  const o = dondeObjetos(t, demo)
  const [filas, alertas] = await Promise.all([
    todas(
      db,
      `SELECT regla, resultado, SUM(n) AS n, SUM(contrato) AS contratos FROM (
         SELECT v.regla, v.resultado, COUNT(*) AS n, COUNT(*) AS contrato FROM verificaciones v
         JOIN contratos c ON c.id_contrato = v.contrato_id WHERE ${c.sql} GROUP BY 1, 2
         UNION ALL
         SELECT vo.regla, vo.resultado, COUNT(*), 0 FROM verificaciones_objeto vo WHERE ${o.sql} GROUP BY 1, 2
       ) GROUP BY regla, resultado`,
      [...c.args, ...o.args]
    ),
    alertasAbiertas(db, t)
  ])
  const medidas = MEDIDAS.map((m) => {
    const simulacion = MEDIDAS_SIMULACION.includes(m.regla)
    const propias = filas.filter((f) => f.regla === m.regla)
    const resultados = Object.fromEntries(
      RESULTADOS_MEDIDA.map((r) => [r, n(propias.find((f) => f.resultado === r)?.n)])
    ) as Record<(typeof RESULTADOS_MEDIDA)[number], number>
    return {
      ...m,
      simulacion,
      resultados: simulacion && !demo ? null : resultados,
      evaluaciones: simulacion && !demo ? null : propias.reduce((s, f) => s + n(f.n), 0)
    }
  })
  const contratosV = filas.reduce((s, f) => s + n(f.contratos), 0)
  const total = filas.reduce((s, f) => s + n(f.n), 0)
  return {
    origen_datos: demo ? 'reales_y_sinteticos' : 'reales',
    territorio: territorioDe(t),
    verificaciones: { total, contratos: contratosV, otros_objetos: total - contratosV },
    medidas_total: MEDIDAS.length,
    medidas_con_resultados: medidas.filter((m) => (m.evaluaciones ?? 0) > 0).length,
    alertas_abiertas: alertas,
    medidas
  }
}

// ------------------------------------------------------------ 09 · datos y método

export async function fuentes(db: D1Database) {
  const [filas, sync] = await Promise.all([
    todas(
      db,
      `SELECT f.id, f.nombre, f.tipo, f.url, f.fecha_corte, f.descargada_en,
         (SELECT COUNT(*) FROM programas p WHERE p.fuente_id = f.id) AS programas,
         (SELECT COUNT(*) FROM contratos c WHERE c.fuente_id = f.id) AS contratos,
         (SELECT COUNT(*) FROM ayudas a WHERE a.fuente_id = f.id) AS ayudas,
         (SELECT COUNT(*) FROM presupuesto_hacienda h WHERE h.fuente_id = f.id) AS presupuesto
       FROM fuentes f ORDER BY f.tipo, f.nombre`
    ),
    todas(db, 'SELECT clave, actualizado_en FROM sync_estado ORDER BY clave')
  ])
  return {
    k_anonimato: K,
    fuentes: filas.map((f) => ({
      id: f.id,
      nombre: f.nombre,
      tipo: f.tipo,
      url: f.url,
      fecha_corte: f.fecha_corte,
      descargada_en: f.descargada_en,
      sintetica: /^sintetic/i.test(String(f.id)) || /sint[eé]tic/i.test(String(f.nombre)),
      registros: { programas: n(f.programas), contratos: n(f.contratos), ayudas: n(f.ayudas), presupuesto: n(f.presupuesto) }
    })),
    actualizacion: sync.map((s) => ({ clave: s.clave, actualizado_en: s.actualizado_en }))
  }
}
