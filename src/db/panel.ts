import { and, desc, eq, gt, isNull, sql } from 'drizzle-orm'
import { getDb } from './client.ts'
import { bitacoraAccesos, codigosPanel, entidades, sesionesPanel, usuarios } from './schema.ts'

type EnvDb = Pick<Env, 'DB'>

export type EventoAcceso = 'codigo_solicitado' | 'codigo_fallido' | 'ingreso' | 'bloqueo' | 'cierre'

/** Usuario por correo ya normalizado: una sola lectura, exista o no, sea o no de rol del panel. */
export async function obtenerUsuarioPorCorreo(env: EnvDb, correo: string) {
  const rows = await getDb(env as Env)
    .select({
      id: usuarios.id,
      rol: usuarios.rol,
      nombre: usuarios.nombre,
      entidadId: usuarios.entidadId,
      telefono: usuarios.telefono,
      estado: usuarios.estado,
      bloqueadoHasta: usuarios.bloqueadoHasta,
      esDemo: usuarios.esDemo
    })
    .from(usuarios)
    .where(eq(usuarios.correo, correo))
    .limit(1)
  return rows[0] ?? null
}

/** Usuario por id con su entidad (si tiene), para armar la respuesta de ingreso. */
export async function obtenerUsuarioPanelPorId(env: EnvDb, id: string) {
  const rows = await getDb(env as Env)
    .select({
      id: usuarios.id,
      rol: usuarios.rol,
      nombre: usuarios.nombre,
      estado: usuarios.estado,
      bloqueadoHasta: usuarios.bloqueadoHasta,
      esDemo: usuarios.esDemo,
      entidadId: entidades.id,
      entidadNombre: entidades.nombre,
      entidadNit: entidades.nit
    })
    .from(usuarios)
    .leftJoin(entidades, eq(usuarios.entidadId, entidades.id))
    .where(eq(usuarios.id, id))
    .limit(1)
  return rows[0] ?? null
}

/** Invalida los códigos vigentes del usuario y crea el nuevo, en un solo batch. */
export async function crearCodigoPanel(
  env: EnvDb,
  c: { id: string; usuarioId: string; codigoHash: string; expiraEn: string; creadoEn: string; origen: string | null }
): Promise<void> {
  const db = getDb(env as Env)
  await db.batch([
    db
      .update(codigosPanel)
      .set({ usadoEn: c.creadoEn })
      .where(and(eq(codigosPanel.usuarioId, c.usuarioId), isNull(codigosPanel.usadoEn))),
    db.insert(codigosPanel).values(c)
  ])
}

export async function obtenerCodigoPanel(env: EnvDb, id: string) {
  const rows = await getDb(env as Env).select().from(codigosPanel).where(eq(codigosPanel.id, id)).limit(1)
  return rows[0] ?? null
}

/**
 * Suma un intento fallido sin pasar de 3, esté el código vigente, usado o vencido. Devuelve los
 * intentos tras el cambio, o null si ya estaba en 3 (o no existe).
 */
export async function registrarIntentoFallidoPanel(env: EnvDb, id: string): Promise<number | null> {
  const rows = await getDb(env as Env)
    .update(codigosPanel)
    .set({ intentos: sql`${codigosPanel.intentos} + 1` })
    .where(and(eq(codigosPanel.id, id), sql`${codigosPanel.intentos} < 3`))
    .returning({ intentos: codigosPanel.intentos })
  return rows[0]?.intentos ?? null
}

/** Consumo atómico: true solo para quien lo marca como usado primero. */
export async function consumirCodigoPanel(env: EnvDb, id: string, ahora: string): Promise<boolean> {
  const rows = await getDb(env as Env)
    .update(codigosPanel)
    .set({ usadoEn: ahora })
    .where(
      and(
        eq(codigosPanel.id, id),
        isNull(codigosPanel.usadoEn),
        gt(codigosPanel.expiraEn, ahora),
        sql`${codigosPanel.intentos} < 3`
      )
    )
    .returning({ id: codigosPanel.id })
  return rows.length > 0
}

/** Códigos del usuario creados después de `desde` (límite de 5 por hora). */
export async function contarCodigosPanelDesde(env: EnvDb, usuarioId: string, desde: string): Promise<number> {
  const rows = await getDb(env as Env)
    .select({ total: sql<number>`count(*)` })
    .from(codigosPanel)
    .where(and(eq(codigosPanel.usuarioId, usuarioId), gt(codigosPanel.creadoEn, desde)))
  return Number(rows[0]?.total ?? 0)
}

export async function bloquearUsuario(env: EnvDb, id: string, hasta: string): Promise<void> {
  await getDb(env as Env).update(usuarios).set({ bloqueadoHasta: hasta }).where(eq(usuarios.id, id))
}

export async function insertarSesionPanel(
  env: EnvDb,
  s: { id: string; usuarioId: string; hash: string; expiraEn: string; creadoEn: string }
): Promise<void> {
  await getDb(env as Env).insert(sesionesPanel).values(s)
}

/**
 * Sesión con el estado, rol y entidad del usuario. No filtra: quien la use debe comprobar
 * `revocadaEn`, `expiraEn` y `usuarioEstado` antes de aceptarla.
 */
