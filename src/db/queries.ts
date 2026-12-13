import { and, count, desc, eq, gt, inArray, isNotNull, isNull, ne, or, sql, type SQL } from 'drizzle-orm'
import type { SQLiteTable, SQLiteView } from 'drizzle-orm/sqlite-core'
import type { NuevaAlerta } from '../services/alerts.ts'
import { getDb } from './client.ts'
import {
  alertas,
  apiConsumidores,
  apiTokens,
  apiVerificaciones,
  ayudas,
  beneficiarios,
  confirmaciones,
  contratos,
  documentos,
  entidades,
  fuentes,
  pagos,
  posiblesDuplicados,
  programas,
  reportesCiudadanos,
  verificaciones,
  vPublicoAyudas,
  vPublicoContratos
} from './schema.ts'

export async function insertarToken(
  env: Env,
  t: { id: string; consumidorId: string; hash: string; scopes: string[]; nombre?: string }
): Promise<void> {
  await getDb(env)
    .insert(apiTokens)
    .values({
      id: t.id,
      consumidorId: t.consumidorId,
      hash: t.hash,
      scopes: JSON.stringify(t.scopes),
      nombre: t.nombre ?? null
    })
}

/** Token unido a su consumidor, o null si el tokenId no existe. */
export async function obtenerTokenConConsumidor(env: Env, tokenId: string) {
  const rows = await getDb(env)
    .select({
      hash: apiTokens.hash,
      consumidorId: apiTokens.consumidorId,
      scopes: apiTokens.scopes,
      revocadoEn: apiTokens.revocadoEn,
      expiraEn: apiTokens.expiraEn,
      estado: apiConsumidores.estado,
      cuotaDiaria: apiConsumidores.cuotaDiaria
    })
    .from(apiTokens)
    .innerJoin(apiConsumidores, eq(apiTokens.consumidorId, apiConsumidores.id))
    .where(eq(apiTokens.id, tokenId))
    .limit(1)
  return rows[0] ?? null
}

/** Marca el token como revocado. Devuelve false si no existía o ya estaba revocado. */
export async function marcarTokenRevocado(env: Env, tokenId: string): Promise<boolean> {
  const rows = await getDb(env)
    .update(apiTokens)
    .set({ revocadoEn: sql`CURRENT_TIMESTAMP` })
    .where(and(eq(apiTokens.id, tokenId), isNull(apiTokens.revocadoEn)))
    .returning({ id: apiTokens.id })
  return rows.length > 0
}

/** Nombre y scopes (JSON) de un token, para emitir su reemplazo al rotar. */
export async function obtenerToken(env: Env, tokenId: string) {
  const rows = await getDb(env)
    .select({ nombre: apiTokens.nombre, consumidorId: apiTokens.consumidorId })
    .from(apiTokens)
    .where(eq(apiTokens.id, tokenId))
    .limit(1)
  return rows[0] ?? null
}

export async function idsTokensDeConsumidor(env: Env, consumidorId: string): Promise<string[]> {
  const rows = await getDb(env)
    .select({ id: apiTokens.id })
    .from(apiTokens)
    .where(eq(apiTokens.consumidorId, consumidorId))
  return rows.map((r) => r.id)
}

/** Ids de los tokens del consumidor que aún no están revocados. */
export async function idsTokensVigentesDeConsumidor(env: Env, consumidorId: string): Promise<string[]> {
  const rows = await getDb(env)
    .select({ id: apiTokens.id })
    .from(apiTokens)
    .where(and(eq(apiTokens.consumidorId, consumidorId), isNull(apiTokens.revocadoEn)))
  return rows.map((r) => r.id)
}

/** Todos los tokens del consumidor (también los revocados), para el administrador. Sin hash. */
export async function listarTokensDeConsumidor(env: Env, consumidorId: string) {
  return getDb(env)
    .select({
      id: apiTokens.id,
      nombre: apiTokens.nombre,
      creado_en: apiTokens.creadoEn,
      revocado_en: apiTokens.revocadoEn
    })
    .from(apiTokens)
    .where(eq(apiTokens.consumidorId, consumidorId))
    .orderBy(apiTokens.creadoEn, apiTokens.id)
}

/** Nombre y scopes (JSON) del token más reciente del consumidor, revocado o no; null si no tiene. */
export async function tokenMasReciente(env: Env, consumidorId: string) {
  const rows = await getDb(env)
    .select({ nombre: apiTokens.nombre, scopes: apiTokens.scopes })
    .from(apiTokens)
    .where(eq(apiTokens.consumidorId, consumidorId))
    // creado_en tiene resolución de segundos: a igual instante gana el insertado después (rowid).
    .orderBy(desc(apiTokens.creadoEn), sql`rowid DESC`)
    .limit(1)
  return rows[0] ?? null
}

