ALTER TABLE `beneficiarios` ADD `bienvenida_estado` text;--> statement-breakpoint
ALTER TABLE `beneficiarios` ADD `bienvenida_en` text;--> statement-breakpoint
ALTER TABLE `beneficiarios` ADD `bienvenida_intentos` integer DEFAULT 0 NOT NULL;