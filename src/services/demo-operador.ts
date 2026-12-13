import { and, eq, inArray, isNotNull, ne, or, sql } from 'drizzle-orm'
import { getDb } from '../db/client.ts'
import { obtenerClaveLista } from '../db/operador.ts'
import { insertarCuentaPanel } from '../db/panel.ts'
import {
  beneficiarios,
  compatibilidadReglas,
  compatibilidadVersiones,
  dispositivos,
  entidades,
  entregasJornada,
  jornadaOperadores,
  jornadas,
  listaJornada,
  puntos,
  tiposApoyo,
  usuarios
} from '../db/schema.ts'
import { exigirSecreto, hmacHex, randomToken, sha256Hex } from '../lib/crypto.ts'
import { fechaCo } from '../lib/hora-co.ts'
import { idProtegido } from './identity.ts'
import { claveLista, documentoEnmascarado, nombreEnmascarado } from './sesion-token.ts'

const DIA_MS = 24 * 60 * 60 * 1000

export const DISPOSITIVO_DEMO = 'demo-dispositivo-00000000000001'
const ENT_CALI = 'demo_ent_cali'
const ENT_NACION = 'demo_ent_nacion'
const MERCADO = 'demo_ap_mercado'
const KIT = 'demo_ap_kit'
const TRANSFERENCIA = 'demo_ap_transferencia'
const PUNTO = 'demo_punto_centro'
const DISP_DEMO_A = 'demo_disp_a'
const IDS_OPERADORES = ['demo_op_a', 'demo_op_b']
const IDS_PANEL = ['demo_panel_cali', 'demo_panel_veeduria']
const VERSION = 3

type Resultado = 'compatible' | 'incompatible'
export type HistorialDemo = { tipo_apoyo: string; entidad: string; fecha: string }
export type PersonaDemo = {
  n: number
  tipo: 'CC'
  numero: string
  nombre: string
  historial: HistorialDemo[]
}

const CALI = 'Alcaldía de Cali'
const NACION = 'Gobierno nacional'
const T_MERCADO = 'Mercado'
const T_KIT = 'Kit de reposición'
const T_TRANSF = 'Transferencia'

/** Compatibilidad versión 3 (siete reglas; Kit→Transferencia y Transferencia→Kit quedan sin regla). */
const REGLAS: { yaRecibio: string; vaARecibir: string; resultado: Resultado }[] = [
  { yaRecibio: MERCADO, vaARecibir: MERCADO, resultado: 'incompatible' },
  { yaRecibio: MERCADO, vaARecibir: KIT, resultado: 'compatible' },
  { yaRecibio: MERCADO, vaARecibir: TRANSFERENCIA, resultado: 'compatible' },
  { yaRecibio: KIT, vaARecibir: MERCADO, resultado: 'compatible' },
  { yaRecibio: KIT, vaARecibir: KIT, resultado: 'incompatible' },
  { yaRecibio: TRANSFERENCIA, vaARecibir: MERCADO, resultado: 'compatible' },
  { yaRecibio: TRANSFERENCIA, vaARecibir: TRANSFERENCIA, resultado: 'incompatible' }
]

/** Datos fijos de la demo. Función pura de `ahoraMs`: solo las fechas del historial dependen de ella. */
export function datosDemo(ahoraMs: number) {
  const hace = (dias: number) => fechaCo(ahoraMs - dias * DIA_MS)
  const h = (tipo_apoyo: string, entidad: string, dias: number): HistorialDemo => ({
    tipo_apoyo,
    entidad,
    fecha: hace(dias)
  })
  const base: [string, HistorialDemo[]][] = [
    ['Marta Lucía Pérez Rojas', [h(T_MERCADO, NACION, 45)]],
    ['Julián Andrés Gómez Díaz', [h(T_KIT, CALI, 30)]],
    ['Rosa Elena Cuesta Mina', [h(T_TRANSF, NACION, 20)]],
    ['Carlos Alberto Ramírez Soto', []],
    ['Luz Marina Ortiz Vela', [h(T_MERCADO, CALI, 60), h(T_KIT, NACION, 10)]],
    ['Pedro Pablo Salazar Ibarra', []],
    ['Ana Milena Castro Lozano', [h(T_KIT, CALI, 90), h(T_TRANSF, NACION, 15)]],
    ['Diego Fernando Mosquera Paz', []],
    ['Sandra Patricia Rivas Cano', [h(T_MERCADO, NACION, 7)]],
    ['Jorge Iván Valencia Torres', []]
  ]
  const personas: PersonaDemo[] = base.map(([nombre, historial], i) => ({
    n: i + 1,
    tipo: 'CC',
    numero: `20000000${String(i + 1).padStart(2, '0')}`,
    nombre,
    historial
  }))
  return { personas, reglas: REGLAS }
}

type Stmt = { run?: unknown }

