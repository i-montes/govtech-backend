CREATE TABLE `cifras_oficiales` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`clave` text NOT NULL,
	`municipio` text NOT NULL,
	`divipola` text,
	`programa_id` text,
	`programa_nombre` text NOT NULL,
	`indicador` text NOT NULL,
	`valor` real NOT NULL,
	`fecha_dato` text,
	`fuente_nombre` text NOT NULL,
	`fuente_url` text NOT NULL,
	`cita` text NOT NULL,
	`revisada_en` text NOT NULL,
	`modelo` text,
	FOREIGN KEY (`programa_id`) REFERENCES `programas`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "cifras_oficiales_indicador_check" CHECK("cifras_oficiales"."indicador" IN ('beneficiarios','monto'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ux_cifra_oficial_clave` ON `cifras_oficiales` (`clave`);--> statement-breakpoint
CREATE INDEX `ix_cifra_oficial_municipio` ON `cifras_oficiales` (`municipio`);--> statement-breakpoint
ALTER TABLE `alertas` ADD `alertado_por` text;--> statement-breakpoint
ALTER TABLE `alertas` ADD `fuente_nombre` text;--> statement-breakpoint
ALTER TABLE `alertas` ADD `fuente_url` text;--> statement-breakpoint
ALTER TABLE `alertas` ADD `fuente_fecha` text;