/** Tokens no revocados del consumidor. Nunca incluye el hash. */
export async function listarTokensActivos(env: Env, consumidorId: string) {
  return getDb(env)
    .select({
      id: apiTokens.id,
      nombre: apiTokens.nombre,
      creado_en: apiTokens.creadoEn,
      ultimo_uso: apiTokens.ultimoUso
    })
    .from(apiTokens)
    .where(and(eq(apiTokens.consumidorId, consumidorId), isNull(apiTokens.revocadoEn)))
    .orderBy(apiTokens.creadoEn, apiTokens.id)
}

// ------------------------------------------------------------ consumidores

export async function obtenerCuenta(env: Env, consumidorId: string) {
  const rows = await getDb(env)
    .select({
      nombre: apiConsumidores.nombre,
      correo: apiConsumidores.correo,
      organizacion: apiConsumidores.organizacion
    })
    .from(apiConsumidores)
    .where(eq(apiConsumidores.id, consumidorId))
    .limit(1)
  return rows[0] ?? null
}

export async function obtenerConsumidor(env: Env, consumidorId: string) {
  const rows = await getDb(env)
    .select({ id: apiConsumidores.id, estado: apiConsumidores.estado })
    .from(apiConsumidores)
    .where(eq(apiConsumidores.id, consumidorId))
    .limit(1)
  return rows[0] ?? null
}

/** Fija el estado del consumidor. Devuelve false si no existe. */
export async function fijarEstadoConsumidor(
  env: Env,
  consumidorId: string,
  estado: 'activo' | 'suspendido'
): Promise<boolean> {
  const rows = await getDb(env)
    .update(apiConsumidores)
    .set({ estado })
    .where(eq(apiConsumidores.id, consumidorId))
    .returning({ id: apiConsumidores.id })
  return rows.length > 0
}

export async function obtenerConsumidorPorCorreo(env: Env, correo: string) {
  const rows = await getDb(env)
    .select({ id: apiConsumidores.id, estado: apiConsumidores.estado })
    .from(apiConsumidores)
    .where(eq(apiConsumidores.correo, correo))
    .limit(1)
  return rows[0] ?? null
}

/**
 * Registro en un solo batch (transacción D1), con las mismas tres sentencias en todos los casos:
 * 1. crea el consumidor `pendiente` si el correo no existe;
 * 2. invalida los códigos sin usar que tuviera;
 * 3. guarda el código nuevo (30 min). Si `codigoInerte`, nace ya usado: el consumidor ya tiene
 *    acceso y no debe poder obtener otro token por esta vía.
 */
export async function prepararRegistro(
  env: Env,
  r: {
    idNuevo: string
    nombre: string
    correo: string
    organizacion?: string
    uso: string
    codigoHash: string
    codigoInerte: boolean
  }
): Promise<void> {
  const db = getDb(env)
  const idConsumidor = sql`(SELECT ${apiConsumidores.id} FROM ${apiConsumidores} WHERE ${apiConsumidores.correo} = ${r.correo})`
  await db.batch([
    db
      .insert(apiConsumidores)
      .values({
        id: r.idNuevo,
        nombre: r.nombre,
        correo: r.correo,
        organizacion: r.organizacion ?? null,
        usoDeclarado: r.uso,
        estado: 'pendiente'
      })
      .onConflictDoNothing({ target: apiConsumidores.correo }),
    db
      .update(apiVerificaciones)
      .set({ usadoEn: sql`CURRENT_TIMESTAMP` })
      .where(and(eq(apiVerificaciones.consumidorId, idConsumidor), isNull(apiVerificaciones.usadoEn))),
    db.insert(apiVerificaciones).values({
      codigoHash: r.codigoHash,
      consumidorId: idConsumidor,
      expiraEn: sql`datetime('now', '+30 minutes')`,
      usadoEn: r.codigoInerte ? sql`CURRENT_TIMESTAMP` : null
    })
  ])
}

/**
 * Marca el código como usado de forma atómica. Solo una de dos peticiones concurrentes
 * obtiene el consumidor; la otra recibe null.
 */
export async function consumirCodigo(env: Env, codigoHash: string): Promise<string | null> {
  const rows = await getDb(env)
    .update(apiVerificaciones)
    .set({ usadoEn: sql`CURRENT_TIMESTAMP` })
    .where(
      and(
        eq(apiVerificaciones.codigoHash, codigoHash),
        isNull(apiVerificaciones.usadoEn),
        gt(apiVerificaciones.expiraEn, sql`datetime('now')`)
      )
    )
    .returning({ consumidorId: apiVerificaciones.consumidorId })
  return rows[0]?.consumidorId ?? null
}

