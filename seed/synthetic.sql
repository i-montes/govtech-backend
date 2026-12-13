-- Datos sintéticos mínimos para pruebas (no son datos reales).
--
-- Tokens de prueba (hash = hex(HMAC-SHA256(clave = TOKEN_PEPPER de .dev.vars.example, mensaje = secreto))):
--   cuota 3 (solo prueba de rate limit):
--     vrd_testtoken0000001_FAKE-secret-uno-000000000000000000000000000
--   cuota 100000 (pruebas de auth y datos):
--     vrd_testtoken0000002_FAKE-secret-dos-000000000000000000000000000

INSERT INTO fuentes (id, nombre, tipo, url, fecha_corte) VALUES
  ('fuente_sintetica_api', 'API sintética de subsidios', 'api', 'https://example.org/api', '2026-09-01'),
  ('fuente_sintetica_secop', 'SECOP sintético', 'secop', 'https://example.org/secop', '2026-09-01');

INSERT INTO entidades (id, nombre, tipo, municipio, departamento) VALUES
  ('ent_cali', 'Alcaldía de Cali (sintética)', 'alcaldia', 'Cali', 'Valle del Cauca'),
  ('ent_jamundi', 'Alcaldía de Jamundí (sintética)', 'alcaldia', 'Jamundí', 'Valle del Cauca'),
  ('ent_operador', 'Operador de pago (sintético)', 'operador_pago', 'Cali', 'Valle del Cauca');

INSERT INTO programas (id, nombre, entidad_id, operador_id, municipio, tipo_apoyo, poblacion, fuente_id) VALUES
  ('prog_cali', 'Fondo Solidario Sintético Cali', 'ent_cali', 'ent_operador', 'Cali', 'transferencia', 'informales', 'fuente_sintetica_api'),
  ('prog_jamundi', 'Apoyo Sintético Jamundí', 'ent_jamundi', NULL, 'Jamundí', 'transferencia', 'damnificados', 'fuente_sintetica_api');

-- Beneficiario sintético con campos PII: la API pública nunca debe exponer estos valores.
INSERT INTO beneficiarios (id_protegido, nombre_normalizado, municipio, comuna, telefono_hash) VALUES
  ('bnf_sintetico_pii_1', 'persona sintetica pii', 'Cali', '15', 'telhash_sintetico_pii_1');

-- Una sola persona con 5 ayudas en una misma celda (Yumbo): cuenta como 1 beneficiario, así que
-- v_publico_ayudas debe ocultarla (k-anonimato por personas distintas, no por filas).
INSERT INTO beneficiarios (id_protegido, nombre_normalizado, municipio, comuna, telefono_hash) VALUES
  ('bnf_sintetico_yumbo_1', 'persona sintetica yumbo', 'Yumbo', '1', 'telhash_sintetico_yumbo_1');

-- Siete beneficiarios sintéticos más de Cali (id_protegido falso de 64 hex), uno por ayuda: la vista
-- cuenta las ayudas individuales solo por id_protegido distinto (R20), así que cada una necesita el suyo.
INSERT INTO beneficiarios (id_protegido, nombre_normalizado, municipio, comuna, telefono_hash) VALUES
  ('ca11000000000000000000000000000000000000000000000000000000000002', NULL, 'Cali', NULL, NULL),
  ('ca11000000000000000000000000000000000000000000000000000000000003', NULL, 'Cali', NULL, NULL),
  ('ca11000000000000000000000000000000000000000000000000000000000004', NULL, 'Cali', NULL, NULL),
  ('ca11000000000000000000000000000000000000000000000000000000000005', NULL, 'Cali', NULL, NULL),
  ('ca11000000000000000000000000000000000000000000000000000000000006', NULL, 'Cali', NULL, NULL),
  ('ca11000000000000000000000000000000000000000000000000000000000007', NULL, 'Cali', NULL, NULL),
  ('ca11000000000000000000000000000000000000000000000000000000000008', NULL, 'Cali', NULL, NULL);

