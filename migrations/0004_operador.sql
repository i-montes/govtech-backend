CREATE TABLE `codigos_acceso` (
	`id` text PRIMARY KEY NOT NULL,
	`usuario_id` text NOT NULL,
	`codigo_hash` text NOT NULL,
	`expira_en` text NOT NULL,
	`intentos` integer DEFAULT 0 NOT NULL,
	`usado_en` text,
	`creado_en` text NOT NULL,
	`origen` text,
	FOREIGN KEY (`usuario_id`) REFERENCES `usuarios`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "codigos_acceso_intentos_check" CHECK("codigos_acceso"."intentos" BETWEEN 0 AND 3)
);
--> statement-breakpoint
CREATE INDEX `codigos_acceso_usuario_creado_idx` ON `codigos_acceso` (`usuario_id`,`creado_en`);--> statement-breakpoint
CREATE TABLE `compatibilidad_reglas` (
	`version` integer NOT NULL,
	`ya_recibio` text NOT NULL,
	`va_a_recibir` text NOT NULL,
	`resultado` text NOT NULL,
	PRIMARY KEY(`version`, `ya_recibio`, `va_a_recibir`),
	FOREIGN KEY (`version`) REFERENCES `compatibilidad_versiones`(`version`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`ya_recibio`) REFERENCES `tipos_apoyo`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`va_a_recibir`) REFERENCES `tipos_apoyo`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "compatibilidad_reglas_resultado_check" CHECK("compatibilidad_reglas"."resultado" IN ('compatible','incompatible'))
);
--> statement-breakpoint
CREATE TABLE `compatibilidad_versiones` (
	`version` integer PRIMARY KEY NOT NULL,
	`publicada_en` text NOT NULL,
	`huella` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `contadores_solicitud` (
	`id` text PRIMARY KEY NOT NULL,
	`intentos` integer DEFAULT 0 NOT NULL,
	`expira_en` text NOT NULL,
	CONSTRAINT "contadores_solicitud_intentos_check" CHECK("contadores_solicitud"."intentos" BETWEEN 0 AND 3)
);
--> statement-breakpoint
CREATE TABLE `dispositivos` (
	`id` text PRIMARY KEY NOT NULL,
	`usuario_id` text NOT NULL,
	`huella_hash` text NOT NULL,
	`estado` text DEFAULT 'pendiente' NOT NULL,
	`creado_en` text NOT NULL,
	`aprobado_en` text,
	FOREIGN KEY (`usuario_id`) REFERENCES `usuarios`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "dispositivos_estado_check" CHECK("dispositivos"."estado" IN ('pendiente','aprobado','rechazado','desactivado'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `dispositivos_usuario_huella_uq` ON `dispositivos` (`usuario_id`,`huella_hash`);--> statement-breakpoint
CREATE TABLE `entregas_jornada` (
	`id` text PRIMARY KEY NOT NULL,
	`jornada_id` text NOT NULL,
	`usuario_id` text NOT NULL,
	`id_protegido` text NOT NULL,
	`color` text NOT NULL,
	`creado_en` text NOT NULL,
	FOREIGN KEY (`jornada_id`) REFERENCES `jornadas`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`usuario_id`) REFERENCES `usuarios`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "entregas_jornada_color_check" CHECK("entregas_jornada"."color" IN ('verde','amarillo'))
);
--> statement-breakpoint
CREATE INDEX `entregas_jornada_jornada_idx` ON `entregas_jornada` (`jornada_id`);--> statement-breakpoint
CREATE TABLE `jornada_operadores` (
	`jornada_id` text NOT NULL,
	`usuario_id` text NOT NULL,
	PRIMARY KEY(`jornada_id`, `usuario_id`),
	FOREIGN KEY (`jornada_id`) REFERENCES `jornadas`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`usuario_id`) REFERENCES `usuarios`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `jornadas` (
	`id` text PRIMARY KEY NOT NULL,
	`punto_id` text NOT NULL,
	`tipo_apoyo_id` text NOT NULL,
	`fecha` text NOT NULL,
	`hora_inicio` text NOT NULL,
	`hora_fin` text NOT NULL,
	`cantidad_por_persona` integer DEFAULT 1 NOT NULL,
	`cupo` integer NOT NULL,
	`tope_amarillos` integer DEFAULT 3 NOT NULL,
	`compatibilidad_version` integer NOT NULL,
	`clave_lista` text NOT NULL,
	`estado` text DEFAULT 'programada' NOT NULL,
	FOREIGN KEY (`punto_id`) REFERENCES `puntos`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`tipo_apoyo_id`) REFERENCES `tipos_apoyo`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`compatibilidad_version`) REFERENCES `compatibilidad_versiones`(`version`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "jornadas_estado_check" CHECK("jornadas"."estado" IN ('programada','abierta','cerrada'))
);
--> statement-breakpoint
CREATE INDEX `jornadas_fecha_idx` ON `jornadas` (`fecha`);--> statement-breakpoint
CREATE TABLE `lista_jornada` (
	`jornada_id` text NOT NULL,
	`clave` text NOT NULL,
	`id_protegido` text NOT NULL,
	`nombre_enmascarado` text NOT NULL,
	`documento_enmascarado` text NOT NULL,
	`historial` text DEFAULT '[]' NOT NULL,
	PRIMARY KEY(`jornada_id`, `clave`),
	FOREIGN KEY (`jornada_id`) REFERENCES `jornadas`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`id_protegido`) REFERENCES `beneficiarios`(`id_protegido`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `puntos` (
	`id` text PRIMARY KEY NOT NULL,
	`entidad_id` text,
	`nombre` text NOT NULL,
	`municipio` text,
	`comuna` text,
	FOREIGN KEY (`entidad_id`) REFERENCES `entidades`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `sesiones` (
	`id` text PRIMARY KEY NOT NULL,
	`usuario_id` text NOT NULL,
	`dispositivo_id` text NOT NULL,
	`jornada_id` text,
	`hash` text NOT NULL,
	`expira_en` text NOT NULL,
	`revocada_en` text,
	`creado_en` text NOT NULL,
	FOREIGN KEY (`usuario_id`) REFERENCES `usuarios`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`dispositivo_id`) REFERENCES `dispositivos`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`jornada_id`) REFERENCES `jornadas`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `sesiones_usuario_idx` ON `sesiones` (`usuario_id`);--> statement-breakpoint
CREATE TABLE `tipos_apoyo` (
	`id` text PRIMARY KEY NOT NULL,
	`nombre` text NOT NULL,
	`unidad` text
);
--> statement-breakpoint
CREATE TABLE `usuarios` (
	`id` text PRIMARY KEY NOT NULL,
	`rol` text NOT NULL,
	`entidad_id` text,
	`nombre` text NOT NULL,
	`documento_hash` text NOT NULL,
	`tipo_documento` text NOT NULL,
	`fecha_expedicion_hash` text NOT NULL,
	`telefono` text NOT NULL,
	`estado` text DEFAULT 'activo' NOT NULL,
	`bloqueado_hasta` text,
	`es_demo` integer DEFAULT 0 NOT NULL,
	`creado_en` text NOT NULL,
	FOREIGN KEY (`entidad_id`) REFERENCES `entidades`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "usuarios_rol_check" CHECK("usuarios"."rol" IN ('operador','funcionario','veeduria')),
	CONSTRAINT "usuarios_tipo_documento_check" CHECK("usuarios"."tipo_documento" IN ('CC','PPT','PA')),
	CONSTRAINT "usuarios_estado_check" CHECK("usuarios"."estado" IN ('activo','desactivado')),
	CONSTRAINT "usuarios_es_demo_check" CHECK("usuarios"."es_demo" IN (0,1))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `usuarios_documento_hash_unique` ON `usuarios` (`documento_hash`);--> statement-breakpoint
CREATE UNIQUE INDEX `usuarios_telefono_unique` ON `usuarios` (`telefono`);