CREATE TABLE `consultas_whatsapp` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`telefono_hash` text NOT NULL,
	`id_protegido` text,
	`resultado` text NOT NULL,
	`creada_en` text NOT NULL,
	CONSTRAINT "consultas_whatsapp_resultado_check" CHECK("consultas_whatsapp"."resultado" IN ('respondida','no_coincide','datos_invalidos','sin_ayudas'))
);
--> statement-breakpoint
CREATE TABLE `notificaciones` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`ayuda_id` text,
	`id_protegido` text,
	`tipo` text NOT NULL,
	`plantilla` text,
	`twilio_sid` text,
	`estado` text DEFAULT 'en_cola' NOT NULL,
	`error` text,
	`programada_para` text,
	`creada_en` text NOT NULL,
	`actualizada_en` text,
	FOREIGN KEY (`ayuda_id`) REFERENCES `ayudas`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "notificaciones_tipo_check" CHECK("notificaciones"."tipo" IN ('pago_registrado','recordatorio','acuse','respuesta_consulta')),
	CONSTRAINT "notificaciones_estado_check" CHECK("notificaciones"."estado" IN ('en_cola','enviado','entregado','leido','fallido','simulado'))
);
--> statement-breakpoint
CREATE INDEX `ix_notif_ayuda` ON `notificaciones` (`ayuda_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `ux_notif_sid` ON `notificaciones` (`twilio_sid`);--> statement-breakpoint
CREATE TABLE `seguimiento_confirmacion` (
	`ayuda_id` text PRIMARY KEY NOT NULL,
	`estado` text DEFAULT 'pendiente' NOT NULL,
	`avisos` integer DEFAULT 0 NOT NULL,
	`ultimo_aviso_en` text,
	`proximo_aviso_en` text,
	`cerrada_en` text,
	FOREIGN KEY (`ayuda_id`) REFERENCES `ayudas`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "seguimiento_confirmacion_estado_check" CHECK("seguimiento_confirmacion"."estado" IN ('pendiente','confirmada','sin_respuesta','sin_telefono','revocado'))
);
--> statement-breakpoint
CREATE INDEX `ix_seg_conf_proximo` ON `seguimiento_confirmacion` (`estado`,`proximo_aviso_en`);--> statement-breakpoint
ALTER TABLE `beneficiarios` ADD `telefono_cifrado` text;