/** pendiente → activo. Devuelve false si el consumidor no estaba pendiente. */
export async function activarConsumidor(env: Env, consumidorId: string): Promise<boolean> {
  const rows = await getDb(env)
    .update(apiConsumidores)
    .set({ estado: 'activo', verificadoEn: sql`CURRENT_TIMESTAMP` })
    .where(and(eq(apiConsumidores.id, consumidorId), eq(apiConsumidores.estado, 'pendiente')))
    .returning({ id: apiConsumidores.id })
  return rows.length > 0
}

/** Crea el consumidor `activo` (alta por administrador) si el correo no existe; devuelve el actual. */
export async function crearConsumidorActivo(
  env: Env,
  c: { idNuevo: string; nombre: string; correo: string; organizacion?: string }
) {
  const db = getDb(env)
  await db
    .insert(apiConsumidores)
    .values({
      id: c.idNuevo,
      nombre: c.nombre,
      correo: c.correo,
      organizacion: c.organizacion ?? null,
      usoDeclarado: 'Alta por administrador',
      estado: 'activo',
      verificadoEn: sql`CURRENT_TIMESTAMP`
    })
    .onConflictDoNothing({ target: apiConsumidores.correo })
  return obtenerConsumidorPorCorreo(env, c.correo)
}

// ------------------------------------------------------------ API pública de datos
//
// Columnas siempre explícitas: nada de `select()` sin argumentos. Las ayudas solo se leen de
// `v_publico_ayudas` (k ≥ 5). Nada de `beneficiarios`, `unidades_productivas` ni
// `posibles_duplicados` sale por aquí.

export type Paginacion = { pagina: number; porPagina: number }

const desde = (p: Paginacion) => (p.pagina - 1) * p.porPagina

/** `total` con un COUNT(*) sobre la misma fuente y los mismos filtros que la página. */
async function contar(
  env: Env,
  tabla: SQLiteTable | SQLiteView,
  where: SQL | undefined
): Promise<number> {
  const rows = await getDb(env).select({ total: count() }).from(tabla).where(where)
  return rows[0]?.total ?? 0
}

const columnasContrato = {
  id_contrato: contratos.idContrato,
  referencia: contratos.referencia,
  proceso: contratos.proceso,
  entidad_id: contratos.entidadId,
  programa_id: contratos.programaId,
  // Datos del contratista: públicos en SECOP, no son PII de beneficiarios.
  contratista: contratos.contratista,
  documento_contratista: contratos.documentoContratista,
  tipo_contrato: contratos.tipoContrato,
  modalidad: contratos.modalidad,
  objeto: contratos.objeto,
  valor: contratos.valor,
  valor_facturado: contratos.valorFacturado,
  valor_pagado: contratos.valorPagado,
  fecha_firma: contratos.fechaFirma,
  fecha_inicio: contratos.fechaInicio,
  fecha_fin: contratos.fechaFin,
  estado: contratos.estado,
  municipio: contratos.municipio,
  departamento: contratos.departamento,
  url_proceso: contratos.urlProceso,
  origen: contratos.origen,
  fuente_id: contratos.fuenteId
}

export type FiltrosContratos = {
  municipio?: string
  entidad_id?: string
  programa_id?: string
  estado?: string
}

export async function listarContratos(env: Env, f: FiltrosContratos, p: Paginacion) {
  const where = and(
    f.municipio !== undefined ? eq(contratos.municipio, f.municipio) : undefined,
    f.entidad_id !== undefined ? eq(contratos.entidadId, f.entidad_id) : undefined,
    f.programa_id !== undefined ? eq(contratos.programaId, f.programa_id) : undefined,
    f.estado !== undefined ? eq(contratos.estado, f.estado) : undefined
  )
  const [datos, total] = await Promise.all([
    getDb(env)
      .select(columnasContrato)
      .from(contratos)
      .where(where)
      .orderBy(contratos.idContrato)
      .limit(p.porPagina)
      .offset(desde(p)),
    contar(env, contratos, where)
  ])
  return { datos, total }
}

export async function existeContrato(env: Env, id: string): Promise<boolean> {
  const rows = await getDb(env)
    .select({ id: contratos.idContrato })
    .from(contratos)
    .where(eq(contratos.idContrato, id))
    .limit(1)
  return rows.length > 0
}

/**
 * Condición de toda alerta publicada (R11): ligada a un contrato y a ninguna ayuda. Una alerta
 * mixta puede describir a un beneficiario en `detalle`.
 */
const alertaPublica = () => [isNotNull(alertas.contratoId), isNull(alertas.ayudaId)] as const

const columnasAlerta = {
  id: alertas.id,
  contrato_id: alertas.contratoId,
  tipo: alertas.tipo,
  severidad: alertas.severidad,
  estado: alertas.estado,
  detalle: alertas.detalle,
  creada: alertas.creada
}

