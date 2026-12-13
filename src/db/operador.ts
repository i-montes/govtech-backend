import { and, asc, eq, gt, inArray, isNull, ne, sql } from 'drizzle-orm'
import { getDb } from './client.ts'
import {
  codigosAcceso,
  compatibilidadReglas,
  compatibilidadVersiones,
  dispositivos,
  entidades,
  entregasJornada,
  jornadaOperadores,
  jornadas,
  listaJornada,
  puntos,
  sesiones,
  tiposApoyo,
  usuarios
} from './schema.ts'

type EnvDb = Pick<Env, 'DB'>

/** Usuario por documento_hash: una sola lectura, exista o no. */
export async function obtenerUsuarioPorDocumento(env: EnvDb, documentoHash: string) {
  const rows = await getDb(env as Env)
    .select()
    .from(usuarios)
    .where(eq(usuarios.documentoHash, documentoHash))
    .limit(1)
  return rows[0] ?? null
}

export async function obtenerUsuario(env: EnvDb, id: string) {
  const rows = await getDb(env as Env).select().from(usuarios).where(eq(usuarios.id, id)).limit(1)
  return rows[0] ?? null
}

/** Invalida los códigos vigentes del usuario y crea el nuevo, en un solo batch. */
export async function crearCodigoAcceso(
  env: EnvDb,
  c: { id: string; usuarioId: string; codigoHash: string; expiraEn: string; creadoEn: string; origen: string | null }
): Promise<void> {
  const db = getDb(env as Env)
  await db.batch([
    db
      .update(codigosAcceso)
      .set({ usadoEn: c.creadoEn })
      .where(and(eq(codigosAcceso.usuarioId, c.usuarioId), isNull(codigosAcceso.usadoEn))),
    db.insert(codigosAcceso).values(c)
  ])
}

export async function obtenerCodigoAcceso(env: EnvDb, id: string) {
  const rows = await getDb(env as Env).select().from(codigosAcceso).where(eq(codigosAcceso.id, id)).limit(1)
  return rows[0] ?? null
}

/**
 * Suma un intento fallido sin pasar de 3, esté el código vigente, usado, invalidado o vencido: así
 * un código usado o vencido gasta intentos igual que uno incorrecto. Devuelve los intentos tras el
 * cambio, o null si ya estaba en 3 (o no existe).
 */
export async function registrarIntentoFallido(env: EnvDb, id: string): Promise<number | null> {
  const rows = await getDb(env as Env)
    .update(codigosAcceso)
    .set({ intentos: sql`${codigosAcceso.intentos} + 1` })
    .where(and(eq(codigosAcceso.id, id), sql`${codigosAcceso.intentos} < 3`))
    .returning({ intentos: codigosAcceso.intentos })
  return rows[0]?.intentos ?? null
}

/**
 * `contadores_solicitud` (R10): SQL a mano para poder probar exactamente la misma sentencia contra
 * `node:sqlite`. Las fechas son ISO de `toISOString`, así que comparar texto es comparar instantes.
 */
/** ?1 = id, ?2 = expira_en (emisión + 24 h). Si ya existe, no la toca. */
export const SQL_ANCLAR_CONTADOR =
  'INSERT INTO contadores_solicitud (id, intentos, expira_en) VALUES (?1, 0, ?2) ON CONFLICT (id) DO NOTHING'

/**
 * ?1 = id, ?2 = expira_en de un contador nuevo (ahora + 24 h), ?3 = ahora. Una sola sentencia
 * atómica: sin fila, o con la fila vencida (`expira_en <= ahora`), queda en 1 con 24 h nuevas;
 * vigente, suma 1 sin pasar de 3 y conserva su vencimiento absoluto. Devuelve los intentos tras el
 * cambio. En el SET, las columnas sin calificar valen lo que tenía la fila antes del UPDATE.
 */
export const SQL_FALLO_CONTADOR = `INSERT INTO contadores_solicitud (id, intentos, expira_en) VALUES (?1, 1, ?2)
ON CONFLICT (id) DO UPDATE SET
  intentos = CASE WHEN expira_en <= ?3 THEN 1 ELSE min(intentos + 1, 3) END,
  expira_en = CASE WHEN expira_en <= ?3 THEN excluded.expira_en ELSE expira_en END
RETURNING intentos`

