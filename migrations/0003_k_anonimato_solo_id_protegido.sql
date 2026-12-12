-- R20: las ayudas individuales cuentan en k-anonimato SOLO por id_protegido distinto. Una
-- individual sin id_protegido no cuenta como persona (antes contaba como 'ayuda:' || id, y una
-- persona con 5 filas importadas sin id_protegido pasaba k >= 5). Las agregadas siguen aportando
-- su n_beneficiarios. Mismas columnas y orden que 0001.
DROP VIEW IF EXISTS v_publico_ayudas;
--> statement-breakpoint
CREATE VIEW v_publico_ayudas AS
SELECT a.municipio,
       p.nombre                      AS programa,
       e.nombre                      AS entidad,
       e.tipo                        AS tipo_entidad,
       a.estado,
       substr(a.fecha, 1, 7)         AS mes,
       COUNT(DISTINCT CASE WHEN a.es_agregada = 0 THEN a.id_protegido END)
         + COALESCE(SUM(CASE WHEN a.es_agregada = 1 THEN a.n_beneficiarios END), 0) AS beneficiarios,
       SUM(a.monto)                  AS monto
FROM ayudas a
JOIN entidades e ON e.id = a.entidad_id
LEFT JOIN programas p ON p.id = a.programa_id
GROUP BY 1, 2, 3, 4, 5, 6
HAVING COUNT(DISTINCT CASE WHEN a.es_agregada = 0 THEN a.id_protegido END)
         + COALESCE(SUM(CASE WHEN a.es_agregada = 1 THEN a.n_beneficiarios END), 0) >= 5;
--> statement-breakpoint
-- R21: con_alertas cuenta un contrato solo si tiene una alerta publicable (R11: sin ayuda_id) y
-- abierta (R17: estado no en resuelta/descartada). Mismas columnas y orden que 0000.
DROP VIEW IF EXISTS v_publico_contratos;
--> statement-breakpoint
CREATE VIEW v_publico_contratos AS
SELECT c.municipio, e.nombre AS entidad, e.tipo AS tipo_entidad, c.tipo_contrato,
       COUNT(*) AS contratos, SUM(c.valor) AS valor, SUM(c.valor_pagado) AS pagado,
       SUM(CASE WHEN EXISTS (SELECT 1 FROM alertas al WHERE al.contrato_id = c.id_contrato
                             AND al.ayuda_id IS NULL
                             AND al.estado NOT IN ('resuelta', 'descartada')) THEN 1 ELSE 0 END) AS con_alertas
FROM contratos c LEFT JOIN entidades e ON e.id = c.entidad_id
GROUP BY 1, 2, 3, 4;