/** Contrato con sus pagos, verificaciones y alertas; null si no existe. */
export async function obtenerContrato(env: Env, id: string) {
  const db = getDb(env)
  const [filas, pagosC, verificacionesC, alertasC] = await Promise.all([
    db.select(columnasContrato).from(contratos).where(eq(contratos.idContrato, id)).limit(1),
    db
      .select({
        id_pago: pagos.idPago,
        numero_factura: pagos.numeroFactura,
        fecha_factura: pagos.fechaFactura,
        valor_total: pagos.valorTotal,
        valor_a_pagar: pagos.valorAPagar,
        estado: pagos.estado,
        pago_confirmado: pagos.pagoConfirmado,
        fecha_estimada_pago: pagos.fechaEstimadaPago
      })
      .from(pagos)
      .where(eq(pagos.contratoId, id))
      .orderBy(pagos.idPago),
    db
      .select({
        regla: verificaciones.regla,
        resultado: verificaciones.resultado,
        esperado: verificaciones.esperado,
        observado: verificaciones.observado,
        detalle: verificaciones.detalle,
        calculado_en: verificaciones.calculadoEn
      })
      .from(verificaciones)
      .where(eq(verificaciones.contratoId, id))
      .orderBy(verificaciones.regla),
    db
      .select(columnasAlerta)
      .from(alertas)
      .where(and(eq(alertas.contratoId, id), ...alertaPublica()))
      .orderBy(alertas.id)
  ])
  const contrato = filas[0]
  if (!contrato) return null
  return { ...contrato, pagos: pagosC, verificaciones: verificacionesC, alertas: alertasC }
}

/** Metadatos públicos del documento: sin `ruta_local` (llave interna de R2) ni `resumen_texto`. */
export async function listarDocumentosDeContrato(env: Env, contratoId: string, p: Paginacion) {
  const where = eq(documentos.contratoId, contratoId)
  const [datos, total] = await Promise.all([
    getDb(env)
      .select({
        id_documento: documentos.idDocumento,
        contrato_id: documentos.contratoId,
        proceso: documentos.proceso,
        nombre_archivo: documentos.nombreArchivo,
        extension: documentos.extension,
        tamano: documentos.tamano,
        fecha_carga: documentos.fechaCarga,
        url: documentos.url,
        etapa: documentos.etapa,
        categoria: documentos.categoria,
        periodo: documentos.periodo,
        cuota: documentos.cuota,
        sha256: documentos.sha256,
        paginas: documentos.paginas
      })
      .from(documentos)
      .where(where)
      .orderBy(documentos.idDocumento)
      .limit(p.porPagina)
      .offset(desde(p)),
    contar(env, documentos, where)
  ])
  return { datos, total }
}

/** Solo para servir el archivo: nunca se devuelve tal cual al cliente. */
export async function obtenerArchivoDocumento(env: Env, id: string) {
  const rows = await getDb(env)
    .select({ extension: documentos.extension, rutaLocal: documentos.rutaLocal })
    .from(documentos)
    .where(eq(documentos.idDocumento, id))
    .limit(1)
  return rows[0] ?? null
}

export async function listarAyudasAgregadas(
  env: Env,
  f: { municipio?: string; mes?: string },
  p: Paginacion
) {
  const v = vPublicoAyudas
  const where = and(
    f.municipio !== undefined ? eq(v.municipio, f.municipio) : undefined,
    f.mes !== undefined ? eq(v.mes, f.mes) : undefined
  )
  const [datos, total] = await Promise.all([
    getDb(env)
      .select({
        municipio: v.municipio,
        programa: v.programa,
        entidad: v.entidad,
        tipo_entidad: v.tipoEntidad,
        estado: v.estado,
        mes: v.mes,
        beneficiarios: v.beneficiarios,
        monto: v.monto
      })
      .from(v)
      .where(where)
      .orderBy(v.municipio, v.mes, v.programa, v.entidad, v.estado)
      .limit(p.porPagina)
      .offset(desde(p)),
    contar(env, v, where)
  ])
  return { datos, total }
}

export async function listarContratosAgregados(
  env: Env,
  f: { municipio?: string },
  p: Paginacion
) {
  const v = vPublicoContratos
  const where = f.municipio !== undefined ? eq(v.municipio, f.municipio) : undefined
  const [datos, total] = await Promise.all([
    getDb(env)
      .select({
        municipio: v.municipio,
        entidad: v.entidad,
        tipo_entidad: v.tipoEntidad,
        tipo_contrato: v.tipoContrato,
        contratos: v.contratos,
        valor: v.valor,
        pagado: v.pagado,
        con_alertas: v.conAlertas
      })
      .from(v)
      .where(where)
      .orderBy(v.municipio, v.entidad, v.tipoContrato)
      .limit(p.porPagina)
      .offset(desde(p)),
    contar(env, v, where)
  ])
  return { datos, total }
}

