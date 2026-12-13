/**
 * Alertas públicas de la demo. R11 sigue igual: las alertas de ayudas REALES individuales nunca se publican.
 * En la demo todo es sintético (`ayudas.sintetico = 1`), así que las confirmaciones sintéticas que dicen `nada`
 * o `menos` (menos del 90 % del monto, como `evaluarAyuda`) se vuelven alertas con referencia pública, para que
 * `/public/alertas/buscar?demo=1` muestre el recorrido completo. Idempotente: corre en el cron de la demo.
 */

const ULTIMA = `SELECT c.ayuda_id, c.respuesta, c.monto_reportado, c.fecha FROM confirmaciones c
  WHERE c.id = (SELECT c2.id FROM confirmaciones c2 WHERE c2.ayuda_id = c.ayuda_id ORDER BY c2.fecha DESC, c2.id DESC LIMIT 1)`

const TIPO = `CASE u.respuesta WHEN 'nada' THEN 'confirmacion_nada' ELSE 'confirmacion_menos' END`

export async function publicarAlertasDemo(db: D1Database, ahora = new Date().toISOString()): Promise<{ nuevas: number; publicadas: number }> {
  const insertadas = await db
    .prepare(
      `INSERT INTO alertas (ayuda_id, tipo, severidad, estado, detalle, creada, municipio, comuna, programa_id, titulo,
         descripcion_publica, estado_entrega, proximo_paso, detalle_disponible, actualizada)
       SELECT a.id, ${TIPO},
         CASE u.respuesta WHEN 'nada' THEN 'alta' ELSE 'media' END, 'abierta',
         CASE u.respuesta WHEN 'nada' THEN 'Regla confirmacion_nada (demo sintética).' ELSE 'Regla confirmacion_menos (demo sintética).' END,
         u.fecha || ' 12:00:00', a.municipio, a.comuna, a.programa_id,
         CASE u.respuesta WHEN 'nada' THEN 'La persona dice que no recibió el apoyo'
           ELSE 'La persona dice que recibió menos de lo registrado' END,
         CASE u.respuesta WHEN 'nada'
           THEN 'La entidad reportó el pago como entregado, pero la confirmación por WhatsApp dice que no llegó.'
           ELSE 'La entidad reportó un pago mayor al que la persona confirma haber recibido por WhatsApp.' END,
         'con_alerta',
         'El operador debe revisar el pago con su soporte y responder en 5 días hábiles.',
         1, ?
       FROM ayudas a JOIN (${ULTIMA}) u ON u.ayuda_id = a.id
       WHERE a.sintetico = 1
         AND (u.respuesta = 'nada' OR (u.respuesta = 'menos' AND u.monto_reportado IS NOT NULL AND a.monto IS NOT NULL
              AND u.monto_reportado < a.monto * 0.9))
         AND NOT EXISTS (SELECT 1 FROM alertas x WHERE x.ayuda_id = a.id AND x.tipo = ${TIPO})`
    )
    .bind(ahora)
    .run()
  // las que generó la respuesta por WhatsApp (p. ej. la prueba del jurado) llegan sin los campos públicos: se completan
  const publicadas = await db
    .prepare(
      `UPDATE alertas SET referencia_publica = 'REC-' || printf('%04d', id),
         titulo = COALESCE(titulo, CASE tipo WHEN 'confirmacion_nada' THEN 'La persona dice que no recibió el apoyo'
           ELSE 'La persona dice que recibió menos de lo registrado' END),
         descripcion_publica = COALESCE(descripcion_publica, CASE tipo WHEN 'confirmacion_nada'
           THEN 'La entidad reportó el pago como entregado, pero la confirmación por WhatsApp dice que no llegó.'
           ELSE 'La entidad reportó un pago mayor al que la persona confirma haber recibido por WhatsApp.' END),
         estado_entrega = COALESCE(estado_entrega, 'con_alerta'),
         proximo_paso = COALESCE(proximo_paso, 'El operador debe revisar el pago con su soporte y responder en 5 días hábiles.'),
         municipio = COALESCE(municipio, (SELECT a.municipio FROM ayudas a WHERE a.id = alertas.ayuda_id)),
         comuna = COALESCE(comuna, (SELECT a.comuna FROM ayudas a WHERE a.id = alertas.ayuda_id)),
         programa_id = COALESCE(programa_id, (SELECT a.programa_id FROM ayudas a WHERE a.id = alertas.ayuda_id)),
         detalle_disponible = 1, actualizada = ?
       WHERE referencia_publica IS NULL AND tipo IN ('confirmacion_nada', 'confirmacion_menos')
         AND ayuda_id IN (SELECT id FROM ayudas WHERE sintetico = 1)`
    )
    .bind(ahora)
    .run()
  return { nuevas: insertadas.meta.changes ?? 0, publicadas: publicadas.meta.changes ?? 0 }
}
