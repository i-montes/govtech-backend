CREATE TABLE `alertas_historial` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`alerta_id` integer NOT NULL,
	`titulo` text NOT NULL,
	`descripcion_publica` text,
	`fecha_evento` text NOT NULL,
	FOREIGN KEY (`alerta_id`) REFERENCES `alertas`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `ix_historial_alerta` ON `alertas_historial` (`alerta_id`);--> statement-breakpoint
CREATE TABLE `auditorias` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`ayuda_id` text NOT NULL,
	`monto_auditado` real,
	`resultado` text NOT NULL,
	`auditor` text,
	`fecha_auditoria` text NOT NULL,
	FOREIGN KEY (`ayuda_id`) REFERENCES `ayudas`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "auditorias_resultado_check" CHECK("auditorias"."resultado" IN ('conforme','con_diferencias','no_conforme'))
);
--> statement-breakpoint
CREATE INDEX `ix_auditoria_ayuda` ON `auditorias` (`ayuda_id`);--> statement-breakpoint
CREATE TABLE `comunas` (
	`municipio` text NOT NULL,
	`comuna` text NOT NULL,
	`nombre` text,
	PRIMARY KEY(`municipio`, `comuna`)
);
--> statement-breakpoint
CREATE TABLE `consentimientos` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id_protegido` text NOT NULL,
	`autorizado` integer NOT NULL,
	`finalidad` text NOT NULL,
	`version_politica` text NOT NULL,
	`fecha` text NOT NULL,
	FOREIGN KEY (`id_protegido`) REFERENCES `beneficiarios`(`id_protegido`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `ix_consentimiento_benef` ON `consentimientos` (`id_protegido`);--> statement-breakpoint
CREATE TABLE `elegibilidad` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id_protegido` text NOT NULL,
	`programa_id` text NOT NULL,
	`estado` text NOT NULL,
	`motivo` text,
	`fecha_evaluacion` text NOT NULL,
	FOREIGN KEY (`id_protegido`) REFERENCES `beneficiarios`(`id_protegido`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`programa_id`) REFERENCES `programas`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "elegibilidad_estado_check" CHECK("elegibilidad"."estado" IN ('elegible','no_elegible','pendiente'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ux_elegibilidad` ON `elegibilidad` (`id_protegido`,`programa_id`);--> statement-breakpoint
CREATE TABLE `verificaciones_beneficiario` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`id_protegido` text NOT NULL,
	`programa_id` text NOT NULL,
	`resultado` text NOT NULL,
	`motivo` text,
	`bloqueo_validado` integer DEFAULT 0 NOT NULL,
	`fecha` text NOT NULL,
	FOREIGN KEY (`id_protegido`) REFERENCES `beneficiarios`(`id_protegido`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`programa_id`) REFERENCES `programas`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "verificaciones_beneficiario_resultado_check" CHECK("verificaciones_beneficiario"."resultado" IN ('compatible','incompatible','duplicado','sin_info'))
);
--> statement-breakpoint
CREATE INDEX `ix_verif_benef` ON `verificaciones_beneficiario` (`id_protegido`);--> statement-breakpoint
ALTER TABLE `alertas` ADD `referencia_publica` text;--> statement-breakpoint
ALTER TABLE `alertas` ADD `municipio` text;--> statement-breakpoint
ALTER TABLE `alertas` ADD `comuna` text;--> statement-breakpoint
ALTER TABLE `alertas` ADD `programa_id` text;--> statement-breakpoint
ALTER TABLE `alertas` ADD `titulo` text;--> statement-breakpoint
ALTER TABLE `alertas` ADD `descripcion_publica` text;--> statement-breakpoint
ALTER TABLE `alertas` ADD `estado_entrega` text;--> statement-breakpoint
ALTER TABLE `alertas` ADD `proximo_paso` text;--> statement-breakpoint
ALTER TABLE `alertas` ADD `detalle_disponible` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `alertas` ADD `actualizada` text;--> statement-breakpoint
CREATE UNIQUE INDEX `ux_alerta_referencia` ON `alertas` (`referencia_publica`);--> statement-breakpoint
ALTER TABLE `ayudas` ADD `negocio_id` text;--> statement-breakpoint
ALTER TABLE `ayudas` ADD `referencia_origen` text;--> statement-breakpoint
ALTER TABLE `beneficiarios` ADD `tipo_beneficiario` text;--> statement-breakpoint
ALTER TABLE `programas` ADD `descripcion` text;--> statement-breakpoint
ALTER TABLE `programas` ADD `estado` text;--> statement-breakpoint
ALTER TABLE `unidades_productivas` ADD `estado` text;