export async function listarProgramas(env: Env, p: Paginacion) {
  const [datos, total] = await Promise.all([
    getDb(env)
      .select({
        id: programas.id,
        nombre: programas.nombre,
        entidad_id: programas.entidadId,
        operador_id: programas.operadorId,
        municipio: programas.municipio,
        tipo_apoyo: programas.tipoApoyo,
        poblacion: programas.poblacion,
        incluye_informales: programas.incluyeInformales,
        monto_anunciado: programas.montoAnunciado,
        norma: programas.norma,
        fecha_inicio: programas.fechaInicio,
        fecha_fin: programas.fechaFin,
        fuente_id: programas.fuenteId,
        url_referencia: programas.urlReferencia
      })
      .from(programas)
      .orderBy(programas.id)
      .limit(p.porPagina)
      .offset(desde(p)),
    contar(env, programas, undefined)
  ])
  return { datos, total }
}

export async function listarEntidades(env: Env, p: Paginacion) {
  const [datos, total] = await Promise.all([
    getDb(env)
      .select({
        id: entidades.id,
        nombre: entidades.nombre,
        tipo: entidades.tipo,
        nit: entidades.nit,
        municipio: entidades.municipio,
        departamento: entidades.departamento,
        orden: entidades.orden
      })
      .from(entidades)
      .orderBy(entidades.id)
      .limit(p.porPagina)
      .offset(desde(p)),
    contar(env, entidades, undefined)
  ])
  return { datos, total }
}

export async function listarFuentes(env: Env, p: Paginacion) {
  const [datos, total] = await Promise.all([
    getDb(env)
      .select({
        id: fuentes.id,
        nombre: fuentes.nombre,
        tipo: fuentes.tipo,
        url: fuentes.url,
        fecha_corte: fuentes.fechaCorte,
        descargada_en: fuentes.descargadaEn,
        sha256: fuentes.sha256
      })
      .from(fuentes)
      .orderBy(fuentes.id)
      .limit(p.porPagina)
      .offset(desde(p)),
    contar(env, fuentes, undefined)
  ])
  return { datos, total }
}

/** Solo alertas de contratos sin ayuda ligada: las de ayudas pueden apuntar a una persona. */
export async function listarAlertasContratos(
  env: Env,
  f: { estado?: string; severidad?: string; tipo?: string },
  p: Paginacion
) {
  const where = and(
    ...alertaPublica(),
    f.estado !== undefined ? eq(alertas.estado, f.estado) : undefined,
    f.severidad !== undefined ? eq(alertas.severidad, f.severidad) : undefined,
    f.tipo !== undefined ? eq(alertas.tipo, f.tipo) : undefined
  )
  const [datos, total] = await Promise.all([
    getDb(env)
      .select(columnasAlerta)
      .from(alertas)
      .where(where)
      .orderBy(alertas.id)
      .limit(p.porPagina)
      .offset(desde(p)),
    contar(env, alertas, where)
  ])
  return { datos, total }
}

/**
 * Indicadores agregados, calculados solo con las vistas públicas: las celdas de ayudas con menos
 * de 5 beneficiarios ya no están en `v_publico_ayudas`, así que los totales las excluyen.
 */
export async function indicadoresPublicos(env: Env) {
  const db = getDb(env)
  const va = vPublicoAyudas
  const vc = vPublicoContratos
  const [ayudasT, contratosT, ayudasM, contratosM] = await Promise.all([
    db
      .select({
        beneficiarios: sql<number>`COALESCE(SUM(${va.beneficiarios}), 0)`,
        monto: sql<number>`COALESCE(SUM(${va.monto}), 0)`
      })
      .from(va),
    db
      .select({
        total: sql<number>`COALESCE(SUM(${vc.contratos}), 0)`,
        valor: sql<number>`COALESCE(SUM(${vc.valor}), 0)`,
        pagado: sql<number>`COALESCE(SUM(${vc.pagado}), 0)`,
        con_alertas: sql<number>`COALESCE(SUM(${vc.conAlertas}), 0)`
      })
      .from(vc),
    db
      .select({
        municipio: va.municipio,
        beneficiarios: sql<number>`SUM(${va.beneficiarios})`,
        monto: sql<number>`COALESCE(SUM(${va.monto}), 0)`
      })
      .from(va)
      .groupBy(va.municipio),
    db
      .select({
        municipio: vc.municipio,
        total: sql<number>`SUM(${vc.contratos})`,
        valor: sql<number>`COALESCE(SUM(${vc.valor}), 0)`
      })
      .from(vc)
      .groupBy(vc.municipio)
  ])
  return {
    ayudas: ayudasT[0] ?? { beneficiarios: 0, monto: 0 },
    contratos: contratosT[0] ?? { total: 0, valor: 0, pagado: 0, con_alertas: 0 },
    ayudasPorMunicipio: ayudasM,
    contratosPorMunicipio: contratosM
  }
}

