CREATE TABLE `bitacora_accesos` (
	`id` text PRIMARY KEY NOT NULL,
	`usuario_id` text,
	`evento` text NOT NULL,
	`origen` text NOT NULL,
	`creado_en` text NOT NULL,
	FOREIGN KEY (`usuario_id`) REFERENCES `usuarios`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "bitacora_accesos_evento_check" CHECK("bitacora_accesos"."evento" IN ('codigo_solicitado','codigo_fallido','ingreso','bloqueo','cierre'))
);
--> statement-breakpoint
CREATE INDEX `bitacora_accesos_creado_idx` ON `bitacora_accesos` (`creado_en`);--> statement-breakpoint
CREATE INDEX `bitacora_accesos_usuario_idx` ON `bitacora_accesos` (`usuario_id`);--> statement-breakpoint
CREATE TABLE `codigos_panel` (
	`id` text PRIMARY KEY NOT NULL,
	`usuario_id` text NOT NULL,
	`codigo_hash` text NOT NULL,
	`expira_en` text NOT NULL,
	`intentos` integer DEFAULT 0 NOT NULL,
	`usado_en` text,
	`creado_en` text NOT NULL,
	`origen` text,
	FOREIGN KEY (`usuario_id`) REFERENCES `usuarios`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "codigos_panel_intentos_check" CHECK("codigos_panel"."intentos" BETWEEN 0 AND 3)
);
--> statement-breakpoint
CREATE INDEX `codigos_panel_usuario_creado_idx` ON `codigos_panel` (`usuario_id`,`creado_en`);--> statement-breakpoint
CREATE TABLE `sesiones_panel` (
	`id` text PRIMARY KEY NOT NULL,
	`usuario_id` text NOT NULL,
	`hash` text NOT NULL,
	`expira_en` text NOT NULL,
	`revocada_en` text,
	`creado_en` text NOT NULL,
	FOREIGN KEY (`usuario_id`) REFERENCES `usuarios`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `sesiones_panel_usuario_idx` ON `sesiones_panel` (`usuario_id`);--> statement-breakpoint
ALTER TABLE `usuarios` ADD `correo` text;--> statement-breakpoint
CREATE UNIQUE INDEX `usuarios_correo_uq` ON `usuarios` (`correo`) WHERE "usuarios"."correo" IS NOT NULL;