/** ?1 = ahora. Borrar una fila vencida no cambia nada: vencida y ausente se comportan igual. */
export const SQL_PURGAR_CONTADORES = 'DELETE FROM contadores_solicitud WHERE expira_en <= ?1'

export async function anclarContadorSolicitud(env: EnvDb, id: string, expiraEn: string): Promise<void> {
  await env.DB.prepare(SQL_ANCLAR_CONTADOR).bind(id, expiraEn).run()
}

export async function sumarFalloContador(env: EnvDb, id: string, expiraNueva: string, ahora: string): Promise<number> {
  const fila = await env.DB.prepare(SQL_FALLO_CONTADOR).bind(id, expiraNueva, ahora).first<{ intentos: number }>()
  if (!fila) throw new Error('contador de solicitud sin RETURNING')
  return Number(fila.intentos)
}

export async function purgarContadoresVencidos(env: EnvDb, ahora: string): Promise<void> {
  await env.DB.prepare(SQL_PURGAR_CONTADORES).bind(ahora).run()
}

/** Consumo atómico: true solo para quien lo marca como usado primero. */
export async function consumirCodigoAcceso(env: EnvDb, id: string, ahora: string): Promise<boolean> {
  const rows = await getDb(env as Env)
    .update(codigosAcceso)
    .set({ usadoEn: ahora })
    .where(
      and(
        eq(codigosAcceso.id, id),
        isNull(codigosAcceso.usadoEn),
        gt(codigosAcceso.expiraEn, ahora),
        sql`${codigosAcceso.intentos} < 3`
      )
    )
    .returning({ id: codigosAcceso.id })
  return rows.length > 0
}

/**
 * Códigos del usuario creados después de `desde`: en total y desde `origen` (hash de la IP
 * agrupada). Una sola consulta para los dos límites por hora.
 */
export async function contarCodigosRecientes(
  env: EnvDb,
  usuarioId: string,
  origen: string,
  desde: string
): Promise<{ total: number; desdeOrigen: number }> {
  const rows = await getDb(env as Env)
    .select({
      total: sql<number>`count(*)`,
      desdeOrigen: sql<number>`coalesce(sum(case when ${codigosAcceso.origen} = ${origen} then 1 else 0 end), 0)`
    })
    .from(codigosAcceso)
    .where(and(eq(codigosAcceso.usuarioId, usuarioId), gt(codigosAcceso.creadoEn, desde)))
  return { total: Number(rows[0]?.total ?? 0), desdeOrigen: Number(rows[0]?.desdeOrigen ?? 0) }
}

/** Usuario con el nombre de su organización (`usuarios.entidad_id`). */
export async function obtenerUsuarioConEntidad(env: EnvDb, id: string) {
  const rows = await getDb(env as Env)
    .select({
      id: usuarios.id,
      rol: usuarios.rol,
      nombre: usuarios.nombre,
      estado: usuarios.estado,
      bloqueadoHasta: usuarios.bloqueadoHasta,
      entidad: entidades.nombre
    })
    .from(usuarios)
    .leftJoin(entidades, eq(usuarios.entidadId, entidades.id))
    .where(eq(usuarios.id, id))
    .limit(1)
  return rows[0] ?? null
}

/** Dispositivo del usuario por huella, en cualquier estado. */
export async function obtenerDispositivo(env: EnvDb, usuarioId: string, huellaHash: string) {
  const rows = await getDb(env as Env)
    .select({ id: dispositivos.id, estado: dispositivos.estado })
    .from(dispositivos)
    .where(and(eq(dispositivos.usuarioId, usuarioId), eq(dispositivos.huellaHash, huellaHash)))
    .limit(1)
  return rows[0] ?? null
}

/** Registra un dispositivo `pendiente`; si ya existía (UNIQUE usuario+huella) no lo toca. */
export async function insertarDispositivoPendiente(
  env: EnvDb,
  d: { id: string; usuarioId: string; huellaHash: string; creadoEn: string }
): Promise<void> {
  await getDb(env as Env)
    .insert(dispositivos)
    .values({ ...d, estado: 'pendiente' })
    .onConflictDoNothing()
}

/**
 * Jornadas de la fecha (AAAA-MM-DD, hora de Colombia) asignadas al usuario, sin las `cerrada`,
 * por `hora_inicio`. Solo lo necesario para elegir la jornada de la sesión: sin `clave_lista`.
 */