/** Conteo de alertas abiertas de contratos por tipo y severidad. Nunca filas individuales. */
export async function conteoAlertasPublicas(env: Env) {
  return getDb(env)
    .select({ tipo: alertas.tipo, severidad: alertas.severidad, total: count() })
    .from(alertas)
    .where(and(...alertaPublica(), eq(alertas.estado, 'abierta')))
    .groupBy(alertas.tipo, alertas.severidad)
    .orderBy(alertas.tipo, alertas.severidad)
}

// ------------------------------------------------------------ rutas internas: beneficiarios
//
// Bóveda interna (scope `interno`). `nombre_normalizado` y `telefono_hash` se leen solo para el
// cruce de duplicados y nunca se devuelven al cliente.

export type PerfilBeneficiario = {
  idProtegido: string
  nombreNormalizado: string | null
  municipio: string
  telefonoHash: string | null
}

const columnasPerfil = {
  idProtegido: beneficiarios.idProtegido,
  nombreNormalizado: beneficiarios.nombreNormalizado,
  municipio: beneficiarios.municipio,
  telefonoHash: beneficiarios.telefonoHash
}

/**
 * Crea el beneficiario o, si ya existe, actualiza `nombre_normalizado` y `municipio` (siempre
 * vienen) y, solo si vienen, `comuna` y `telefono_hash`. Devuelve el perfil guardado.
 */
export async function guardarBeneficiario(
  env: Env,
  b: PerfilBeneficiario & { comuna: string | null; telefonoCifrado?: string | null; fechaExpedicionHash?: string | null }
): Promise<{ creado: boolean; perfil: PerfilBeneficiario }> {
  const db = getDb(env)
  const insertado = await db
    .insert(beneficiarios)
    .values(b)
    .onConflictDoNothing({ target: beneficiarios.idProtegido })
    .returning(columnasPerfil)
  if (insertado[0]) return { creado: true, perfil: insertado[0] }

  const cambios: Partial<typeof beneficiarios.$inferInsert> = {
    nombreNormalizado: b.nombreNormalizado,
    municipio: b.municipio
  }
  if (b.comuna !== null) cambios.comuna = b.comuna
  if (b.telefonoHash !== null) cambios.telefonoHash = b.telefonoHash
  if (b.telefonoCifrado) cambios.telefonoCifrado = b.telefonoCifrado
  if (b.fechaExpedicionHash) cambios.fechaExpedicionHash = b.fechaExpedicionHash
  const actualizado = await db
    .update(beneficiarios)
    .set(cambios)
    .where(eq(beneficiarios.idProtegido, b.idProtegido))
    .returning(columnasPerfil)
  if (!actualizado[0]) throw new Error('guardarBeneficiario: la fila desapareció entre insert y update')
  return { creado: false, perfil: actualizado[0] }
}

/**
 * Beneficiarios con los que comparar: los del mismo municipio y los del mismo teléfono en
 * cualquier municipio. Dos consultas por índice (`ix_benef_municipio`, `ix_benef_telefono`).
 */
export async function vecinosParaDuplicado(env: Env, p: PerfilBeneficiario): Promise<PerfilBeneficiario[]> {
  const db = getDb(env)
  const mismoMunicipio = db
    .select(columnasPerfil)
    .from(beneficiarios)
    .where(and(eq(beneficiarios.municipio, p.municipio), ne(beneficiarios.idProtegido, p.idProtegido)))
  if (!p.telefonoHash) return await mismoMunicipio
  const [porMunicipio, porTelefono] = await db.batch([
    mismoMunicipio,
    db
      .select(columnasPerfil)
      .from(beneficiarios)
      .where(
        and(eq(beneficiarios.telefonoHash, p.telefonoHash), ne(beneficiarios.idProtegido, p.idProtegido))
      )
  ])
  const vistos = new Map(porMunicipio.map((r) => [r.idProtegido, r]))
  for (const r of porTelefono) vistos.set(r.idProtegido, r)
  return [...vistos.values()]
}

const delBeneficiario = (id: string) =>
  or(eq(posiblesDuplicados.idProtegidoA, id), eq(posiblesDuplicados.idProtegidoB, id))

/**
 * Registra pares `pendiente` (a < b). Omite los pares que ya existen en cualquier orden, y el
 * índice único `ux_dup_par` cubre una carrera entre dos registros simultáneos.
 */
