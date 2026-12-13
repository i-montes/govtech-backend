CREATE TABLE `actos_asignacion` (
	`programa_id` text NOT NULL,
	`n` integer NOT NULL,
	`documento_id` text,
	`contrato_id` text,
	`acto` text,
	`pasaje` text,
	`tipo` text,
	`probabilidad` real,
	`metodo` text,
	PRIMARY KEY(`programa_id`, `n`),
	FOREIGN KEY (`programa_id`) REFERENCES `programas`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `ix_actos_tipo` ON `actos_asignacion` (`tipo`);