export async function listarJornadasDelDia(env: EnvDb, usuarioId: string, fecha: string) {
  return getDb(env as Env)
    .select({
      id: jornadas.id,
      fecha: jornadas.fecha,
      horaInicio: jornadas.horaInicio,
      horaFin: jornadas.horaFin,
      estado: jornadas.estado
    })
    .from(jornadaOperadores)
    .innerJoin(jornadas, eq(jornadaOperadores.jornadaId, jornadas.id))
    .where(
      and(
        eq(jornadaOperadores.usuarioId, usuarioId),
        eq(jornadas.fecha, fecha),
        ne(jornadas.estado, 'cerrada')
      )
    )
    .orderBy(asc(jornadas.horaInicio))
}

export async function obtenerDispositivoAprobado(env: EnvDb, usuarioId: string, huellaHash: string) {
  const rows = await getDb(env as Env)
    .select()
    .from(dispositivos)
    .where(
      and(
        eq(dispositivos.usuarioId, usuarioId),
        eq(dispositivos.huellaHash, huellaHash),
        eq(dispositivos.estado, 'aprobado')
      )
    )
    .limit(1)
  return rows[0] ?? null
}

export async function insertarSesion(
  env: EnvDb,
  s: {
    id: string
    usuarioId: string
    dispositivoId: string
    jornadaId: string | null
    hash: string
    expiraEn: string
    creadoEn: string
  }
): Promise<void> {
  await getDb(env as Env).insert(sesiones).values(s)
}

/** Sesión con el estado del usuario y del dispositivo, para validar cada petición. */
export async function obtenerSesionVigente(env: EnvDb, id: string) {
  const rows = await getDb(env as Env)
    .select({
      id: sesiones.id,
      usuarioId: sesiones.usuarioId,
      dispositivoId: sesiones.dispositivoId,
      jornadaId: sesiones.jornadaId,
      hash: sesiones.hash,
      expiraEn: sesiones.expiraEn,
      revocadaEn: sesiones.revocadaEn,
      usuarioEstado: usuarios.estado,
      dispositivoEstado: dispositivos.estado
    })
    .from(sesiones)
    .innerJoin(usuarios, eq(sesiones.usuarioId, usuarios.id))
    .innerJoin(dispositivos, eq(sesiones.dispositivoId, dispositivos.id))
    .where(eq(sesiones.id, id))
    .limit(1)
  return rows[0] ?? null
}

/** Revoca una sesión. Devuelve false si no existía o ya estaba revocada. */
export async function revocarSesion(env: EnvDb, id: string, ahora: string): Promise<boolean> {
  const rows = await getDb(env as Env)
    .update(sesiones)
    .set({ revocadaEn: ahora })
    .where(and(eq(sesiones.id, id), isNull(sesiones.revocadaEn)))
    .returning({ id: sesiones.id })
  return rows.length > 0
}

/** Revoca todas las sesiones vigentes del usuario y devuelve sus ids (para marcar la caché de KV). */
export async function revocarSesionesDeUsuario(env: EnvDb, usuarioId: string, ahora: string): Promise<string[]> {
  const rows = await getDb(env as Env)
    .update(sesiones)
    .set({ revocadaEn: ahora })
    .where(and(eq(sesiones.usuarioId, usuarioId), isNull(sesiones.revocadaEn)))
    .returning({ id: sesiones.id })
  return rows.map((r) => r.id)
}

/** Marca `revocada_en` en las sesiones vigentes de la lista (las ya revocadas conservan su fecha). */
export async function revocarSesionesPorId(env: EnvDb, ids: string[], ahora: string): Promise<void> {
  if (ids.length === 0) return
  await getDb(env as Env)
    .update(sesiones)
    .set({ revocadaEn: ahora })
    .where(and(inArray(sesiones.id, ids), isNull(sesiones.revocadaEn)))
}

/**
 * Jornada por id (la de `sesiones.jornada_id`), con punto, su entidad y tipo de apoyo. Columnas
 * explícitas y sin `clave_lista`: esa solo sale por `obtenerListaDeJornada`.
 */
