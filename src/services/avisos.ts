/**
 * Avisos de pago por WhatsApp y recordatorios cada 24 h (docs/superpowers/specs/2026-12-13-whatsapp-twilio-design.md).
 *
 * - `registrarAviso`: una ayuda individual real con beneficiario que tiene teléfono → `seguimiento_confirmacion`
 *   `pendiente`, con el primer envío a la hora permitida más cercana.
 * - `procesarAvisos` (cron cada 15 min): envía lo que ya tocó. El aviso 1 es `pago_registrado`; los siguientes,
 *   `recordatorio`. Después de `MAX_RECORDATORIOS` recordatorios sin respuesta: `sin_respuesta` y alerta.
 * - `cerrarSeguimiento`: cuando el beneficiario responde.
 *
 * Nunca entre las 9:00 p. m. y las 5:00 a. m. de Colombia (horario-envio.ts). Ningún log lleva teléfono ni texto.
 */
import { descifrar } from '../lib/cifrado.ts'
import { resumenError } from '../lib/errors.ts'
import { enFranjaProhibida, GRACIA_MS, momentoPermitido, proximoAviso } from './horario-envio.ts'
import { enviarPlantilla, type Envio } from './twilio.ts'

type Fila = Record<string, string | number | null>
const ahoraIso = (ms: number) => new Date(ms).toISOString()
const maxRecordatorios = (env: Pick<Env, 'MAX_RECORDATORIOS'>) => {
  const n = Number(env.MAX_RECORDATORIOS)
  return Number.isInteger(n) && n >= 0 && n <= 10 ? n : 3
}

/** `$1.050.543` */
export const pesos = (n: number) => `$${Math.round(n).toLocaleString('es-CO').replace(/,/g, '.')}`

const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre']
/** `2026-09-05` → `5 de septiembre de 2026` */
export function fechaLarga(iso: string | null): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso ?? '')
  return m ? `${Number(m[3])} de ${MESES[Number(m[2]) - 1]} de ${m[1]}` : 'fecha sin registrar'
}

/** Variables de las plantillas, en el orden de los textos aprobados. */
export function variablesPlantilla(tipo: 'pago_registrado' | 'recordatorio', a: Fila): Record<string, string> {
  const monto = pesos(Number(a.monto ?? 0))
  const fecha = fechaLarga(a.fecha as string | null)
  return tipo === 'pago_registrado'
    ? { '1': String(a.entidad ?? 'La entidad'), '2': monto, '3': fecha, '4': String(a.programa ?? 'sin nombre') }
    : { '1': monto, '2': fecha }
}

/** ¿El beneficiario revocó el consentimiento? (el último registro manda). */
async function revocado(db: D1Database, idProtegido: string): Promise<boolean> {
  const r = await db
    .prepare('SELECT autorizado FROM consentimientos WHERE id_protegido = ? ORDER BY id DESC LIMIT 1')
    .bind(idProtegido)
    .first<{ autorizado: number }>()
  return r?.autorizado === 0
}

/**
 * Empieza el seguimiento de una ayuda. Sólo individuales, reales y con beneficiario; si ya tiene fila, no hace nada.
 * Devuelve el estado inicial o null si la ayuda no aplica.
 */
export async function registrarAviso(env: Env, ayudaId: string, ahoraMs = Date.now()): Promise<string | null> {
  const db = env.DB
  const a = await db
    .prepare(
      `SELECT a.id, a.id_protegido, a.es_agregada, a.sintetico, b.telefono_cifrado
       FROM ayudas a LEFT JOIN beneficiarios b ON b.id_protegido = a.id_protegido WHERE a.id = ?`
    )
    .bind(ayudaId)
    .first<Fila>()
  if (!a || !a.id_protegido || a.es_agregada === 1 || a.sintetico === 1) return null
  const estado = !a.telefono_cifrado ? 'sin_telefono' : (await revocado(db, String(a.id_protegido))) ? 'revocado' : 'pendiente'
  const r = await db
    .prepare(
      `INSERT INTO seguimiento_confirmacion (ayuda_id, estado, avisos, proximo_aviso_en) VALUES (?, ?, 0, ?)
       ON CONFLICT (ayuda_id) DO NOTHING`
    )
    .bind(ayudaId, estado, estado === 'pendiente' ? ahoraIso(momentoPermitido(ahoraMs, ahoraMs)) : null)
    .run()
  return r.meta.changes ? estado : null
}