-- Celda de 8 beneficiarios distintos en Cali (visible en v_publico_ayudas). ayuda_cali_1 lleva
-- bnf_sintetico_pii_1 (UPDATE más abajo); las otras 7, un beneficiario sintético cada una.
INSERT INTO ayudas (id, id_protegido, entidad_id, programa_id, monto, tipo, fecha, fuente, fuente_id, estado, municipio, departamento, divipola) VALUES
  ('ayuda_cali_1', NULL, 'ent_cali', 'prog_cali', 500000, 'transferencia', '2026-09-05', 'api', 'fuente_sintetica_api', 'confirmada', 'Cali', 'VALLE DEL CAUCA', '76001'),
  ('ayuda_cali_2', 'ca11000000000000000000000000000000000000000000000000000000000002', 'ent_cali', 'prog_cali', 500000, 'transferencia', '2026-09-06', 'api', 'fuente_sintetica_api', 'confirmada', 'Cali', 'VALLE DEL CAUCA', '76001'),
  ('ayuda_cali_3', 'ca11000000000000000000000000000000000000000000000000000000000003', 'ent_cali', 'prog_cali', 500000, 'transferencia', '2026-09-07', 'api', 'fuente_sintetica_api', 'confirmada', 'Cali', 'VALLE DEL CAUCA', '76001'),
  ('ayuda_cali_4', 'ca11000000000000000000000000000000000000000000000000000000000004', 'ent_cali', 'prog_cali', 500000, 'transferencia', '2026-09-08', 'api', 'fuente_sintetica_api', 'confirmada', 'Cali', 'VALLE DEL CAUCA', '76001'),
  ('ayuda_cali_5', 'ca11000000000000000000000000000000000000000000000000000000000005', 'ent_cali', 'prog_cali', 500000, 'transferencia', '2026-09-09', 'api', 'fuente_sintetica_api', 'confirmada', 'Cali', 'VALLE DEL CAUCA', '76001'),
  ('ayuda_cali_6', 'ca11000000000000000000000000000000000000000000000000000000000006', 'ent_cali', 'prog_cali', 500000, 'transferencia', '2026-09-10', 'api', 'fuente_sintetica_api', 'confirmada', 'Cali', 'VALLE DEL CAUCA', '76001'),
  ('ayuda_cali_7', 'ca11000000000000000000000000000000000000000000000000000000000007', 'ent_cali', 'prog_cali', 500000, 'transferencia', '2026-09-11', 'api', 'fuente_sintetica_api', 'confirmada', 'Cali', 'VALLE DEL CAUCA', '76001'),
  ('ayuda_cali_8', 'ca11000000000000000000000000000000000000000000000000000000000008', 'ent_cali', 'prog_cali', 500000, 'transferencia', '2026-09-12', 'api', 'fuente_sintetica_api', 'confirmada', 'Cali', 'VALLE DEL CAUCA', '76001');

-- Celda de Yumbo: 5 ayudas individuales de la misma persona (1 beneficiario distinto; oculta).
INSERT INTO ayudas (id, id_protegido, entidad_id, programa_id, monto, tipo, fecha, fuente, fuente_id, estado, municipio, departamento, divipola) VALUES
  ('ayuda_yumbo_1', 'bnf_sintetico_yumbo_1', 'ent_cali', 'prog_cali', 100000, 'transferencia', '2026-09-15', 'api', 'fuente_sintetica_api', 'confirmada', 'Yumbo', 'VALLE DEL CAUCA', '76892'),
  ('ayuda_yumbo_2', 'bnf_sintetico_yumbo_1', 'ent_cali', 'prog_cali', 100000, 'transferencia', '2026-09-16', 'api', 'fuente_sintetica_api', 'confirmada', 'Yumbo', 'VALLE DEL CAUCA', '76892'),
  ('ayuda_yumbo_3', 'bnf_sintetico_yumbo_1', 'ent_cali', 'prog_cali', 100000, 'transferencia', '2026-09-17', 'api', 'fuente_sintetica_api', 'confirmada', 'Yumbo', 'VALLE DEL CAUCA', '76892'),
  ('ayuda_yumbo_4', 'bnf_sintetico_yumbo_1', 'ent_cali', 'prog_cali', 100000, 'transferencia', '2026-09-18', 'api', 'fuente_sintetica_api', 'confirmada', 'Yumbo', 'VALLE DEL CAUCA', '76892'),
  ('ayuda_yumbo_5', 'bnf_sintetico_yumbo_1', 'ent_cali', 'prog_cali', 100000, 'transferencia', '2026-09-19', 'api', 'fuente_sintetica_api', 'confirmada', 'Yumbo', 'VALLE DEL CAUCA', '76892');

