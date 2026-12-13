import { and, eq, gt, isNull, sql } from 'drizzle-orm'
import { getDb } from './client.ts'
import {
  codigosAcceso,
  dispositivos,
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

/** Suma un intento fallido sin pasar de 3. Devuelve los intentos tras el cambio, o null si no aplicaba. */
export async function registrarIntentoFallido(env: EnvDb, id: string, ahora: string): Promise<number | null> {
  const rows = await getDb(env as Env)
    .update(codigosAcceso)
    .set({ intentos: sql`${codigosAcceso.intentos} + 1` })
    .where(
      and(
        eq(codigosAcceso.id, id),
        isNull(codigosAcceso.usadoEn),
        gt(codigosAcceso.expiraEn, ahora),
        sql`${codigosAcceso.intentos} < 3`
      )
    )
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