export async function registrarPosiblesDuplicados(
  env: Env,
  id: string,
  candidatos: { idProtegido: string; metodo: string; score: number }[]
): Promise<void> {
  if (candidatos.length === 0) return
  const db = getDb(env)
  const existentes = await db
    .select({ a: posiblesDuplicados.idProtegidoA, b: posiblesDuplicados.idProtegidoB })
    .from(posiblesDuplicados)
    .where(delBeneficiario(id))
  const yaEstan = new Set(existentes.map((r) => (r.a === id ? r.b : r.a)))
  const nuevos = candidatos
    .filter((c) => !yaEstan.has(c.idProtegido))
    .map((c) => {
      const [a, b] = id < c.idProtegido ? [id, c.idProtegido] : [c.idProtegido, id]
      return { idProtegidoA: a, idProtegidoB: b, metodo: c.metodo, score: c.score, estado: 'pendiente' }
    })
  // Lotes chicos: D1 admite como máximo 100 parámetros por sentencia (5 columnas por fila).
  for (let i = 0; i < nuevos.length; i += 15) {
    await db.insert(posiblesDuplicados).values(nuevos.slice(i, i + 15)).onConflictDoNothing()
  }
}

const duplicadosPendientesDe = (env: Env, id: string) =>
  getDb(env)
    .select({ n: count() })
    .from(posiblesDuplicados)
    .where(and(delBeneficiario(id), eq(posiblesDuplicados.estado, 'pendiente')))

export async function contarDuplicadosPendientes(env: Env, id: string): Promise<number> {
  return (await duplicadosPendientesDe(env, id))[0]?.n ?? 0
}

/** Municipio y comuna del beneficiario, o null si no existe. Sin nombre ni teléfono. */
export async function obtenerBeneficiario(env: Env, id: string) {
  const rows = await getDb(env)
    .select({ municipio: beneficiarios.municipio, comuna: beneficiarios.comuna })
    .from(beneficiarios)
    .where(eq(beneficiarios.idProtegido, id))
    .limit(1)
  return rows[0] ?? null
}

/** Ayudas, confirmaciones, alertas y duplicados pendientes de un beneficiario, en un solo batch. */
export async function datosSemaforo(env: Env, id: string) {
  const db = getDb(env)
  const [lista, confs, alerts, dups] = await db.batch([
    db
      .select({
        id: ayudas.id,
        entidad_id: ayudas.entidadId,
        programa_id: ayudas.programaId,
        monto: ayudas.monto,
        fecha: ayudas.fecha,
        estado: ayudas.estado
      })
      .from(ayudas)
      .where(eq(ayudas.idProtegido, id))
      .orderBy(desc(ayudas.fecha), ayudas.id),
    db
      .select({
        id: confirmaciones.id,
        ayudaId: confirmaciones.ayudaId,
        respuesta: confirmaciones.respuesta,
        fecha: confirmaciones.fecha
      })
      .from(confirmaciones)
      .innerJoin(ayudas, eq(confirmaciones.ayudaId, ayudas.id))
      .where(eq(ayudas.idProtegido, id)),
    db
      .select({ severidad: alertas.severidad, estado: alertas.estado })
      .from(alertas)
      .innerJoin(ayudas, eq(alertas.ayudaId, ayudas.id))
      .where(eq(ayudas.idProtegido, id)),
    duplicadosPendientesDe(env, id)
  ])
  return { ayudas: lista, confirmaciones: confs, alertas: alerts, duplicadosPendientes: dups[0]?.n ?? 0 }
}

// ------------------------------------------------------------ rutas internas: entregas

/** true si existen la entidad y, cuando vienen, el programa y el beneficiario. */
export async function referenciasEntregaValidas(
  env: Env,
  r: { entidadId: string; programaId?: string; idProtegido?: string }
): Promise<boolean> {
  const db = getDb(env)
  const [ent, prog, benef] = await db.batch([
    db.select({ id: entidades.id }).from(entidades).where(eq(entidades.id, r.entidadId)).limit(1),
    db.select({ id: programas.id }).from(programas).where(eq(programas.id, r.programaId ?? '')).limit(1),
    db
      .select({ id: beneficiarios.idProtegido })
      .from(beneficiarios)
      .where(eq(beneficiarios.idProtegido, r.idProtegido ?? ''))
      .limit(1)
  ])
  return (
    ent.length > 0 &&
    (r.programaId === undefined || prog.length > 0) &&
    (r.idProtegido === undefined || benef.length > 0)
  )
}

export async function insertarAyuda(env: Env, a: typeof ayudas.$inferInsert): Promise<void> {
  await getDb(env).insert(ayudas).values(a)
}

// ------------------------------------------------------------ alertas (generación)

/** Contrato, pagos y categorías de documentos para evaluar reglas; null si no existe. */
export async function datosAlertaContrato(env: Env, id: string) {
  const db = getDb(env)
  const [contrato, listaPagos, docs] = await db.batch([
    db
      .select({
        idContrato: contratos.idContrato,
        valor: contratos.valor,
        valorPagado: contratos.valorPagado,
        valorTablero: contratos.valorTablero
      })
      .from(contratos)
      .where(eq(contratos.idContrato, id))
      .limit(1),
    db
      .select({ valorAPagar: pagos.valorAPagar, pagoConfirmado: pagos.pagoConfirmado })
      .from(pagos)
      .where(eq(pagos.contratoId, id)),
    db.select({ categoria: documentos.categoria }).from(documentos).where(eq(documentos.contratoId, id))
  ])
  if (!contrato[0]) return null
  return { contrato: contrato[0], pagos: listaPagos, documentos: docs }
}