/** Envía el aviso que le toca a una ayuda pendiente y deja todo registrado. */
export async function enviarAviso(
  env: Env,
  ayudaId: string,
  ahoraMs = Date.now(),
  enviar: typeof enviarPlantilla = enviarPlantilla
): Promise<'enviado' | 'reprogramado' | 'sin_respuesta' | 'omitido' | 'fallido'> {
  const db = env.DB
  const a = await db
    .prepare(
      `SELECT s.avisos, s.estado, a.id_protegido, a.monto, a.fecha, b.telefono_cifrado,
              p.nombre AS programa, e.nombre AS entidad
       FROM seguimiento_confirmacion s JOIN ayudas a ON a.id = s.ayuda_id
       LEFT JOIN beneficiarios b ON b.id_protegido = a.id_protegido
       LEFT JOIN programas p ON p.id = a.programa_id LEFT JOIN entidades e ON e.id = a.entidad_id
       WHERE s.ayuda_id = ?`
    )
    .bind(ayudaId)
    .first<Fila>()
  if (!a || a.estado !== 'pendiente') return 'omitido'
  if (enFranjaProhibida(ahoraMs, GRACIA_MS)) {
    await db
      .prepare('UPDATE seguimiento_confirmacion SET proximo_aviso_en = ? WHERE ayuda_id = ?')
      .bind(ahoraIso(momentoPermitido(ahoraMs, ahoraMs)), ayudaId)
      .run()
    return 'reprogramado'
  }
  const avisos = Number(a.avisos)
  if (avisos > maxRecordatorios(env)) {
    await db.batch([
      db.prepare(`UPDATE seguimiento_confirmacion SET estado = 'sin_respuesta', proximo_aviso_en = NULL, cerrada_en = ?
                  WHERE ayuda_id = ?`).bind(ahoraIso(ahoraMs), ayudaId),
      db.prepare(`INSERT INTO alertas (ayuda_id, tipo, severidad, estado, detalle)
                  SELECT ?, 'sin_confirmacion', 'media', 'abierta', ? WHERE NOT EXISTS
                  (SELECT 1 FROM alertas WHERE ayuda_id = ? AND tipo = 'sin_confirmacion')`)
        .bind(ayudaId, `Sin respuesta por WhatsApp tras ${avisos} avisos`, ayudaId)
    ])
    return 'sin_respuesta'
  }
  if (await revocado(db, String(a.id_protegido))) {
    await db.prepare(`UPDATE seguimiento_confirmacion SET estado = 'revocado', proximo_aviso_en = NULL WHERE ayuda_id = ?`)
      .bind(ayudaId).run()
    return 'omitido'
  }
  const tipo = avisos === 0 ? 'pago_registrado' : 'recordatorio'
  const plantilla = tipo === 'pago_registrado' ? env.TWILIO_PLANTILLA_PAGO : env.TWILIO_PLANTILLA_RECORDATORIO
  let envio: Envio | null = null
  let error: string | null = null
  try {
    const telefono = await descifrar(env.TELEFONO_CLAVE, String(a.telefono_cifrado))
    envio = await enviar(env, telefono, plantilla, variablesPlantilla(tipo, a))
  } catch (err) {
    error = (err instanceof Error ? err.message : 'error').slice(0, 300)
    console.error('avisos: falló un envío', resumenError(err))
  }
  const ahora = ahoraIso(ahoraMs)
  await db.batch([
    db.prepare(`INSERT INTO notificaciones (ayuda_id, id_protegido, tipo, plantilla, twilio_sid, estado, error, creada_en)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(ayudaId, a.id_protegido, tipo, plantilla || null, envio?.sid ?? null,
        envio ? (envio.simulado ? 'simulado' : 'enviado') : 'fallido', error, ahora),
    envio
      ? db.prepare(`UPDATE seguimiento_confirmacion SET avisos = avisos + 1, ultimo_aviso_en = ?, proximo_aviso_en = ?
                    WHERE ayuda_id = ?`).bind(ahora, ahoraIso(proximoAviso(ahoraMs, ahoraMs)), ayudaId)
      // si falló, se reintenta en una hora (a una hora permitida)
      : db.prepare('UPDATE seguimiento_confirmacion SET proximo_aviso_en = ? WHERE ayuda_id = ?')
        .bind(ahoraIso(momentoPermitido(ahoraMs + 3_600_000, ahoraMs)), ayudaId)
  ])
  return envio ? 'enviado' : 'fallido'
}

/** Ayudas recientes que todavía no tienen seguimiento (entraron por import, el pipeline u otra ruta). */
async function sembrarNuevas(env: Env, ahoraMs: number): Promise<number> {
  const desde = new Date(ahoraMs - 30 * 86_400_000).toISOString().slice(0, 10)
  const filas = await env.DB.prepare(
    `SELECT a.id FROM ayudas a JOIN beneficiarios b ON b.id_protegido = a.id_protegido
     WHERE a.es_agregada = 0 AND a.sintetico = 0 AND a.estado = 'reportada' AND a.fecha >= ?
       AND b.telefono_cifrado IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM seguimiento_confirmacion s WHERE s.ayuda_id = a.id)
     LIMIT 200`
  ).bind(desde).all<{ id: string }>()
  for (const f of filas.results) await registrarAviso(env, f.id, ahoraMs)
  return filas.results.length
}

/** Cron: siembra las ayudas nuevas y envía todo lo que ya tocó (hasta 100 por corrida). */
export async function procesarAvisos(env: Env, ahoraMs = Date.now()) {
  const sembradas = await sembrarNuevas(env, ahoraMs)
  const debidas = await env.DB.prepare(
    `SELECT ayuda_id FROM seguimiento_confirmacion WHERE estado = 'pendiente' AND proximo_aviso_en <= ?
     ORDER BY proximo_aviso_en LIMIT 100`
  ).bind(ahoraIso(ahoraMs)).all<{ ayuda_id: string }>()
  const conteo: Record<string, number> = { sembradas }
  for (const d of debidas.results) {
    const r = await enviarAviso(env, d.ayuda_id, ahoraMs)
    conteo[r] = (conteo[r] ?? 0) + 1
  }
  console.log('avisos: corrida', conteo)
  return conteo
}

/** El beneficiario respondió: se cierra el seguimiento de esa ayuda. */
export async function cerrarSeguimiento(env: Env, ayudaId: string, ahoraMs = Date.now()): Promise<void> {
  await env.DB.prepare(
    `UPDATE seguimiento_confirmacion SET estado = 'confirmada', proximo_aviso_en = NULL, cerrada_en = ?
     WHERE ayuda_id = ? AND estado IN ('pendiente','sin_respuesta')`
  ).bind(ahoraIso(ahoraMs), ayudaId).run()
}

/** Revocación (BAJA): no se le envía nada más a ese beneficiario. */
export async function revocarAvisos(env: Env, idProtegido: string, ahoraMs = Date.now()): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO consentimientos (id_protegido, autorizado, finalidad, version_politica, fecha)
       VALUES (?, 0, 'avisos de pagos por WhatsApp', 'baja-whatsapp', ?)`
    ).bind(idProtegido, ahoraIso(ahoraMs)),
    env.DB.prepare(
      `UPDATE seguimiento_confirmacion SET estado = 'revocado', proximo_aviso_en = NULL
       WHERE estado = 'pendiente' AND ayuda_id IN (SELECT id FROM ayudas WHERE id_protegido = ?)`
    ).bind(idProtegido)
  ])
}