export async function obtenerSesionPanelVigente(env: EnvDb, id: string) {
  const rows = await getDb(env as Env)
    .select({
      id: sesionesPanel.id,
      usuarioId: sesionesPanel.usuarioId,
      hash: sesionesPanel.hash,
      expiraEn: sesionesPanel.expiraEn,
      revocadaEn: sesionesPanel.revocadaEn,
      usuarioEstado: usuarios.estado,
      rol: usuarios.rol,
      entidadId: usuarios.entidadId,
      esDemo: usuarios.esDemo,
      nombre: usuarios.nombre
    })
    .from(sesionesPanel)
    .innerJoin(usuarios, eq(sesionesPanel.usuarioId, usuarios.id))
    .where(eq(sesionesPanel.id, id))
    .limit(1)
  return rows[0] ?? null
}

/** Revoca una sesión. Devuelve false si no existía o ya estaba revocada. */
export async function revocarSesionPanel(env: EnvDb, id: string, ahora: string): Promise<boolean> {
  const rows = await getDb(env as Env)
    .update(sesionesPanel)
    .set({ revocadaEn: ahora })
    .where(and(eq(sesionesPanel.id, id), isNull(sesionesPanel.revocadaEn)))
    .returning({ id: sesionesPanel.id })
  return rows.length > 0
}

/** Ids de las sesiones del usuario no revocadas y no vencidas (para marcar la KV). */
export async function idsSesionesPanelVivas(env: EnvDb, usuarioId: string, ahora: string): Promise<string[]> {
  const rows = await getDb(env as Env)
    .select({ id: sesionesPanel.id })
    .from(sesionesPanel)
    .where(
      and(
        eq(sesionesPanel.usuarioId, usuarioId),
        isNull(sesionesPanel.revocadaEn),
        gt(sesionesPanel.expiraEn, ahora)
      )
    )
  return rows.map((r) => r.id)
}

export async function registrarAcceso(
  env: EnvDb,
  a: { id: string; usuarioId: string | null; evento: EventoAcceso; origen: string; creadoEn: string }
): Promise<void> {
  await getDb(env as Env).insert(bitacoraAccesos).values(a)
}

/**
 * Eventos del registro de accesos, del más reciente al más antiguo. Con `entidadId` solo los de
 * usuarios de esa entidad; con null, todos. Con `soloDemo`, solo los de usuarios demo. Nunca devuelve `origen` ni correo.
 */
export async function listarBitacora(
  env: EnvDb,
  q: { entidadId: string | null; pagina: number; porPagina: number; soloDemo?: boolean }
): Promise<{ evento: string; usuario: { nombre: string; rol: string } | null; creado_en: string }[]> {
  const base = getDb(env as Env)
    .select({
      evento: bitacoraAccesos.evento,
      nombre: usuarios.nombre,
      rol: usuarios.rol,
      creadoEn: bitacoraAccesos.creadoEn
    })
    .from(bitacoraAccesos)
  // R-P8: con `soloDemo` solo cuentan los eventos de usuarios es_demo = 1 (sin filas de usuario nulo).
  const filtros = [
    ...(q.entidadId === null ? [] : [eq(usuarios.entidadId, q.entidadId)]),
    ...(q.soloDemo ? [eq(usuarios.esDemo, 1)] : [])
  ]
  const rows = await (q.entidadId === null && !q.soloDemo
    ? base.leftJoin(usuarios, eq(bitacoraAccesos.usuarioId, usuarios.id))
    : base.innerJoin(usuarios, eq(bitacoraAccesos.usuarioId, usuarios.id)).where(and(...filtros))
  )
    .orderBy(desc(bitacoraAccesos.creadoEn), desc(bitacoraAccesos.id))
    .limit(q.porPagina)
    .offset((q.pagina - 1) * q.porPagina)
  return rows.map((r) => ({
    evento: r.evento,
    usuario: r.nombre === null || r.rol === null ? null : { nombre: r.nombre, rol: r.rol },
    creado_en: r.creadoEn
  }))
}

/**
 * Crea una cuenta del panel. La usan `asegurarDemo` (cuentas demo) y `POST /admin/panel/cuentas` (cuentas reales). Devuelve true solo si insertó una fila; un
 * conflicto UNIQUE (id, documento_hash, telefono o correo) no la toca y devuelve false.
 */
export async function insertarCuentaPanel(
  env: EnvDb,
  u: {
    id: string
    rol: 'funcionario' | 'veeduria'
    entidadId: string | null
    nombre: string
    correo: string
    telefono: string
    documentoHash: string
    tipoDocumento: 'CC' | 'PPT' | 'PA'
    fechaExpedicionHash: string
    esDemo: 0 | 1
    creadoEn: string
  }
): Promise<boolean> {
  const rows = await getDb(env as Env)
    .insert(usuarios)
    .values({ ...u, estado: 'activo' })
    .onConflictDoNothing()
    .returning({ id: usuarios.id })
  return rows.length > 0
}

/** Si existe la entidad (para el alta de cuentas del panel). */
export async function existeEntidad(env: EnvDb, id: string): Promise<boolean> {
  const rows = await getDb(env as Env).select({ id: entidades.id }).from(entidades).where(eq(entidades.id, id)).limit(1)
  return rows.length > 0
}