-- Celda de Palmira: 5 ayudas individuales sin id_protegido (como llegaban por import antes de R20).
-- No cuentan como personas: 0 beneficiarios distintos, la celda queda oculta.
INSERT INTO ayudas (id, entidad_id, programa_id, monto, tipo, fecha, fuente, fuente_id, estado, municipio, departamento, divipola) VALUES
  ('ayuda_palmira_1', 'ent_cali', 'prog_cali', 100000, 'transferencia', '2026-09-15', 'csv', 'fuente_sintetica_api', 'confirmada', 'Palmira', 'VALLE DEL CAUCA', '76520'),
  ('ayuda_palmira_2', 'ent_cali', 'prog_cali', 100000, 'transferencia', '2026-09-16', 'csv', 'fuente_sintetica_api', 'confirmada', 'Palmira', 'VALLE DEL CAUCA', '76520'),
  ('ayuda_palmira_3', 'ent_cali', 'prog_cali', 100000, 'transferencia', '2026-09-17', 'csv', 'fuente_sintetica_api', 'confirmada', 'Palmira', 'VALLE DEL CAUCA', '76520'),
  ('ayuda_palmira_4', 'ent_cali', 'prog_cali', 100000, 'transferencia', '2026-09-18', 'csv', 'fuente_sintetica_api', 'confirmada', 'Palmira', 'VALLE DEL CAUCA', '76520'),
  ('ayuda_palmira_5', 'ent_cali', 'prog_cali', 100000, 'transferencia', '2026-09-19', 'csv', 'fuente_sintetica_api', 'confirmada', 'Palmira', 'VALLE DEL CAUCA', '76520');

-- Celda de 3 beneficiarios en Jamundí (debe quedar oculta por k-anonimato).
INSERT INTO ayudas (id, entidad_id, programa_id, monto, tipo, fecha, fuente, fuente_id, estado, municipio, departamento, divipola) VALUES
  ('ayuda_jamundi_1', 'ent_jamundi', 'prog_jamundi', 300000, 'transferencia', '2026-09-05', 'api', 'fuente_sintetica_api', 'reportada', 'Jamundí', 'VALLE DEL CAUCA', '76364'),
  ('ayuda_jamundi_2', 'ent_jamundi', 'prog_jamundi', 300000, 'transferencia', '2026-09-06', 'api', 'fuente_sintetica_api', 'reportada', 'Jamundí', 'VALLE DEL CAUCA', '76364'),
  ('ayuda_jamundi_3', 'ent_jamundi', 'prog_jamundi', 300000, 'transferencia', '2026-09-07', 'api', 'fuente_sintetica_api', 'reportada', 'Jamundí', 'VALLE DEL CAUCA', '76364');

INSERT INTO contratos (id_contrato, referencia, proceso, entidad_id, programa_id, contratista, tipo_contrato, modalidad, objeto, valor, valor_facturado, valor_pagado, fecha_firma, estado, municipio, departamento, origen, fuente_id) VALUES
  ('CO1.PCCNTR.9000001', 'SINT-001-2026', 'CO1.BDOS.9000001', 'ent_cali', 'prog_cali', 'Contratista Sintético SAS', 'Prestación de servicios', 'Contratación directa', 'Servicio sintético de atención a damnificados', 10000000, 6000000, 4000000, '2026-08-20', 'En ejecución', 'Cali', 'Valle del Cauca', 'tablero_cali', 'fuente_sintetica_secop'),
  ('CO1.PCCNTR.9000002', 'SINT-002-2026', 'CO1.BDOS.9000002', 'ent_jamundi', 'prog_jamundi', 'Obras Sintéticas SAS', 'Obra', 'Licitación pública', 'Obra sintética de reparación', 50000000, 20000000, 20000000, '2026-08-25', 'En ejecución', 'Jamundí', 'Valle del Cauca', 'palabra_clave', 'fuente_sintetica_secop');

INSERT INTO pagos (contrato_id, id_pago, numero_factura, fecha_factura, valor_total, valor_a_pagar, estado, pago_confirmado, fecha_estimada_pago) VALUES
  ('CO1.PCCNTR.9000001', 'pago_1', 'F-001', '2026-09-01', 3000000, 3000000, 'Pagada', 1, '2026-09-10'),
  ('CO1.PCCNTR.9000001', 'pago_2', 'F-002', '2026-10-01', 3000000, 1000000, 'Pendiente', 0, '2026-10-10'),
  ('CO1.PCCNTR.9000002', 'pago_1', 'F-101', '2026-09-15', 20000000, 20000000, 'Pagada', 1, '2026-09-25');

INSERT INTO documentos (id_documento, contrato_id, proceso, nombre_archivo, extension, tamano, fecha_carga, etapa, categoria, periodo, cuota, ruta_local, sha256, paginas, tiene_texto) VALUES
  ('doc_sintetico_1', 'CO1.PCCNTR.9000001', 'CO1.BDOS.9000001', 'informe_contratista_2026-09.pdf', 'pdf', 12345, '2026-09-30', 'ejecucion', 'informe_contratista', '2026-09', 1, 'documentos/CO1.PCCNTR.9000001/doc_sintetico_1.pdf', 'aa00000000000000000000000000000000000000000000000000000000000000', 3, 1),
  -- Sin objeto en R2: /v1/documentos/doc_sintetico_2/archivo responde 404.
  ('doc_sintetico_2', 'CO1.PCCNTR.9000002', 'CO1.BDOS.9000002', 'cronograma.xlsx', 'xlsx', 2048, '2026-09-30', 'ejecucion', 'otro', '2026-09', NULL, NULL, NULL, NULL, 0);

