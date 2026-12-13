ALTER TABLE `actos_asignacion` ADD `fecha_acto` text;--> statement-breakpoint
ALTER TABLE `programa_seguimiento` ADD `departamento` text;--> statement-breakpoint
ALTER TABLE `programa_seguimiento` ADD `municipio` text;
--> statement-breakpoint
-- Subsidios frente a contratación en todo el territorio afectado (antes sólo Cali), con departamento y municipio.
DROP VIEW IF EXISTS v_subsidios_vs_contratacion;
--> statement-breakpoint
CREATE VIEW v_subsidios_vs_contratacion AS
SELECT s.programa_id, p.nombre AS programa, s.foco, s.departamento, s.municipio,
       s.dispersado_reportado AS a_usuarios_real,
       (SELECT sum(a.monto) FROM ayudas a WHERE a.programa_id = s.programa_id AND a.sintetico = 1) AS a_usuarios_sintetico,
       s.valor_contratos AS en_contratos, s.n_contratos AS contratos, s.pagado_secop AS pagado_en_secop
FROM programa_seguimiento s JOIN programas p ON p.id = s.programa_id;
--> statement-breakpoint
-- ------------------------------------------------------------------ línea de tiempo
-- Cumplimiento de cada informe en el tiempo: el mes que reporta (periodo) o, si no lo trae, el mes en que se publicó.
DROP VIEW IF EXISTS v_cumplimiento_en_el_tiempo;
--> statement-breakpoint
CREATE VIEW v_cumplimiento_en_el_tiempo AS
SELECT a.contrato_id, a.id_documento, d.nombre_archivo, d.categoria, d.cuota,
       COALESCE(d.periodo, substr(d.fecha_carga, 1, 7)) AS mes,
       CASE WHEN d.periodo IS NOT NULL THEN 'periodo reportado' ELSE 'mes de publicación' END AS fuente_del_mes,
       d.fecha_carga AS publicado,
       count(*) AS obligaciones,
       sum(a.resultado = 'realizada_con_evidencia') AS con_evidencia,
       sum(a.resultado = 'realizada_sin_evidencia') AS sin_evidencia,
       sum(a.resultado = 'generica') AS generica,
       sum(a.resultado = 'no_reporta') AS no_reporta,
       round(1.0 * sum(a.resultado IN ('realizada_con_evidencia', 'realizada_sin_evidencia'))
             / nullif(sum(a.resultado IN ('realizada_con_evidencia', 'realizada_sin_evidencia', 'generica', 'no_reporta')), 0), 3) AS pct_cumplimiento
FROM actividades_informe a JOIN documentos d ON d.id_documento = a.id_documento
WHERE a.n > 0
GROUP BY a.contrato_id, a.id_documento;
--> statement-breakpoint
-- Un evento por fila, con fecha, para pintar la línea de tiempo de un programa o de un contrato.
DROP VIEW IF EXISTS v_linea_tiempo;
--> statement-breakpoint
DROP VIEW IF EXISTS v_lt_contratos;
--> statement-breakpoint
DROP VIEW IF EXISTS v_lt_otros;
--> statement-breakpoint
-- (D1 admite hasta 5 partes por UNION: los eventos van en dos vistas y se unen en v_linea_tiempo)
CREATE VIEW v_lt_contratos AS
SELECT c.fecha_firma AS fecha, 'contrato_firmado' AS evento, cp.programa_id, c.id_contrato AS contrato_id, NULL AS documento_id,
       c.valor AS monto, c.contratista AS detalle
FROM contratos c LEFT JOIN contrato_programa cp ON cp.contrato_id = c.id_contrato AND cp.relacion IN ('ejecuta', 'constituye')
WHERE c.fecha_firma IS NOT NULL
UNION ALL
SELECT c.fecha_inicio, 'contrato_inicia', cp.programa_id, c.id_contrato, NULL, NULL, NULL
FROM contratos c LEFT JOIN contrato_programa cp ON cp.contrato_id = c.id_contrato AND cp.relacion IN ('ejecuta', 'constituye')
WHERE c.fecha_inicio IS NOT NULL
UNION ALL
SELECT c.fecha_fin, 'contrato_termina', cp.programa_id, c.id_contrato, NULL, NULL, NULL
FROM contratos c LEFT JOIN contrato_programa cp ON cp.contrato_id = c.id_contrato AND cp.relacion IN ('ejecuta', 'constituye')
WHERE c.fecha_fin IS NOT NULL;
--> statement-breakpoint
CREATE VIEW v_lt_otros AS
SELECT v.publicado, 'informe_cumplimiento', cp.programa_id, v.contrato_id, v.id_documento, NULL,
       'mes ' || v.mes || ' · ' || COALESCE(CAST(round(100 * v.pct_cumplimiento) AS INTEGER) || ' % de actividad concreta', 'sin obligaciones juzgables')
FROM v_cumplimiento_en_el_tiempo v
LEFT JOIN contrato_programa cp ON cp.contrato_id = v.contrato_id AND cp.relacion IN ('ejecuta', 'constituye')
UNION ALL
SELECT p.fecha_factura, 'factura', cp.programa_id, p.contrato_id, NULL, p.valor_total, p.estado
FROM pagos p LEFT JOIN contrato_programa cp ON cp.contrato_id = p.contrato_id AND cp.relacion IN ('ejecuta', 'constituye')
WHERE p.fecha_factura IS NOT NULL
UNION ALL
SELECT f.fecha, 'giro', NULL, NULL, NULL, f.monto, f.origen_nombre || ' → ' || f.destino_nombre
FROM flujos f WHERE f.etapa = 'girado' AND f.fecha IS NOT NULL
UNION ALL
SELECT substr(a.fecha, 1, 7) || '-01', 'ayudas_del_mes', a.programa_id, NULL, NULL, sum(a.monto),
       count(*) || ' ayudas' || CASE WHEN max(a.sintetico) = 1 THEN ' (sintéticas)' ELSE '' END
FROM ayudas a WHERE a.fecha IS NOT NULL GROUP BY substr(a.fecha, 1, 7), a.programa_id, a.sintetico
UNION ALL
SELECT x.fecha_acto, 'acto_' || x.tipo, x.programa_id, x.contrato_id, x.documento_id, NULL, x.acto
FROM actos_asignacion x WHERE x.fecha_acto IS NOT NULL AND x.tipo IN ('asigna_a_beneficiarios', 'aprueba_linea');
--> statement-breakpoint
CREATE VIEW v_linea_tiempo AS
SELECT t.*,
       CASE WHEN t.fecha < '2026-08-10' OR (t.evento <> 'contrato_termina' AND t.fecha > date('now', '+1 day')) THEN 1 ELSE 0 END AS fecha_dudosa
FROM (SELECT * FROM v_lt_contratos UNION ALL SELECT * FROM v_lt_otros) t;