export async function obtenerJornadaConDetalle(env: EnvDb, jornadaId: string) {
  const rows = await getDb(env as Env)
    .select({
      id: jornadas.id,
      fecha: jornadas.fecha,
      horaInicio: jornadas.horaInicio,
      horaFin: jornadas.horaFin,
      estado: jornadas.estado,
      cantidadPorPersona: jornadas.cantidadPorPersona,
      topeAmarillos: jornadas.topeAmarillos,
      compatibilidadVersion: jornadas.compatibilidadVersion,
      puntoNombre: puntos.nombre,
      puntoMunicipio: puntos.municipio,
      puntoEntidad: entidades.nombre,
      apoyoNombre: tiposApoyo.nombre,
      apoyoUnidad: tiposApoyo.unidad
    })
    .from(jornadas)
    .innerJoin(puntos, eq(jornadas.puntoId, puntos.id))
    .leftJoin(entidades, eq(puntos.entidadId, entidades.id))
    .innerJoin(tiposApoyo, eq(jornadas.tipoApoyoId, tiposApoyo.id))
    .where(eq(jornadas.id, jornadaId))
    .limit(1)
  return rows[0] ?? null
}

/** Entregas de la jornada de este operador: total y amarillas. */
export async function contarEntregasDelOperador(env: EnvDb, jornadaId: string, usuarioId: string) {
  const rows = await getDb(env as Env)
    .select({
      total: sql<number>`count(*)`,
      amarillos: sql<number>`coalesce(sum(case when ${entregasJornada.color} = 'amarillo' then 1 else 0 end), 0)`
    })
    .from(entregasJornada)
    .where(and(eq(entregasJornada.jornadaId, jornadaId), eq(entregasJornada.usuarioId, usuarioId)))
  return { total: Number(rows[0]?.total ?? 0), amarillos: Number(rows[0]?.amarillos ?? 0) }
}

/**
 * Lista del punto: la `clave_lista` y las entradas enmascaradas. Nunca `id_protegido`: se piden
 * columnas explícitas.
 */
export async function obtenerListaDeJornada(env: EnvDb, jornadaId: string) {
  const db = getDb(env as Env)
  const [j, entradas] = await Promise.all([
    db.select({ claveLista: jornadas.claveLista }).from(jornadas).where(eq(jornadas.id, jornadaId)).limit(1),
    db
      .select({
        clave: listaJornada.clave,
        nombreEnmascarado: listaJornada.nombreEnmascarado,
        documentoEnmascarado: listaJornada.documentoEnmascarado,
        historial: listaJornada.historial
      })
      .from(listaJornada)
      .where(eq(listaJornada.jornadaId, jornadaId))
      .orderBy(asc(listaJornada.clave))
  ])
  return j[0] ? { claveLista: j[0].claveLista, entradas } : null
}

/** Versión de compatibilidad de la jornada, con sus reglas y los apoyos que nombran. */
export async function obtenerCompatibilidadDeJornada(env: EnvDb, jornadaId: string) {
  const db = getDb(env as Env)
  const v = await db
    .select({ version: compatibilidadVersiones.version, huella: compatibilidadVersiones.huella })
    .from(jornadas)
    .innerJoin(compatibilidadVersiones, eq(jornadas.compatibilidadVersion, compatibilidadVersiones.version))
    .where(eq(jornadas.id, jornadaId))
    .limit(1)
  if (!v[0]) return null
  const reglas = await db
    .select({
      yaRecibio: compatibilidadReglas.yaRecibio,
      vaARecibir: compatibilidadReglas.vaARecibir,
      resultado: compatibilidadReglas.resultado
    })
    .from(compatibilidadReglas)
    .where(eq(compatibilidadReglas.version, v[0].version))
    .orderBy(asc(compatibilidadReglas.yaRecibio), asc(compatibilidadReglas.vaARecibir))
  const ids = [...new Set(reglas.flatMap((r) => [r.yaRecibio, r.vaARecibir]))]
  const apoyos =
    ids.length === 0
      ? []
      : await db
          .select({ id: tiposApoyo.id, nombre: tiposApoyo.nombre })
          .from(tiposApoyo)
          .where(inArray(tiposApoyo.id, ids))
          .orderBy(asc(tiposApoyo.id))
  return { ...v[0], reglas, apoyos }
}

/** Lee la `clave_lista` guardada de una jornada (la que vale, aunque otra llamada la haya creado antes). */
export async function obtenerClaveLista(env: EnvDb, jornadaId: string): Promise<string | null> {
  const rows = await getDb(env as Env)
    .select({ claveLista: jornadas.claveLista })
    .from(jornadas)
    .where(eq(jornadas.id, jornadaId))
    .limit(1)
  return rows[0]?.claveLista ?? null
}