/** Ayuda (id y monto) y sus confirmaciones; null si no existe. */
export async function datosAlertaAyuda(env: Env, id: string) {
  const db = getDb(env)
  const [ayuda, confs] = await db.batch([
    db.select({ id: ayudas.id, monto: ayudas.monto }).from(ayudas).where(eq(ayudas.id, id)).limit(1),
    db
      .select({
        id: confirmaciones.id,
        respuesta: confirmaciones.respuesta,
        montoReportado: confirmaciones.montoReportado,
        fecha: confirmaciones.fecha
      })
      .from(confirmaciones)
      .where(eq(confirmaciones.ayudaId, id))
  ])
  if (!ayuda[0]) return null
  return { ayuda: ayuda[0], confirmaciones: confs }
}

/**
 * Inserta cada alerta salvo que ya haya una abierta (ni `resuelta` ni `descartada`) con el mismo
 * (contrato_id, ayuda_id, tipo). Cada INSERT … WHERE NOT EXISTS es una sola sentencia, así que
 * dos evaluaciones simultáneas no duplican. Devuelve cuántas se insertaron.
 */
export async function insertarAlertasNuevas(env: Env, nuevas: NuevaAlerta[]): Promise<number> {
  if (nuevas.length === 0) return 0
  // SQL nativo de D1: el batch de Drizzle no admite `db.run(sql…)`.
  const stmt = env.DB.prepare(
    `INSERT INTO alertas (contrato_id, ayuda_id, tipo, severidad, estado, detalle)
     SELECT ?1, ?2, ?3, ?4, 'abierta', ?5
     WHERE NOT EXISTS (
       SELECT 1 FROM alertas
       WHERE contrato_id IS ?1 AND ayuda_id IS ?2 AND tipo = ?3
         AND estado NOT IN ('resuelta', 'descartada')
     )`
  )
  const resultados = await env.DB.batch(
    nuevas.map((a) => stmt.bind(a.contratoId, a.ayudaId, a.tipo, a.severidad, a.detalle))
  )
  return resultados.reduce((n, r) => n + (r.meta.changes ?? 0), 0)
}

// ------------------------------------------------------------ reportes ciudadanos y WhatsApp
//
// `reportes_ciudadanos.texto` solo se escribe: ninguna consulta de /v1 o /public lo lee.

/** true si existen el programa y la ayuda que vengan. */
export async function referenciasReporteValidas(
  env: Env,
  r: { programaId?: string; ayudaId?: string }
): Promise<boolean> {
  const db = getDb(env)
  const [prog, ayuda] = await db.batch([
    db.select({ id: programas.id }).from(programas).where(eq(programas.id, r.programaId ?? '')).limit(1),
    db.select({ id: ayudas.id }).from(ayudas).where(eq(ayudas.id, r.ayudaId ?? '')).limit(1)
  ])
  return (r.programaId === undefined || prog.length > 0) && (r.ayudaId === undefined || ayuda.length > 0)
}

export async function insertarReporte(
  env: Env,
  r: Omit<typeof reportesCiudadanos.$inferInsert, 'id' | 'estado' | 'creadoEn'>
): Promise<number> {
  const rows = await getDb(env)
    .insert(reportesCiudadanos)
    .values(r)
    .returning({ id: reportesCiudadanos.id })
  return rows[0]!.id
}

/**
 * Ayuda a confirmar para un teléfono: la más reciente (`fecha`, luego `rowid`) en estado
 * `reportada` o `confirmada` del único beneficiario con ese `telefono_hash`. Si ningún
 * beneficiario o más de uno comparten el teléfono, null: no se adivina de quién es la respuesta.
 */
export async function ayudaParaConfirmar(env: Env, telefonoHash: string): Promise<string | null> {
  const db = getDb(env)
  const benefs = await db
    .select({ id: beneficiarios.idProtegido })
    .from(beneficiarios)
    .where(eq(beneficiarios.telefonoHash, telefonoHash))
    .limit(2)
  if (benefs.length !== 1) return null
  const rows = await db
    .select({ id: ayudas.id })
    .from(ayudas)
    .where(and(eq(ayudas.idProtegido, benefs[0]!.id), inArray(ayudas.estado, ['reportada', 'confirmada'])))
    .orderBy(desc(ayudas.fecha), desc(sql`rowid`))
    .limit(1)
  return rows[0]?.id ?? null
}

export async function insertarConfirmacion(
  env: Env,
  c: Omit<typeof confirmaciones.$inferInsert, 'id'>
): Promise<void> {
  await getDb(env).insert(confirmaciones).values(c)
}
