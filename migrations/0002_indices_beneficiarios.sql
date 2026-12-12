CREATE INDEX `ix_alerta_ayuda` ON `alertas` (`ayuda_id`);--> statement-breakpoint
CREATE INDEX `ix_ayuda_beneficiario` ON `ayudas` (`id_protegido`);--> statement-breakpoint
CREATE INDEX `ix_benef_municipio` ON `beneficiarios` (`municipio`);--> statement-breakpoint
CREATE INDEX `ix_benef_telefono` ON `beneficiarios` (`telefono_hash`);--> statement-breakpoint
CREATE INDEX `ix_confirmacion_ayuda` ON `confirmaciones` (`ayuda_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `ux_dup_par` ON `posibles_duplicados` (`id_protegido_a`,`id_protegido_b`);--> statement-breakpoint
CREATE INDEX `ix_dup_b` ON `posibles_duplicados` (`id_protegido_b`);