import { and, count, eq, gt, isNotNull, isNull, sql, type SQL } from 'drizzle-orm'
import type { SQLiteTable, SQLiteView } from 'drizzle-orm/sqlite-core'
import { getDb } from './client.ts'
import {
  alertas,
  apiConsumidores,
  apiTokens,
  apiVerificaciones,
  contratos,
  documentos,
  entidades,
  fuentes,
  pagos,
  programas,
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