UPDATE ayudas SET id_protegido = 'bnf_sintetico_pii_1' WHERE id = 'ayuda_cali_1';

-- Diseño parte 2 (/public/transparencia): el seguimiento del programa de Cali, su contrato y dos medidas.
INSERT INTO programa_seguimiento (programa_id, foco, en_cali, valor_contratos, n_contratos, pagado_secop, que_se_puede_seguir, pasos_si, pasos_aplican, falta, calculado_en) VALUES
  ('prog_cali', 'reactivacion_negocios', 1, 10000000, 1, 4000000, 'anuncio: sí · norma: sí · asignación: no · presupuesto: no · compromiso: no · giro: no aplica · contrato: sí · ejecución: parcial · pagos: sí · entrega: sí · confirmación: pendiente', 5, 10, 'asignación: no se encontró el acto sintético', '2026-09-30T12:00:00Z');
INSERT INTO contrato_programa (contrato_id, programa_id, relacion) VALUES ('CO1.PCCNTR.9000001', 'prog_cali', 'ejecuta');
INSERT INTO contrato_alcance (contrato_id, alcance) VALUES ('CO1.PCCNTR.9000001', 'apoyo_afectados_sismo');
INSERT INTO verificaciones (contrato_id, regla, resultado) VALUES
  ('CO1.PCCNTR.9000001', 'M1', 'cumple'),
  ('CO1.PCCNTR.9000002', 'M8', 'no_cumple');

INSERT INTO alertas (contrato_id, tipo, severidad, estado, detalle) VALUES
  ('CO1.PCCNTR.9000001', 'pago_sin_informe', 'media', 'abierta', 'Alerta sintética: pago 2 sin informe del contratista');

-- Alerta sobre una ayuda (no un contrato): nunca sale por /v1/alertas ni cuenta en /public/alertas.
INSERT INTO alertas (ayuda_id, tipo, severidad, estado, detalle) VALUES
  ('ayuda_cali_1', 'ayuda_no_recibida', 'alta', 'abierta', 'Alerta sintética de ayuda: detalle_alerta_ayuda');

-- Alerta mixta (contrato y ayuda): tampoco se publica (R11), ni en /v1 ni en /public.
INSERT INTO alertas (contrato_id, ayuda_id, tipo, severidad, estado, detalle) VALUES
  ('CO1.PCCNTR.9000001', 'ayuda_cali_2', 'alerta_mixta', 'baja', 'abierta', 'Alerta sintética mixta: PII-ALERTA-MIXTA');

-- Alerta mixta abierta sobre CO1.PCCNTR.9000002: no es publicable (R11), así que ese contrato no
-- cuenta en con_alertas de v_publico_contratos (R21): /public/indicadores da con_alertas 1, no 2.
INSERT INTO alertas (contrato_id, ayuda_id, tipo, severidad, estado, detalle) VALUES
  ('CO1.PCCNTR.9000002', 'ayuda_jamundi_1', 'alerta_mixta', 'baja', 'abierta', 'Alerta sintética mixta del contrato 2');

INSERT INTO api_consumidores (id, nombre, correo, organizacion, uso_declarado, estado, cuota_diaria, verificado_en) VALUES
  ('cons_test_0001', 'Consumidor de prueba (cuota baja)', 'cuota-baja@example.org', 'Pruebas', 'Prueba de rate limit', 'activo', 3, '2026-09-01 00:00:00'),
  ('cons_test_0002', 'Consumidor de prueba (cuota alta)', 'cuota-alta@example.org', 'Pruebas', 'Pruebas de auth y datos', 'activo', 100000, '2026-09-01 00:00:00');

INSERT INTO api_tokens (id, consumidor_id, hash, nombre, scopes) VALUES
  ('testtoken0000001', 'cons_test_0001', '3fd962476f66ca5aa5c1d4017647036973c13fa5d6e0db6543bc04de1eabab9b', 'token de prueba (cuota 3)', '["publico"]'),
  ('testtoken0000002', 'cons_test_0002', 'aaa39310156cc15ad99a7606f1e158107384da8898032143c011a6fb4c847058', 'token de prueba (cuota 100000)', '["publico"]');
