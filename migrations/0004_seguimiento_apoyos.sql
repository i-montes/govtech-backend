CREATE TABLE `actividades_informe` (
	`id_documento` text NOT NULL,
	`contrato_id` text,
	`n` integer NOT NULL,
	`obligacion` text,
	`gestion` text,
	`evidencia` text,
	`segmentacion` text,
	`resultado` text,
	`probabilidad` real,
	`metodo` text,
	PRIMARY KEY(`id_documento`, `n`),
	FOREIGN KEY (`contrato_id`) REFERENCES `contratos`(`id_contrato`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `ix_actividad_contrato` ON `actividades_informe` (`contrato_id`);--> statement-breakpoint
CREATE TABLE `cenu_municipio` (
	`divipola` text PRIMARY KEY NOT NULL,
	`unidades` integer,
	`fijo` integer,
	`semifijo` integer,
	`vivienda` integer,
	`movil` integer,
	`con_dato_rut` integer,
	`sin_rut` integer,
	`con_dato_camara` integer,
	`sin_camara` integer,
	`con_dato_sexo` integer,
	`mujeres` integer,
	`con_dato_etnia` integer,
	`afro` integer,
	`indigena` integer,
	`propietario_60_mas` integer,
	`comercio` integer,
	`servicios` integer,
	`industria` integer
);
--> statement-breakpoint
CREATE TABLE `combinaciones` (
	`tipo` text NOT NULL,
	`clave` text NOT NULL,
	`programa_a` text,
	`programa_b` text,
	`k` integer,
	`n_a` integer,
	`n_b` integer,
	`universo` integer,
	`n` integer,
	`esperado` real,
	`lift` real,
	`rareza` real,
	`sentido` text,
	`monto` real,
	`pct_monto` real,
	`pct_beneficiarios` real,
	`suprimido` integer,
	PRIMARY KEY(`tipo`, `clave`)
);
--> statement-breakpoint
CREATE TABLE `concentracion` (
	`corte` text NOT NULL,
	`unidad` text NOT NULL,
	`n` integer,
	`unidades` integer,
	`monto_total` real,
	`gini` real,
	`top1_pct` real,
	`top5_pct` real,
	`top10_pct` real,
	`n_top1` integer,
	`n_top5` integer,
	`n_top10` integer,
	`hhi` real,
	`nota` text,
	PRIMARY KEY(`corte`, `unidad`)
);
--> statement-breakpoint
CREATE TABLE `concentracion_detalle` (
	`dimension` text NOT NULL,
	`clave` text NOT NULL,
	`n` integer,
	`ayudas` integer,
	`monto` real,
	`participacion` real,
	`monto_medio` real,
	`gini_interno` real,
	PRIMARY KEY(`dimension`, `clave`)
);
--> statement-breakpoint
CREATE TABLE `confirmaciones_msg` (
	`id` text PRIMARY KEY NOT NULL,
	`ayuda_id` text,
	`confirmacion_id` integer,
	`texto` text,
	`plantilla` text,
	`monto_registrado` real,
	`verdad_tipo` text,
	`verdad_monto` real,
	`candidatos_monto` text,
	`jev_tipo` text,
	`jev_tipo_prob` real,
	`jev_tipo_probabilidades` text,
	`tipo_final` text,
	`jev_monto_opcion` text,
	`jev_monto_prob` real,
	`monto_final` real,
	`acierto_tipo` integer,
	`acierto_monto` integer,
	`version` text,
	`creado_en` text
);
--> statement-breakpoint
CREATE TABLE `contrato_alcance` (
	`contrato_id` text PRIMARY KEY NOT NULL,
	`alcance` text NOT NULL,
	`probabilidad` real,
	`metodo` text,
	`programa_id` text,
	`motivo` text,
	`actualizado_en` text,
	FOREIGN KEY (`contrato_id`) REFERENCES `contratos`(`id_contrato`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "contrato_alcance_alcance_check" CHECK("contrato_alcance"."alcance" IN ('apoyo_afectados_sismo','subsidio_otro','no_entrega_apoyos','dudoso'))
);
--> statement-breakpoint
CREATE INDEX `ix_alcance_alcance` ON `contrato_alcance` (`alcance`);--> statement-breakpoint
CREATE TABLE `contrato_programa` (
	`contrato_id` text NOT NULL,
	`programa_id` text NOT NULL,
	`relacion` text NOT NULL,
	`fuente` text,
	`evidencia` text,
	`actualizado_en` text,
	PRIMARY KEY(`contrato_id`, `programa_id`),
	FOREIGN KEY (`contrato_id`) REFERENCES `contratos`(`id_contrato`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`programa_id`) REFERENCES `programas`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "contrato_programa_relacion_check" CHECK("contrato_programa"."relacion" IN ('ejecuta','constituye','marco_nacional','otro_territorio','por_revisar'))
);
--> statement-breakpoint
CREATE INDEX `ix_cp_programa` ON `contrato_programa` (`programa_id`);--> statement-breakpoint
CREATE TABLE `contrato_proyecto` (
	`contrato_id` text NOT NULL,
	`bpin` text NOT NULL,
	`fuente` text,
	PRIMARY KEY(`contrato_id`, `bpin`),
	FOREIGN KEY (`contrato_id`) REFERENCES `contratos`(`id_contrato`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `extracciones` (
	`id_documento` text NOT NULL,
	`campo` text NOT NULL,
	`valor_num` real,
	`valor_txt` text,
	`metodo` text,
	PRIMARY KEY(`id_documento`, `campo`)
);
--> statement-breakpoint
CREATE TABLE `flujos` (
	`id` integer PRIMARY KEY NOT NULL,
	`origen_id` text,
	`origen_nombre` text,
	`origen_tipo` text,
	`destino_id` text,
	`destino_nombre` text,
	`destino_tipo` text,
	`etapa` text,
	`tipo` text,
	`monto` real,
	`n_beneficiarios` integer,
	`fecha` text,
	`evidencia_tipo` text,
	`evidencia_id` text,
	`confianza` real
);
--> statement-breakpoint
CREATE INDEX `ix_flujo_etapa` ON `flujos` (`etapa`);--> statement-breakpoint
CREATE TABLE `obligaciones_contrato` (
	`contrato_id` text NOT NULL,
	`n` integer NOT NULL,
	`texto` text,
	`documento_fuente` text,
	`probabilidad` real,
	`metodo` text,
	PRIMARY KEY(`contrato_id`, `n`),
	FOREIGN KEY (`contrato_id`) REFERENCES `contratos`(`id_contrato`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `otros_contratos` (
	`id_contrato` text PRIMARY KEY NOT NULL,
	`documento_contratista` text,
	`entidad` text,
	`tipo_contrato` text,
	`valor` real,
	`fecha_inicio` text,
	`fecha_fin` text,
	`objeto` text
);
--> statement-breakpoint
CREATE TABLE `presupuesto_hacienda` (
	`fila_hacienda` text PRIMARY KEY NOT NULL,
	`id_pae` text,
	`bp` text,
	`bpin` text,
	`organismo` text,
	`concepto` text,
	`criterio` text,
	`asignado` real,
	`rp` real,
	`pagos` real,
	`agrupado` integer,
	`tabla` text,
	`corte` text,
	`fuente_id` text,
	FOREIGN KEY (`fuente_id`) REFERENCES `fuentes`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `programa_atributos` (
	`programa_id` text PRIMARY KEY NOT NULL,
	`tipo_apoyo_cat` text,
	`poblacion_etiquetas` text,
	`unidad_beneficiaria` text,
	`unidad_prob` real,
	`monto_por_beneficiario` real,
	`monto_por_beneficiario_nota` text,
	`territorios` text,
	`nombra_cali` integer,
	`bpin` text,
	`norma_verificacion` text,
	`condicion_otros_apoyos` text,
	`condicion_prob` real,
	`condicion_probabilidades` text,
	`descripcion_evaluada` text,
	`modelo` text,
	`actualizado_en` text,
	FOREIGN KEY (`programa_id`) REFERENCES `programas`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `programa_pares` (
	`programa_a` text NOT NULL,
	`programa_b` text NOT NULL,
	`misma_unidad` integer,
	`unidad_comun` text,
	`mismo_municipio` integer,
	`municipio_comun` text,
	`territorio_solapa` integer,
	`territorio_comun` text,
	`mismo_tipo_apoyo` integer,
	`tipo_apoyo_comun` text,
	`misma_poblacion` integer,
	`poblacion_comun` text,
	`misma_entidad` integer,
	`entidad_comun` text,
	`mismo_operador` integer,
	`operador_comun` text,
	`n_coincidencias` integer,
	`alguno_menciona_condicion` integer,
	PRIMARY KEY(`programa_a`, `programa_b`),
	FOREIGN KEY (`programa_a`) REFERENCES `programas`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`programa_b`) REFERENCES `programas`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `ix_pares_b` ON `programa_pares` (`programa_b`);--> statement-breakpoint
CREATE TABLE `programa_seguimiento` (
	`programa_id` text PRIMARY KEY NOT NULL,
	`origen` text,
	`foco` text,
	`foco_regla` text,
	`en_cali` integer,
	`unidad_beneficiaria` text,
	`operador` text,
	`girado_nacion` real,
	`n_contratos` integer,
	`n_contratos_marco` integer,
	`valor_contratos` real,
	`pagado_secop` real,
	`n_facturas` integer,
	`n_docs` integer,
	`n_docs_ejecucion` integer,
	`beneficiarios_en_docs` real,
	`dispersado_reportado` real,
	`pagos_reportados` integer,
	`brecha_sin_soporte` real,
	`bpin` text,
	`mi_valor_ejecutado` real,
	`hacienda_asignado` real,
	`hacienda_comprometido` real,
	`hacienda_pagado` real,
	`hacienda_detalle` text,
	`alertas_abiertas` integer,
	`medidas_no_cumple` text,
	`que_se_puede_seguir` text,
	`pasos_si` integer,
	`pasos_aplican` integer,
	`falta` text,
	`entrega_detalle` text,
	`fuente_url` text,
	`calculado_en` text,
	`actualizado_por_worker_en` text,
	FOREIGN KEY (`programa_id`) REFERENCES `programas`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "programa_seguimiento_foco_check" CHECK("programa_seguimiento"."foco" IS NULL OR "programa_seguimiento"."foco" IN ('reactivacion_negocios','apoyo_hogares','otro'))
);
--> statement-breakpoint
CREATE TABLE `proyectos` (
	`id` text PRIMARY KEY NOT NULL,
	`bpin` text,
	`nombre` text,
	`entidad` text,
	`municipio` text,
	`tipo_apoyo` text,
	`bpin_fuente` text,
	`mi_valor_total` real,
	`mi_valor_ejecutado` real,
	`mi_fuente_recursos` text,
	`mi_estado` text,
	`mi_url` text,
	`fuente_url` text,
	`notas` text
);
--> statement-breakpoint
CREATE INDEX `ix_proyecto_bpin` ON `proyectos` (`bpin`);--> statement-breakpoint
CREATE TABLE `rud_municipio` (
	`divipola` text,
	`departamento` text NOT NULL,
	`municipio` text NOT NULL,
	`fecha_corte` text NOT NULL,
	`familias` integer,
	`personas` integer,
	`viv_destruidas` integer,
	`viv_averiadas` integer,
	`viv_habitables` integer,
	`viv_nohabitables` integer,
	`poblacion_2026` integer,
	`tasa_pct` real,
	PRIMARY KEY(`departamento`, `municipio`, `fecha_corte`)
);
--> statement-breakpoint
CREATE TABLE `sint_ayudas` (
	`ayuda_id` text PRIMARY KEY NOT NULL,
	`sintetico` integer,
	`operador` text,
	`n_giro` integer,
	`meses` integer,
	`categoria` text,
	`monto_anunciado` real,
	`base_cifra` text
);
--> statement-breakpoint
CREATE TABLE `sint_beneficiarios` (
	`id_protegido` text PRIMARY KEY NOT NULL,
	`id_sintetico` text,
	`es_jefe_hogar` integer,
	`es_propietario` integer,
	`condicion_vivienda` text,
	`personas_hogar` integer,
	`sexo_propietario` text,
	`etnia_propietario` text,
	`comuna_supuesta` integer
);
--> statement-breakpoint
CREATE TABLE `sint_unidades` (
	`id` text PRIMARY KEY NOT NULL,
	`unit_type` integer,
	`rut` text,
	`camara_comercio` text,
	`afectada` integer,
	`pidio_capital_semilla` integer
);
--> statement-breakpoint
CREATE TABLE `sync_bitacora` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`tarea` text NOT NULL,
	`inicio` text NOT NULL,
	`fin` text,
	`nuevos` integer,
	`actualizados` integer,
	`errores` integer,
	`detalle` text
);
--> statement-breakpoint
CREATE INDEX `ix_bitacora_tarea` ON `sync_bitacora` (`tarea`);--> statement-breakpoint
CREATE TABLE `sync_estado` (
	`clave` text PRIMARY KEY NOT NULL,
	`valor` text,
	`actualizado_en` text
);
--> statement-breakpoint
CREATE TABLE `verificaciones_objeto` (
	`objeto_tipo` text NOT NULL,
	`objeto_id` text NOT NULL,
	`regla` text NOT NULL,
	`resultado` text NOT NULL,
	`esperado` text,
	`observado` text,
	`detalle` text,
	`calculado_en` text,
	PRIMARY KEY(`objeto_tipo`, `objeto_id`, `regla`),
	CONSTRAINT "verificaciones_objeto_tipo_check" CHECK("verificaciones_objeto"."objeto_tipo" IN ('programa','ayuda','giro')),
	CONSTRAINT "verificaciones_objeto_resultado_check" CHECK("verificaciones_objeto"."resultado" IN ('cumple','no_cumple','sin_info','no_aplica'))
);
--> statement-breakpoint
ALTER TABLE `agregados_geo` ADD `canal` text;--> statement-breakpoint
ALTER TABLE `ayudas` ADD `canal` text;--> statement-breakpoint
ALTER TABLE `ayudas` ADD `sintetico` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `beneficiarios` ADD `sintetico` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `contratos` ADD `justificacion_modalidad` text;--> statement-breakpoint
ALTER TABLE `contratos` ADD `canaliza_apoyos` integer;--> statement-breakpoint
ALTER TABLE `contratos` ADD `operador_mencionado` text;--> statement-breakpoint
ALTER TABLE `contratos` ADD `bpin` text;--> statement-breakpoint
ALTER TABLE `contratos` ADD `actualizado_en` text;--> statement-breakpoint
ALTER TABLE `contratos` ADD `documentos_revisados_en` text;--> statement-breakpoint
ALTER TABLE `contratos` ADD `pagos_revisados_en` text;--> statement-breakpoint
ALTER TABLE `unidades_productivas` ADD `sintetico` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
-- Las vistas públicas nunca cuentan datos sintéticos (beneficiarios y ayudas de la simulación del piloto).
-- Mismas columnas y orden que 0003.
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
WHERE a.sintetico = 0
GROUP BY 1, 2, 3, 4, 5, 6
HAVING COUNT(DISTINCT CASE WHEN a.es_agregada = 0 THEN a.id_protegido END)
         + COALESCE(SUM(CASE WHEN a.es_agregada = 1 THEN a.n_beneficiarios END), 0) >= 5;
--> statement-breakpoint
-- Demo: las mismas celdas (k >= 5) pero sólo con los datos sintéticos, por municipio y comuna. Para ver el
-- lado del beneficiario sin datos reales; no la expone ninguna ruta pública.
CREATE VIEW v_demo_ayudas_sinteticas AS
SELECT a.municipio,
       a.comuna,
       p.nombre                      AS programa,
       a.canal,
       a.estado,
       substr(a.fecha, 1, 7)         AS mes,
       COUNT(DISTINCT a.id_protegido) AS beneficiarios,
       COUNT(*)                      AS ayudas,
       SUM(a.monto)                  AS monto
FROM ayudas a
LEFT JOIN programas p ON p.id = a.programa_id
WHERE a.sintetico = 1 AND a.es_agregada = 0
GROUP BY 1, 2, 3, 4, 5, 6
HAVING COUNT(DISTINCT a.id_protegido) >= 5;
--> statement-breakpoint
-- Demo: un usuario por fila, persona (beneficiario) o negocio (unidad productiva), con sus ayudas sintéticas.
CREATE VIEW v_demo_usuarios AS
SELECT b.id_protegido AS id, 'persona' AS tipo_usuario, b.municipio, b.comuna,
       CASE WHEN EXISTS (SELECT 1 FROM unidades_productivas u WHERE u.id_protegido = b.id_protegido) THEN 1 ELSE 0 END AS tiene_negocio,
       NULL AS sector, NULL AS es_informal, NULL AS dueno_id,
       (SELECT count(*) FROM ayudas a WHERE a.id_protegido = b.id_protegido AND a.sintetico = 1) AS ayudas,
       (SELECT sum(a.monto) FROM ayudas a WHERE a.id_protegido = b.id_protegido AND a.sintetico = 1) AS monto
FROM beneficiarios b WHERE b.sintetico = 1
UNION ALL
SELECT u.id, 'negocio', u.municipio, u.comuna, NULL, u.sector, u.es_informal, u.id_protegido,
       (SELECT count(*) FROM ayudas a JOIN programa_atributos pa ON pa.programa_id = a.programa_id
        WHERE a.id_protegido = u.id_protegido AND a.sintetico = 1 AND pa.unidad_beneficiaria = 'negocio'),
       (SELECT sum(a.monto) FROM ayudas a JOIN programa_atributos pa ON pa.programa_id = a.programa_id
        WHERE a.id_protegido = u.id_protegido AND a.sintetico = 1 AND pa.unidad_beneficiaria = 'negocio')
FROM unidades_productivas u WHERE u.sintetico = 1;
--> statement-breakpoint
-- Por programa: usuarios con ayuda, pagos, monto y los contratos que lo ejecutan. Real (agregado del tablero) y
-- sintético en filas separadas; no se suman. Celdas de usuarios con menos de 5 personas no se muestran.
CREATE VIEW v_beneficiarios_por_programa AS
WITH ay AS (
    SELECT a.programa_id, CASE WHEN a.sintetico = 1 THEN 'sintetico' ELSE 'real_agregado' END AS origen_datos,
           CASE pa.unidad_beneficiaria WHEN 'negocio' THEN 'negocio' WHEN 'hogar' THEN 'persona_hogar' ELSE 'persona' END AS tipo_usuario,
           CASE WHEN a.es_agregada = 1 THEN a.n_beneficiarios END AS n_agregado, a.id_protegido, a.monto, a.canal
    FROM ayudas a LEFT JOIN programa_atributos pa ON pa.programa_id = a.programa_id
), ct AS (
    SELECT cp.programa_id, count(*) AS contratos, sum(c.valor) AS valor_contratos
    FROM contrato_programa cp JOIN contratos c ON c.id_contrato = cp.contrato_id
    WHERE cp.relacion IN ('ejecuta', 'constituye') GROUP BY 1
)
SELECT ay.programa_id, p.nombre AS programa, s.foco, ay.tipo_usuario, ay.origen_datos,
       CASE WHEN ay.origen_datos = 'sintetico' THEN COUNT(DISTINCT ay.id_protegido) END AS beneficiarios,
       CASE WHEN ay.origen_datos = 'sintetico' THEN COUNT(*) ELSE SUM(ay.n_agregado) END AS pagos,
       SUM(ay.monto) AS monto, group_concat(DISTINCT ay.canal) AS canales,
       COALESCE(ct.contratos, 0) AS contratos, ct.valor_contratos
FROM ay LEFT JOIN programas p ON p.id = ay.programa_id LEFT JOIN programa_seguimiento s ON s.programa_id = ay.programa_id
LEFT JOIN ct ON ct.programa_id = ay.programa_id
GROUP BY ay.programa_id, ay.tipo_usuario, ay.origen_datos
HAVING ay.origen_datos = 'real_agregado' OR COUNT(DISTINCT ay.id_protegido) >= 5;
--> statement-breakpoint
-- Vistas recomendadas para el dashboard (ver docs/seguimiento-para-el-front.md).
-- Subsidios frente a contratación: por programa en Cali, plata que llegó a usuarios vs plata en contratos.
CREATE VIEW v_subsidios_vs_contratacion AS
SELECT s.programa_id, p.nombre AS programa, s.foco,
       s.dispersado_reportado AS a_usuarios_real,
       (SELECT sum(a.monto) FROM ayudas a WHERE a.programa_id = s.programa_id AND a.sintetico = 1) AS a_usuarios_sintetico,
       s.valor_contratos AS en_contratos, s.n_contratos AS contratos, s.pagado_secop AS pagado_en_secop
FROM programa_seguimiento s JOIN programas p ON p.id = s.programa_id
WHERE s.en_cali = 1;
--> statement-breakpoint
-- Demo: subsidios por persona, anonimizado (programas por persona × rango de plata), k >= 5.
CREATE VIEW v_demo_subsidios_por_persona AS
WITH pp AS (
  SELECT id_protegido, count(DISTINCT programa_id) AS programas, sum(monto) AS monto
  FROM ayudas WHERE sintetico = 1 AND id_protegido IS NOT NULL GROUP BY 1
)
SELECT CASE WHEN programas >= 3 THEN '3 o más' ELSE CAST(programas AS TEXT) END AS programas_por_persona,
       CASE WHEN monto < 1000000 THEN '1. menos de $1 M' WHEN monto < 3000000 THEN '2. $1 M a $3 M'
            WHEN monto < 5000000 THEN '3. $3 M a $5 M' ELSE '4. $5 M o más' END AS rango_de_plata,
       count(*) AS personas, sum(monto) AS monto, round(avg(monto)) AS promedio_por_persona
FROM pp GROUP BY 1, 2 HAVING count(*) >= 5;
--> statement-breakpoint
-- Demo: subsidios por comuna (barrio), k >= 5.
CREATE VIEW v_demo_subsidios_por_comuna AS
SELECT a.municipio, a.comuna, count(DISTINCT a.id_protegido) AS personas,
       count(DISTINCT CASE WHEN pa.unidad_beneficiaria = 'negocio' THEN a.id_protegido END) AS negocios,
       count(*) AS ayudas, sum(a.monto) AS monto, round(sum(a.monto) / count(DISTINCT a.id_protegido)) AS plata_por_persona
FROM ayudas a LEFT JOIN programa_atributos pa ON pa.programa_id = a.programa_id
WHERE a.sintetico = 1
GROUP BY 1, 2 HAVING count(DISTINCT a.id_protegido) >= 5;
--> statement-breakpoint
-- Demo: personas que reciben dos programas a la vez, k >= 5.
CREATE VIEW v_demo_combinaciones_programas AS
WITH pp AS (SELECT DISTINCT id_protegido, programa_id FROM ayudas WHERE sintetico = 1 AND id_protegido IS NOT NULL)
SELECT x.programa_id AS programa_a, y.programa_id AS programa_b, count(*) AS personas_en_los_dos
FROM pp x JOIN pp y ON y.id_protegido = x.id_protegido AND y.programa_id > x.programa_id
GROUP BY 1, 2 HAVING count(*) >= 5;