/**
 * Crea, si faltan, los datos de ejemplo de la jornada de hoy (hora de Colombia). Idempotente: todo es
 * INSERT … ON CONFLICT DO NOTHING y `creadas` cuenta las filas realmente insertadas. Solo toca filas
 * con id `demo_…` y los `beneficiarios` cuyo `id_protegido` sale de los 10 documentos fijos.
 * Además restaura (R11) el estado `activo` y sin bloqueo de `demo_op_a`/`demo_op_b` y de las
 * cuentas `demo_panel_*`, la entidad `demo_ent_cali` de los operadores (R-P3) y el dispositivo
 * demo de A como `aprobado`, con UPDATE limitados a esos ids.
 * La `clave_lista` se genera una vez, al crear la jornada; después se lee la guardada.
 */
export async function asegurarDemo(
  env: Env,
  ahoraMs: number
): Promise<{ jornadaId: string; creadas: number }> {
  const db = getDb(env)
  const secreto = exigirSecreto(env.HMAC_SECRET)
  const fecha = fechaCo(ahoraMs)
  const jornadaId = `demo_jor_${fecha.replaceAll('-', '')}`
  const ahoraIso = new Date(ahoraMs).toISOString()
  const { personas, reglas } = datosDemo(ahoraMs)

  const operadores = [
    { id: 'demo_op_a', nombre: 'Operador Demo A', numero: '1000000001', exp: '2010-05-14', tel: '+573000004521' },
    { id: 'demo_op_b', nombre: 'Operador Demo B', numero: '1000000002', exp: '2012-08-20', tel: '+573110004521' }
  ]
  const filasOp = await Promise.all(
    operadores.map(async (o) => {
      const documentoHash = await idProtegido(env, 'CC', o.numero)
      return {
        id: o.id,
        rol: 'operador',
        entidadId: ENT_CALI,
        nombre: o.nombre,
        documentoHash,
        tipoDocumento: 'CC',
        fechaExpedicionHash: await hmacHex(secreto, `fexp:${documentoHash}:${o.exp}`),
        telefono: o.tel,
        estado: 'activo',
        esDemo: 1,
        creadoEn: ahoraIso
      }
    })
  )
  const cuentasPanel = await Promise.all(
    [
      { id: 'demo_panel_cali', rol: 'funcionario', entidadId: ENT_CALI, nombre: 'Admin Demo Cali', correo: 'admin.demo@cali.gov.co', tel: '+573000009001', numero: '1000000101', exp: '2011-03-10' },
      { id: 'demo_panel_veeduria', rol: 'veeduria', entidadId: null, nombre: 'Veeduría Demo', correo: 'veeduria.demo@veridia.example', tel: '+573000009002', numero: '1000000102', exp: '2011-03-11' }
    ].map(async (c) => {
      const documentoHash = await idProtegido(env, 'CC', c.numero)
      return {
        id: c.id,
        rol: c.rol as 'funcionario' | 'veeduria',
        entidadId: c.entidadId,
        nombre: c.nombre,
        correo: c.correo,
        telefono: c.tel,
        documentoHash,
        tipoDocumento: 'CC' as const,
        fechaExpedicionHash: await hmacHex(secreto, `fexp:${documentoHash}:${c.exp}`),
        esDemo: 1 as const,
        creadoEn: ahoraIso
      }
    })
  )
  const idsPersonas = await Promise.all(personas.map((p) => idProtegido(env, p.tipo, p.numero)))
  const huella = await sha256Hex(DISPOSITIVO_DEMO)
  const huellaReglas = await sha256Hex(JSON.stringify(reglas))

  // La jornada va primero, sola: si ya existía se usa su clave guardada, no una nueva.
  const insertadas: number[] = []
  const ejecutar = async (sentencias: any[]) => {
    for (let i = 0; i < sentencias.length; i += 50) {
      const lote = sentencias.slice(i, i + 50)
      const res = (await db.batch(lote as [Stmt, ...Stmt[]] as never)) as unknown as unknown[][]
      for (const filas of res) insertadas.push(filas.length)
    }
  }

  await ejecutar([
    db.insert(entidades).values({ id: ENT_CALI, nombre: CALI, tipo: 'alcaldia', nit: '890399011-3', municipio: 'Cali', departamento: 'Valle del Cauca' }).onConflictDoNothing().returning({ id: entidades.id }),
    db.insert(entidades).values({ id: ENT_NACION, nombre: NACION, tipo: 'nacion' }).onConflictDoNothing().returning({ id: entidades.id }),
    db.insert(puntos).values({ id: PUNTO, entidadId: ENT_CALI, nombre: 'Punto Centro', municipio: 'Cali' }).onConflictDoNothing().returning({ id: puntos.id }),
    db.insert(tiposApoyo).values([
      { id: MERCADO, nombre: T_MERCADO, unidad: 'mercado' },
      { id: KIT, nombre: T_KIT, unidad: 'kit' },
      { id: TRANSFERENCIA, nombre: T_TRANSF, unidad: 'pago' }
    ]).onConflictDoNothing().returning({ id: tiposApoyo.id }),
    db.insert(compatibilidadVersiones).values({ version: VERSION, publicadaEn: '2026-12-12T00:00:00.000Z', huella: huellaReglas }).onConflictDoNothing().returning({ v: compatibilidadVersiones.version }),
    db.insert(compatibilidadReglas).values(reglas.map((r) => ({ version: VERSION, ...r }))).onConflictDoNothing().returning({ v: compatibilidadReglas.version }),
    db.insert(beneficiarios).values(idsPersonas.map((id) => ({ idProtegido: id, nombreNormalizado: null, municipio: 'Cali' }))).onConflictDoNothing().returning({ id: beneficiarios.idProtegido }),
    db.insert(usuarios).values(filasOp).onConflictDoNothing().returning({ id: usuarios.id }),
    db.insert(dispositivos).values({ id: DISP_DEMO_A, usuarioId: 'demo_op_a', huellaHash: huella, estado: 'aprobado', creadoEn: ahoraIso, aprobadoEn: ahoraIso }).onConflictDoNothing().returning({ id: dispositivos.id }),
    db.insert(jornadas).values({
      id: jornadaId, puntoId: PUNTO, tipoApoyoId: MERCADO, fecha, horaInicio: '00:00', horaFin: '23:59',
      cantidadPorPersona: 1, cupo: 200, topeAmarillos: 3, compatibilidadVersion: VERSION,
      claveLista: randomToken(32), estado: 'abierta'
    }).onConflictDoNothing().returning({ id: jornadas.id })
  ])

  // Cuentas demo del panel (código 123456, nada se envía). Un conflicto no las toca.
  for (const c of cuentasPanel) insertadas.push((await insertarCuentaPanel(env, c)) ? 1 : 0)

  // R11: la demo es pública a propósito, así que una acción de admin (desactivar, bloquear, aprobar
  // otro dispositivo de A) no puede dejarla rota para siempre. Cada corrida restaura, solo en las
  // filas `demo_…` con `es_demo = 1`, lo que el login necesita. No cuenta en `creadas`.
  await db.batch([
    db
      .update(usuarios)
      .set({ estado: 'activo', bloqueadoHasta: null })
      .where(
        and(
          inArray(usuarios.id, IDS_OPERADORES),
          eq(usuarios.esDemo, 1),
          or(ne(usuarios.estado, 'activo'), isNotNull(usuarios.bloqueadoHasta))
        )
      ),
    // R-P3: el operador es del equipo del funcionario, así que su entidad es la Alcaldía; corrige
    // producción, donde tenían `demo_ent_operador`. Solo esos dos ids.
    db.update(usuarios).set({ entidadId: ENT_CALI }).where(and(inArray(usuarios.id, IDS_OPERADORES), eq(usuarios.esDemo, 1))),
    db
      .update(usuarios)
      .set({ estado: 'activo', bloqueadoHasta: null })
      .where(
        and(
          inArray(usuarios.id, IDS_PANEL),
          eq(usuarios.esDemo, 1),
          or(ne(usuarios.estado, 'activo'), isNotNull(usuarios.bloqueadoHasta))
        )
      ),
    db
      .update(dispositivos)
      .set({ estado: 'aprobado', aprobadoEn: sql`coalesce(${dispositivos.aprobadoEn}, ${ahoraIso})` })
      .where(
        and(
          eq(dispositivos.id, DISP_DEMO_A),
          eq(dispositivos.usuarioId, 'demo_op_a'),
          eq(dispositivos.huellaHash, huella),
          ne(dispositivos.estado, 'aprobado')
        )
      )
  ])

  const clave = await obtenerClaveLista(env, jornadaId)
  if (!clave) throw new Error('demo: la jornada no quedó creada')
  const claves = await Promise.all(personas.map((p) => claveLista(clave, p.tipo, p.numero)))

  await ejecutar([
    db.insert(jornadaOperadores).values(operadores.map((o) => ({ jornadaId, usuarioId: o.id }))).onConflictDoNothing().returning({ id: jornadaOperadores.jornadaId }),
    db.insert(listaJornada).values(personas.map((p, i) => ({
      jornadaId, clave: claves[i]!, idProtegido: idsPersonas[i]!,
      nombreEnmascarado: nombreEnmascarado(p.nombre),
      documentoEnmascarado: documentoEnmascarado(p.numero),
      historial: JSON.stringify(p.historial)
    }))).onConflictDoNothing().returning({ id: listaJornada.jornadaId }),
    db.insert(entregasJornada).values({
      id: `demo_entrega_${fecha.replaceAll('-', '')}`, jornadaId, usuarioId: 'demo_op_a',
      idProtegido: idsPersonas[9]!, color: 'amarillo', creadoEn: ahoraIso
    }).onConflictDoNothing().returning({ id: entregasJornada.id })
  ])

  return { jornadaId, creadas: insertadas.reduce((a, b) => a + b, 0) }
}
