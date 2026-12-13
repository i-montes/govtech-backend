/**
 * Bienvenida por WhatsApp a quien se inscribe con teléfono (docs/superpowers/specs/2026-12-13-whatsapp-twilio-design.md,
 * sección F): plantilla `TWILIO_PLANTILLA_BIENVENIDA` con los botones «Reportar un error» y «Ver opciones».
 *
 * - `programarBienvenida`: al crear el beneficiario con teléfono → `pendiente`, a la hora permitida más cercana.
 * - `enviarBienvenida`: la envía si ya tocaba, nunca entre las 9:00 p. m. y las 5:00 a. m.; si falla, reintenta en una
 *   hora, hasta MAX_INTENTOS, y luego queda `omitida`. Respeta la revocación (BAJA).
 * - `procesarBienvenidas`: el cron de avisos (cada 15 min) envía las que ya tocaron.
 *
 * No va a `notificaciones` (sus tipos son los del seguimiento de pagos y las respuestas): el estado queda en las
 * columnas `bienvenida_*` del beneficiario. Ningún log lleva teléfono ni texto.
 */
import { descifrar } from '../lib/cifrado.ts'
import { resumenError } from '../lib/errors.ts'
import { enFranjaProhibida, GRACIA_MS, momentoPermitido } from './horario-envio.ts'
import { enviarPlantilla, plantillaValida, twilioConfigurado, type Envio } from './twilio.ts'

const UNA_HORA_MS = 3_600_000
const MAX_INTENTOS = 5
const iso = (ms: number) => new Date(ms).toISOString()

export type ResultadoBienvenida = 'enviada' | 'reprogramada' | 'omitida' | 'fallida' | 'sin_plantilla'

/** Recién inscrito con teléfono: queda pendiente para la hora permitida más cercana. */
export async function programarBienvenida(env: Env, idProtegido: string, ahoraMs = Date.now()): Promise<void> {
  await env.DB.prepare(
    `UPDATE beneficiarios SET bienvenida_estado = 'pendiente', bienvenida_en = ?, bienvenida_intentos = 0
     WHERE id_protegido = ? AND telefono_cifrado IS NOT NULL AND bienvenida_estado IS NULL`
  ).bind(iso(momentoPermitido(ahoraMs, ahoraMs)), idProtegido).run()
}

export async function enviarBienvenida(
  env: Env,
  idProtegido: string,
  ahoraMs = Date.now(),
  opciones: { enviar?: typeof enviarPlantilla } = {}
): Promise<ResultadoBienvenida> {
  const db = env.DB
  const enviar = opciones.enviar ?? enviarPlantilla
  const b = await db.prepare(
    `SELECT telefono_cifrado, bienvenida_estado, bienvenida_en, bienvenida_intentos FROM beneficiarios WHERE id_protegido = ?`
  ).bind(idProtegido).first<{
    telefono_cifrado: string | null; bienvenida_estado: string | null; bienvenida_en: string | null; bienvenida_intentos: number
  }>()
  if (!b || b.bienvenida_estado !== 'pendiente' || !b.telefono_cifrado) return 'omitida'
  if (b.bienvenida_en !== null && Date.parse(b.bienvenida_en) > ahoraMs) return 'omitida'
  const cerrar = (estado: 'enviada' | 'omitida') =>
    db.prepare(`UPDATE beneficiarios SET bienvenida_estado = ?, bienvenida_en = NULL WHERE id_protegido = ? AND bienvenida_estado = 'pendiente'`)
      .bind(estado, idProtegido)
  if (enFranjaProhibida(ahoraMs, GRACIA_MS)) {
    await db.prepare(`UPDATE beneficiarios SET bienvenida_en = ? WHERE id_protegido = ? AND bienvenida_estado = 'pendiente'`)
      .bind(iso(momentoPermitido(ahoraMs, ahoraMs)), idProtegido).run()
    return 'reprogramada'
  }
  const revocado = await db.prepare('SELECT autorizado FROM consentimientos WHERE id_protegido = ? ORDER BY id DESC LIMIT 1')
    .bind(idProtegido).first<{ autorizado: number }>()
  if (revocado?.autorizado === 0 || b.bienvenida_intentos >= MAX_INTENTOS) {
    await cerrar('omitida').run()
    return 'omitida'
  }
  const plantilla = env.TWILIO_PLANTILLA_BIENVENIDA
  const reintento = iso(momentoPermitido(ahoraMs + UNA_HORA_MS, ahoraMs))
  if (twilioConfigurado(env) && !plantillaValida(plantilla)) {
    await db.prepare(`UPDATE beneficiarios SET bienvenida_en = ? WHERE id_protegido = ? AND bienvenida_estado = 'pendiente'`)
      .bind(reintento, idProtegido).run()
    return 'sin_plantilla'
  }
  // reclamo: si el waitUntil del registro y el cron llegan a la vez, sólo uno envía
  const reclamo = await db.prepare(
    `UPDATE beneficiarios SET bienvenida_en = ?, bienvenida_intentos = bienvenida_intentos + 1
     WHERE id_protegido = ? AND bienvenida_estado = 'pendiente' AND bienvenida_intentos = ? AND bienvenida_en IS ?`
  ).bind(reintento, idProtegido, b.bienvenida_intentos, b.bienvenida_en).run()
  if (!reclamo.meta.changes) return 'omitida'
  let envio: Envio | null = null
  try {
    envio = await enviar(env, await descifrar(env.TELEFONO_CLAVE, b.telefono_cifrado), plantilla, {})
  } catch (err) {
    console.error('bienvenida: falló un envío', resumenError(err))
  }
  // si falló, el reclamo ya dejó el reintento en una hora
  if (envio) await cerrar('enviada').run()
  return envio ? 'enviada' : 'fallida'
}

/** Cron: las bienvenidas que ya tocaron (hasta 100 por corrida). */
export async function procesarBienvenidas(env: Env, ahoraMs = Date.now()): Promise<Record<string, number>> {
  const debidas = await env.DB.prepare(
    `SELECT id_protegido FROM beneficiarios WHERE bienvenida_estado = 'pendiente' AND bienvenida_en <= ?
     ORDER BY bienvenida_en LIMIT 100`
  ).bind(iso(ahoraMs)).all<{ id_protegido: string }>()
  const conteo: Record<string, number> = {}
  for (const d of debidas.results) {
    const r = await enviarBienvenida(env, d.id_protegido, ahoraMs)
    conteo[r] = (conteo[r] ?? 0) + 1
  }
  return conteo
}