/** Dispositivos por estado, con el nombre y la entidad del usuario. Nunca trae `huella_hash`. */
export async function listarDispositivosPorEstado(env: EnvDb, estado: string) {
  return getDb(env as Env)
    .select({
      id: dispositivos.id,
      estado: dispositivos.estado,
      creadoEn: dispositivos.creadoEn,
      usuarioId: usuarios.id,
      usuarioNombre: usuarios.nombre,
      entidadNombre: entidades.nombre
    })
    .from(dispositivos)
    .innerJoin(usuarios, eq(dispositivos.usuarioId, usuarios.id))
    .leftJoin(entidades, eq(usuarios.entidadId, entidades.id))
    .where(eq(dispositivos.estado, estado))
    .orderBy(asc(dispositivos.creadoEn), asc(dispositivos.id))
}

/** Dispositivo por id (sin la huella). */
export async function obtenerDispositivoPorId(env: EnvDb, id: string) {
  const rows = await getDb(env as Env)
    .select({ id: dispositivos.id, usuarioId: dispositivos.usuarioId, estado: dispositivos.estado })
    .from(dispositivos)
    .where(eq(dispositivos.id, id))
    .limit(1)
  return rows[0] ?? null
}

/** Ids de las sesiones no revocadas del usuario; con `exceptoDispositivoId`, sin las de ese dispositivo. */
export async function idsSesionesVivasDeUsuario(
  env: EnvDb,
  usuarioId: string,
  exceptoDispositivoId?: string
): Promise<string[]> {
  const rows = await getDb(env as Env)
    .select({ id: sesiones.id })
    .from(sesiones)
    .where(
      and(
        eq(sesiones.usuarioId, usuarioId),
        isNull(sesiones.revocadaEn),
        exceptoDispositivoId ? ne(sesiones.dispositivoId, exceptoDispositivoId) : undefined
      )
    )
  return rows.map((r) => r.id)
}

/** Pasa `pendiente` a `rechazado`. Devuelve false si ya no estaba `pendiente`. */
export async function rechazarDispositivoPendiente(env: EnvDb, id: string): Promise<boolean> {
  const rows = await getDb(env as Env)
    .update(dispositivos)
    .set({ estado: 'rechazado' })
    .where(and(eq(dispositivos.id, id), eq(dispositivos.estado, 'pendiente')))
    .returning({ id: dispositivos.id })
  return rows.length > 0
}

/**
 * En un solo batch (atómico en D1): pasa el dispositivo de `pendiente` a `aprobado` y desactiva los
 * demás aprobados del usuario. La segunda sentencia solo actúa si el dispositivo ya está `aprobado`
 * (lo acaba de dejar la primera, o ya lo estaba), así que es idempotente y sirve para reintentar.
 * Devuelve true si esta llamada fue la que lo aprobó.
 */
export async function aprobarDispositivoYDesactivarOtros(
  env: EnvDb,
  d: { id: string; usuarioId: string },
  ahora: string
): Promise<boolean> {
  const db = getDb(env as Env)
  const [aprobado] = await db.batch([
    db
      .update(dispositivos)
      .set({ estado: 'aprobado', aprobadoEn: ahora })
      .where(and(eq(dispositivos.id, d.id), eq(dispositivos.estado, 'pendiente')))
      .returning({ id: dispositivos.id }),
    db
      .update(dispositivos)
      .set({ estado: 'desactivado' })
      .where(
        and(
          eq(dispositivos.usuarioId, d.usuarioId),
          eq(dispositivos.estado, 'aprobado'),
          ne(dispositivos.id, d.id),
          sql`EXISTS (SELECT 1 FROM dispositivos WHERE id = ${d.id} AND estado = 'aprobado')`
        )
      )
  ])
  return aprobado.length > 0
}

/** Pone al usuario en `desactivado`. Devuelve false si no existe. */
export async function desactivarUsuario(env: EnvDb, id: string): Promise<boolean> {
  const rows = await getDb(env as Env)
    .update(usuarios)
    .set({ estado: 'desactivado' })
    .where(eq(usuarios.id, id))
    .returning({ id: usuarios.id })
  return rows.length > 0
}
