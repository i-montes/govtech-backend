import { and, asc, eq, gt, isNull, ne, sql } from 'drizzle-orm'
import { getDb } from './client.ts'
import {
  codigosAcceso,
  dispositivos,
  entidades,
  jornadaOperadores,
  jornadas,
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

/** Solicitudes de código del usuario desde `desde` (límite por usuario). */
export async function contarCodigosDesde(env: EnvDb, usuarioId: string, desde: string): Promise<number> {
  const rows = await getDb(env as Env)
    .select({ n: sql<number>`count(*)` })
    .from(codigosAcceso)
    .where(and(eq(codigosAcceso.usuarioId, usuarioId), gt(codigosAcceso.creadoEn, desde)))
  return Number(rows[0]?.n ?? 0)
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

/** Jornada de la fecha (AAAA-MM-DD, hora de Colombia) asignada al usuario, con punto y tipo de apoyo. */
export async function obtenerJornadaDelUsuario(env: EnvDb, usuarioId: string, fecha: string) {
  const rows = await getDb(env as Env)
    .select({
      id: jornadas.id,
      fecha: jornadas.fecha,
      horaInicio: jornadas.horaInicio,
      horaFin: jornadas.horaFin,
      cantidadPorPersona: jornadas.cantidadPorPersona,
      cupo: jornadas.cupo,
      topeAmarillos: jornadas.topeAmarillos,
      compatibilidadVersion: jornadas.compatibilidadVersion,
      claveLista: jornadas.claveLista,
      estado: jornadas.estado,
      puntoNombre: puntos.nombre,
      puntoMunicipio: puntos.municipio,
      apoyoNombre: tiposApoyo.nombre,
      apoyoUnidad: tiposApoyo.unidad
    })
    .from(jornadaOperadores)
    .innerJoin(jornadas, eq(jornadaOperadores.jornadaId, jornadas.id))
    .innerJoin(puntos, eq(jornadas.puntoId, puntos.id))
    .innerJoin(tiposApoyo, eq(jornadas.tipoApoyoId, tiposApoyo.id))
    .where(and(eq(jornadaOperadores.usuarioId, usuarioId), eq(jornadas.fecha, fecha)))
    .limit(1)
  return rows[0] ?? null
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
