CREATE TABLE `agregados_geo` (
	`programa_id` text,
	`estado_fuente` text,
	`lat` real,
	`lng` real,
	`n` integer,
	FOREIGN KEY (`programa_id`) REFERENCES `programas`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `alertas` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`ayuda_id` text,
	`contrato_id` text,
	`tipo` text NOT NULL,
	`severidad` text DEFAULT 'media' NOT NULL,
	`estado` text DEFAULT 'abierta' NOT NULL,
	`detalle` text,
	`creada` text DEFAULT CURRENT_TIMESTAMP,
	FOREIGN KEY (`ayuda_id`) REFERENCES `ayudas`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`contrato_id`) REFERENCES `contratos`(`id_contrato`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "alertas_severidad_check" CHECK("alertas"."severidad" IN ('baja','media','alta')),
	CONSTRAINT "alertas_estado_check" CHECK("alertas"."estado" IN ('abierta','en_revision','resuelta','descartada')),
	CONSTRAINT "alertas_referencia_check" CHECK("alertas"."ayuda_id" IS NOT NULL OR "alertas"."contrato_id" IS NOT NULL)
);
--> statement-breakpoint
CREATE INDEX `ix_alerta_contrato` ON `alertas` (`contrato_id`);--> statement-breakpoint
CREATE TABLE `api_consumidores` (
	`id` text PRIMARY KEY NOT NULL,
	`nombre` text NOT NULL,
	`correo` text NOT NULL,
	`organizacion` text,
	`uso_declarado` text,
	`estado` text DEFAULT 'pendiente' NOT NULL,
	`cuota_diaria` integer,
	`creado_en` text DEFAULT CURRENT_TIMESTAMP,
	`verificado_en` text,
	CONSTRAINT "api_consumidores_estado_check" CHECK("api_consumidores"."estado" IN ('pendiente','activo','suspendido'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `api_consumidores_correo_unique` ON `api_consumidores` (`correo`);--> statement-breakpoint
CREATE TABLE `api_tokens` (
	`id` text PRIMARY KEY NOT NULL,
	`consumidor_id` text NOT NULL,
	`hash` text NOT NULL,
	`nombre` text,
	`scopes` text DEFAULT '["publico"]' NOT NULL,
	`creado_en` text DEFAULT CURRENT_TIMESTAMP,
	`ultimo_uso` text,
	`revocado_en` text,
	`expira_en` text,
	FOREIGN KEY (`consumidor_id`) REFERENCES `api_consumidores`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `ix_api_tokens_consumidor` ON `api_tokens` (`consumidor_id`);--> statement-breakpoint
CREATE TABLE `api_verificaciones` (
	`codigo_hash` text PRIMARY KEY NOT NULL,
	`consumidor_id` text NOT NULL,
	`expira_en` text NOT NULL,
	`usado_en` text,
	FOREIGN KEY (`consumidor_id`) REFERENCES `api_consumidores`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `ayudas` (
	`id` text PRIMARY KEY NOT NULL,
	`id_protegido` text,
	`entidad_id` text NOT NULL,
	`programa_id` text,
	`monto` real,
	`tipo` text,
	`fecha` text,
	`fuente` text NOT NULL,
	`fuente_id` text,
	`estado` text DEFAULT 'reportada' NOT NULL,
	`estado_fuente` text,
	`municipio` text,
	`comuna` text,
	`es_agregada` integer DEFAULT 0 NOT NULL,
	`n_beneficiarios` integer,
	FOREIGN KEY (`id_protegido`) REFERENCES `beneficiarios`(`id_protegido`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`entidad_id`) REFERENCES `entidades`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`programa_id`) REFERENCES `programas`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`fuente_id`) REFERENCES `fuentes`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "ayudas_fuente_check" CHECK("ayudas"."fuente" IN ('resolucion','csv','api','secop','agregado','whatsapp')),
	CONSTRAINT "ayudas_estado_check" CHECK("ayudas"."estado" IN ('reportada','confirmada','verificada','en_disputa'))
);
--> statement-breakpoint
CREATE INDEX `ix_ayuda_programa` ON `ayudas` (`programa_id`);--> statement-breakpoint
CREATE TABLE `beneficiarios` (
	`id_protegido` text PRIMARY KEY NOT NULL,
	`nombre_normalizado` text,
	`municipio` text NOT NULL,
	`comuna` text,
	`telefono_hash` text,
	`creado_en` text DEFAULT CURRENT_TIMESTAMP
);
--> statement-breakpoint
CREATE TABLE `confirmaciones` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`ayuda_id` text NOT NULL,
	`canal` text NOT NULL,
	`respuesta` text NOT NULL,
	`monto_reportado` real,
	`fecha` text NOT NULL,
	FOREIGN KEY (`ayuda_id`) REFERENCES `ayudas`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "confirmaciones_canal_check" CHECK("confirmaciones"."canal" IN ('whatsapp','sms','ivr','web','presencial')),
	CONSTRAINT "confirmaciones_respuesta_check" CHECK("confirmaciones"."respuesta" IN ('todo','menos','nada'))
);
--> statement-breakpoint
CREATE TABLE `contratos` (
	`id_contrato` text PRIMARY KEY NOT NULL,
	`referencia` text,
	`proceso` text,
	`entidad_id` text,
	`programa_id` text,
	`contratista` text,
	`documento_contratista` text,
	`tipo_contrato` text,
	`modalidad` text,
	`objeto` text,
	`valor` real,
	`valor_facturado` real,
	`valor_pagado` real,
	`fecha_firma` text,
	`fecha_inicio` text,
	`fecha_fin` text,
	`estado` text,
	`municipio` text,
	`departamento` text,
	`url_proceso` text,
	`origen` text NOT NULL,
	`valor_tablero` real,
	`fuente_id` text,
	FOREIGN KEY (`entidad_id`) REFERENCES `entidades`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`programa_id`) REFERENCES `programas`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`fuente_id`) REFERENCES `fuentes`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `documentos` (
	`id_documento` text PRIMARY KEY NOT NULL,
	`contrato_id` text,
	`proceso` text,
	`nombre_archivo` text,
	`extension` text,
	`tamano` integer,
	`fecha_carga` text,
	`url` text,
	`etapa` text,
	`categoria` text,
	`periodo` text,
	`cuota` integer,
	`confianza` real,
	`metodo_clasificacion` text,
	`ruta_local` text,
	`sha256` text,
	`paginas` integer,
	`tiene_texto` integer,
	`resumen_texto` text,
	FOREIGN KEY (`contrato_id`) REFERENCES `contratos`(`id_contrato`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `ix_doc_contrato` ON `documentos` (`contrato_id`);--> statement-breakpoint
CREATE INDEX `ix_doc_categoria` ON `documentos` (`categoria`);--> statement-breakpoint
CREATE TABLE `entidades` (
	`id` text PRIMARY KEY NOT NULL,
	`nombre` text NOT NULL,
	`tipo` text NOT NULL,
	`nit` text,
	`municipio` text,
	`departamento` text,
	`orden` text,
	CONSTRAINT "entidades_tipo_check" CHECK("entidades"."tipo" IN ('alcaldia','gobernacion','nacion','privado','operador_pago','camara_comercio','otro_publico'))
);
--> statement-breakpoint
CREATE TABLE `fuentes` (
	`id` text PRIMARY KEY NOT NULL,
	`nombre` text NOT NULL,
	`tipo` text NOT NULL,
	`url` text,
	`fecha_corte` text,
	`descargada_en` text,
	`sha256` text,
	CONSTRAINT "fuentes_tipo_check" CHECK("fuentes"."tipo" IN ('api','csv','secop','resolucion','web','formulario','whatsapp'))
);
--> statement-breakpoint
CREATE TABLE `pagos` (
	`contrato_id` text NOT NULL,
	`id_pago` text NOT NULL,
	`numero_factura` text,
	`fecha_factura` text,
	`valor_total` real,
	`valor_a_pagar` real,
	`estado` text,
	`pago_confirmado` integer,
	`fecha_estimada_pago` text,
	PRIMARY KEY(`contrato_id`, `id_pago`),
	FOREIGN KEY (`contrato_id`) REFERENCES `contratos`(`id_contrato`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `posibles_duplicados` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id_protegido_a` text NOT NULL,
	`id_protegido_b` text NOT NULL,
	`metodo` text NOT NULL,
	`score` real,
	`estado` text DEFAULT 'pendiente',
	FOREIGN KEY (`id_protegido_a`) REFERENCES `beneficiarios`(`id_protegido`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`id_protegido_b`) REFERENCES `beneficiarios`(`id_protegido`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "posibles_duplicados_estado_check" CHECK("posibles_duplicados"."estado" IN ('pendiente','confirmado','descartado'))
);
--> statement-breakpoint
CREATE TABLE `programas` (
	`id` text PRIMARY KEY NOT NULL,
	`nombre` text NOT NULL,
	`entidad_id` text,
	`operador_id` text,
	`municipio` text,
	`tipo_apoyo` text,
	`poblacion` text,
	`incluye_informales` integer,
	`monto_anunciado` real,
	`norma` text,
	`fecha_inicio` text,
	`fecha_fin` text,
	`fuente_id` text,
	`url_referencia` text,
	FOREIGN KEY (`entidad_id`) REFERENCES `entidades`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`operador_id`) REFERENCES `entidades`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`fuente_id`) REFERENCES `fuentes`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `reportes_ciudadanos` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`canal` text NOT NULL,
	`municipio` text,
	`comuna` text,
	`programa_id` text,
	`ayuda_id` text,
	`texto` text NOT NULL,
	`telefono_hash` text,
	`estado` text DEFAULT 'nuevo' NOT NULL,
	`creado_en` text DEFAULT CURRENT_TIMESTAMP,
	FOREIGN KEY (`programa_id`) REFERENCES `programas`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`ayuda_id`) REFERENCES `ayudas`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "reportes_ciudadanos_canal_check" CHECK("reportes_ciudadanos"."canal" IN ('whatsapp','web','sms')),
	CONSTRAINT "reportes_ciudadanos_estado_check" CHECK("reportes_ciudadanos"."estado" IN ('nuevo','revisado','convertido_alerta','descartado'))
);
--> statement-breakpoint
CREATE TABLE `unidades_productivas` (
	`id` text PRIMARY KEY NOT NULL,
	`id_protegido` text,
	`municipio` text NOT NULL,
	`comuna` text,
	`sector` text,
	`es_informal` integer,
	`tipo_puesto` text,
	`nivel_afectacion` text,
	`fuente_id` text,
	FOREIGN KEY (`id_protegido`) REFERENCES `beneficiarios`(`id_protegido`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`fuente_id`) REFERENCES `fuentes`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `verificaciones` (
	`contrato_id` text NOT NULL,
	`regla` text NOT NULL,
	`resultado` text NOT NULL,
	`esperado` text,
	`observado` text,
	`detalle` text,
	`calculado_en` text DEFAULT CURRENT_TIMESTAMP,
	PRIMARY KEY(`contrato_id`, `regla`),
	FOREIGN KEY (`contrato_id`) REFERENCES `contratos`(`id_contrato`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "verificaciones_resultado_check" CHECK("verificaciones"."resultado" IN ('cumple','no_cumple','sin_info','no_aplica'))
);

--> statement-breakpoint
-- Vistas públicas (copiadas de docs/esquema-original.sql; k-anonimato >= 5).
CREATE VIEW IF NOT EXISTS v_publico_ayudas AS
SELECT a.municipio,
       p.nombre                      AS programa,
       e.nombre                      AS entidad,
       e.tipo                        AS tipo_entidad,
       a.estado,
       substr(a.fecha, 1, 7)         AS mes,
       SUM(COALESCE(a.n_beneficiarios, 1)) AS beneficiarios,
       SUM(a.monto)                  AS monto
FROM ayudas a
JOIN entidades e ON e.id = a.entidad_id
LEFT JOIN programas p ON p.id = a.programa_id
GROUP BY 1, 2, 3, 4, 5, 6
HAVING SUM(COALESCE(a.n_beneficiarios, 1)) >= 5;
--> statement-breakpoint
CREATE VIEW IF NOT EXISTS v_publico_contratos AS
SELECT c.municipio, e.nombre AS entidad, e.tipo AS tipo_entidad, c.tipo_contrato,
       COUNT(*) AS contratos, SUM(c.valor) AS valor, SUM(c.valor_pagado) AS pagado,
       SUM(CASE WHEN EXISTS (SELECT 1 FROM alertas al WHERE al.contrato_id = c.id_contrato
                             AND al.estado = 'abierta') THEN 1 ELSE 0 END) AS con_alertas
FROM contratos c LEFT JOIN entidades e ON e.id = c.entidad_id
GROUP BY 1, 2, 3, 4;
