-- Esquema del registro único de apoyos y contratación por el sismo del 10 de agosto de 2026.
-- Parte del esquema base (entidades, beneficiarios, ayudas, confirmaciones, alertas) y lo
-- extiende con procedencia (fuentes), programas, unidades productivas, contratación SECOP
-- (contratos, pagos, documentos), verificaciones de cumplimiento y agregados públicos.
-- SQLite; los tipos son compatibles con Postgres salvo AUTOINCREMENT.

PRAGMA foreign_keys = ON;

-- ------------------------------------------------------------ catálogos

CREATE TABLE IF NOT EXISTS fuentes (
    id              TEXT PRIMARY KEY,          -- ej. 'cali_api_subsidios', 'secop_jbjy-vk9h'
    nombre          TEXT NOT NULL,
    tipo            TEXT NOT NULL CHECK (tipo IN ('api','csv','secop','resolucion','web','formulario','whatsapp')),
    url             TEXT,
    fecha_corte     TEXT,                      -- corte que declara la fuente
    descargada_en   TEXT,                      -- cuándo la trajimos
    sha256          TEXT                       -- huella del archivo crudo, para auditar cambios
);

CREATE TABLE IF NOT EXISTS entidades (
    id              TEXT PRIMARY KEY,          -- NIT si existe; si no, slug
    nombre          TEXT NOT NULL,
    tipo            TEXT NOT NULL CHECK (tipo IN ('alcaldia','gobernacion','nacion','privado',
                                                  'operador_pago','camara_comercio','otro_publico')),
    nit             TEXT,
    municipio       TEXT,
    departamento    TEXT,
    orden           TEXT                       -- Nacional / Territorial (SECOP)
);

-- Un programa es una oferta concreta de apoyo: "Fondo Solidario Cali", "Apoyos económicos MOVI".
CREATE TABLE IF NOT EXISTS programas (
    id              TEXT PRIMARY KEY,
    nombre          TEXT NOT NULL,
    entidad_id      TEXT REFERENCES entidades(id),   -- quien financia / responde
    operador_id     TEXT REFERENCES entidades(id),   -- quien entrega (MOVI, SuperGIROS, gremio)
    municipio       TEXT,                             -- NULL = varios
    tipo_apoyo      TEXT,                             -- transferencia, credito, especie, alivio_tributario, obra
    poblacion       TEXT,                             -- informales, mipymes, damnificados...
    incluye_informales INTEGER,                       -- 1/0/NULL (desconocido)
    monto_anunciado REAL,
    norma           TEXT,                             -- decreto / resolución que lo crea
    fecha_inicio    TEXT,
    fecha_fin       TEXT,
    fuente_id       TEXT REFERENCES fuentes(id),
    url_referencia  TEXT
);

-- ------------------------------------------------------------ personas (sin PII en claro)

-- id_protegido = HMAC(documento, sal secreta). nombre_normalizado sirve para el cruce de
-- duplicados y vive solo en la bóveda interna: nunca se publica ni sale de este nivel.
CREATE TABLE IF NOT EXISTS beneficiarios (
    id_protegido        TEXT PRIMARY KEY,
    nombre_normalizado  TEXT,
    municipio           TEXT NOT NULL,
    comuna              TEXT,
    telefono_hash       TEXT,
    creado_en           TEXT DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS unidades_productivas (
    id                  TEXT PRIMARY KEY,
    id_protegido        TEXT REFERENCES beneficiarios(id_protegido),
    municipio           TEXT NOT NULL,
    comuna              TEXT,
    sector              TEXT,                    -- CIIU o categoría libre
    es_informal         INTEGER,
    tipo_puesto         TEXT,                    -- ambulante, estacionario, tienda, local
    nivel_afectacion    TEXT,                    -- leve, moderada, grave, total
    fuente_id           TEXT REFERENCES fuentes(id)
);

CREATE TABLE IF NOT EXISTS posibles_duplicados (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    id_protegido_a      TEXT NOT NULL REFERENCES beneficiarios(id_protegido),
    id_protegido_b      TEXT NOT NULL REFERENCES beneficiarios(id_protegido),
    metodo              TEXT NOT NULL,           -- mismo_telefono, nombre_similar+municipio...
    score               REAL,
    estado              TEXT DEFAULT 'pendiente' CHECK (estado IN ('pendiente','confirmado','descartado'))
);

-- ------------------------------------------------------------ apoyos

-- Una ayuda puede ser individual (id_protegido) o agregada (n_beneficiarios), porque hoy
-- las fuentes públicas sólo publican totales por operador / comuna.
CREATE TABLE IF NOT EXISTS ayudas (
    id                  TEXT PRIMARY KEY,
    id_protegido        TEXT REFERENCES beneficiarios(id_protegido),
    entidad_id          TEXT NOT NULL REFERENCES entidades(id),
    programa_id         TEXT REFERENCES programas(id),
    monto               REAL,
    tipo                TEXT,                    -- transferencia, especie, credito...
    fecha               TEXT,
    fuente              TEXT NOT NULL CHECK (fuente IN ('resolucion','csv','api','secop','agregado','whatsapp','sintetico')),
    fuente_id           TEXT REFERENCES fuentes(id),
    estado              TEXT NOT NULL DEFAULT 'reportada'
                        CHECK (estado IN ('reportada','confirmada','verificada','en_disputa')),
    estado_fuente       TEXT,                    -- lo que dice la fuente ('PAGADO', 'CONFIRMADA')
    municipio           TEXT,
    comuna              TEXT,
    es_agregada         INTEGER NOT NULL DEFAULT 0,
    n_beneficiarios     INTEGER                  -- sólo si es_agregada
);

CREATE TABLE IF NOT EXISTS confirmaciones (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    ayuda_id            TEXT NOT NULL REFERENCES ayudas(id),
    canal               TEXT NOT NULL CHECK (canal IN ('whatsapp','sms','ivr','web','presencial')),
    respuesta           TEXT NOT NULL CHECK (respuesta IN ('todo','menos','nada')),
    monto_reportado     REAL,
    fecha               TEXT NOT NULL
);

-- ------------------------------------------------------------ contratación (SECOP II)

CREATE TABLE IF NOT EXISTS contratos (
    id_contrato         TEXT PRIMARY KEY,        -- CO1.PCCNTR.x
    referencia          TEXT,                    -- 4163.001.26.1.413-2026
    proceso             TEXT,                    -- CO1.BDOS.x
    entidad_id          TEXT REFERENCES entidades(id),
    programa_id         TEXT REFERENCES programas(id),
    contratista         TEXT,                    -- dato público de SECOP
    documento_contratista TEXT,
    tipo_contrato       TEXT,
    modalidad           TEXT,
    justificacion_modalidad TEXT,                -- 'Contratos interadministrativos', etc.
    objeto              TEXT,
    valor               REAL,
    valor_facturado     REAL,
    valor_pagado        REAL,
    fecha_firma         TEXT,
    fecha_inicio        TEXT,
    fecha_fin           TEXT,
    estado              TEXT,
    municipio           TEXT,
    departamento        TEXT,
    url_proceso         TEXT,
    origen              TEXT NOT NULL,           -- tablero_cali, entidad_cali, menciona_cali, nacional_valle, apoyos_cali
    canaliza_apoyos     INTEGER DEFAULT 0,       -- M10: el objeto es entregar apoyos (transferencias, ayudas, bonos)
    operador_mencionado TEXT,                    -- M10: operador de pago nombrado en sus documentos (MOVII, SUPERGIROS...)
    valor_tablero       REAL,                    -- valor según el tablero de la alcaldía
    fuente_id           TEXT REFERENCES fuentes(id)
);

CREATE TABLE IF NOT EXISTS pagos (                -- facturas de SECOP (ibyt-yi2f)
    contrato_id         TEXT NOT NULL REFERENCES contratos(id_contrato),
    id_pago             TEXT NOT NULL,
    numero_factura      TEXT,
    fecha_factura       TEXT,
    valor_total         REAL,
    valor_a_pagar       REAL,
    estado              TEXT,
    pago_confirmado     INTEGER,
    fecha_estimada_pago TEXT,
    fecha_entrega       TEXT,                    -- día en que se radicó la factura en SECOP: sus soportes se cargan ese mismo día
    radicado            TEXT,
    PRIMARY KEY (contrato_id, id_pago)
);

CREATE TABLE IF NOT EXISTS documentos (
    id_documento        TEXT PRIMARY KEY,
    contrato_id         TEXT REFERENCES contratos(id_contrato),
    proceso             TEXT,
    nombre_archivo      TEXT,
    extension           TEXT,
    tamano              INTEGER,
    fecha_carga         TEXT,
    url                 TEXT,
    -- clasificación
    etapa               TEXT,                    -- precontractual, contractual, ejecucion, modificacion, cierre, otro
    categoria           TEXT,                    -- informe_contratista, cuenta_cobro, poliza...
    periodo             TEXT,                    -- YYYY-MM al que corresponde (informes, cobros)
    cuota               INTEGER,                 -- número de cuota / pago si el nombre lo trae
    confianza           REAL,                    -- de la categoría: regla (0-0.95) o probabilidad de Jev
    confianza_etapa     REAL,                    -- probabilidad de Jev sumada sobre las categorías de la misma etapa
    metodo_clasificacion TEXT,                   -- nombre, texto, jev, jev_etapa (Jev sólo está seguro de la etapa), manual
    -- archivo local
    ruta_local          TEXT,
    sha256              TEXT,
    paginas             INTEGER,
    tiene_texto         INTEGER,                 -- 0 = escaneado, necesita OCR
    resumen_texto       TEXT                     -- primeros caracteres, para revisión
);

CREATE TABLE IF NOT EXISTS verificaciones (     -- resultado de cada medida (M1..M13) por objeto
    objeto_tipo         TEXT NOT NULL CHECK (objeto_tipo IN ('contrato','ayuda','programa','contratista','giro')),
    objeto_id           TEXT NOT NULL,
    regla               TEXT NOT NULL,           -- M1, M2...
    resultado           TEXT NOT NULL CHECK (resultado IN ('cumple','no_cumple','sin_info','no_aplica')),
    esperado            TEXT,
    observado           TEXT,
    detalle             TEXT,
    calculado_en        TEXT DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (objeto_tipo, objeto_id, regla)
);

-- Campos sacados del texto de los documentos (valor a pagar, periodo, IBC, beneficiarios...).
CREATE TABLE IF NOT EXISTS extracciones (
    id_documento        TEXT NOT NULL REFERENCES documentos(id_documento),
    campo               TEXT NOT NULL,
    valor_num           REAL,
    valor_txt           TEXT,
    contexto            TEXT,                    -- fragmento del texto de donde salió
    metodo              TEXT DEFAULT 'regex',
    PRIMARY KEY (id_documento, campo)
);

-- Otros contratos de los mismos contratistas (cualquier entidad), para medir doble contratación (M9).
CREATE TABLE IF NOT EXISTS otros_contratos (
    id_contrato         TEXT PRIMARY KEY,
    documento_contratista TEXT,
    entidad             TEXT,
    tipo_contrato       TEXT,
    valor               REAL,
    fecha_inicio        TEXT,
    fecha_fin           TEXT,
    objeto              TEXT
);

-- ------------------------------------------------------------ flujo de la plata (Sankey)

-- Cada fila es una arista del flujo: de dónde sale la plata, a dónde llega, en qué etapa y con
-- qué evidencia. Los nodos son entidades, contratistas, operadores o grupos de beneficiarios.
CREATE TABLE IF NOT EXISTS flujos (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    origen_id           TEXT NOT NULL,
    origen_nombre       TEXT,
    origen_tipo         TEXT,                    -- nacion, gobernacion, alcaldia, contratista, operador_pago, privado, beneficiarios
    destino_id          TEXT NOT NULL,
    destino_nombre      TEXT,
    destino_tipo        TEXT,
    etapa               TEXT NOT NULL CHECK (etapa IN ('planeado','asignado','contratado','pagado','girado','recibido')),
    tipo                TEXT,                    -- plan_accion_costo (sólo en etapa planeado), presupuesto, giro_nacion, convenio_interadministrativo, contrato, subcontrato, dispersion, donacion, brecha_*
    monto               REAL,
    n_beneficiarios     INTEGER,
    fecha               TEXT,
    evidencia_tipo      TEXT,                    -- contrato, documento, fuente, ayuda
    evidencia_id        TEXT,
    confianza           REAL                     -- 1 = dato estructurado; <1 = extraído de texto
);
CREATE INDEX IF NOT EXISTS ix_flujo_origen ON flujos(origen_id);
CREATE INDEX IF NOT EXISTS ix_flujo_destino ON flujos(destino_id);

-- ------------------------------------------------------------ alertas

CREATE TABLE IF NOT EXISTS alertas (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    ayuda_id            TEXT REFERENCES ayudas(id),
    contrato_id         TEXT REFERENCES contratos(id_contrato),
    programa_id         TEXT REFERENCES programas(id),
    tipo                TEXT NOT NULL,           -- regla que la generó (M1..M13)
    severidad           TEXT NOT NULL DEFAULT 'media' CHECK (severidad IN ('baja','media','alta')),
    estado              TEXT NOT NULL DEFAULT 'abierta'
                        CHECK (estado IN ('abierta','en_revision','resuelta','descartada')),
    detalle             TEXT,
    creada              TEXT DEFAULT CURRENT_TIMESTAMP,
    CHECK (ayuda_id IS NOT NULL OR contrato_id IS NOT NULL OR programa_id IS NOT NULL)
);

-- ------------------------------------------------------------ publicación (sólo agregados)

CREATE TABLE IF NOT EXISTS agregados_geo (       -- puntos de calor ya agregados por la fuente
    programa_id         TEXT REFERENCES programas(id),
    estado_fuente       TEXT,
    lat                 REAL,
    lng                 REAL,
    n                   INTEGER
);

-- Vista pública: nunca baja de 5 beneficiarios por celda (k-anonimato).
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
WHERE a.fuente <> 'sintetico'            -- los sintéticos son para probar el cruce, no se publican
GROUP BY 1, 2, 3, 4, 5, 6
HAVING SUM(COALESCE(a.n_beneficiarios, 1)) >= 5;

CREATE VIEW IF NOT EXISTS v_publico_contratos AS
SELECT c.municipio, e.nombre AS entidad, e.tipo AS tipo_entidad, c.tipo_contrato,
       COUNT(*) AS contratos, SUM(c.valor) AS valor, SUM(c.valor_pagado) AS pagado,
       SUM(CASE WHEN EXISTS (SELECT 1 FROM alertas al WHERE al.contrato_id = c.id_contrato
                             AND al.estado = 'abierta') THEN 1 ELSE 0 END) AS con_alertas
FROM contratos c LEFT JOIN entidades e ON e.id = c.entidad_id
GROUP BY 1, 2, 3, 4;

CREATE INDEX IF NOT EXISTS ix_doc_contrato ON documentos(contrato_id);
CREATE INDEX IF NOT EXISTS ix_doc_categoria ON documentos(categoria);
CREATE INDEX IF NOT EXISTS ix_ayuda_programa ON ayudas(programa_id);
CREATE INDEX IF NOT EXISTS ix_alerta_contrato ON alertas(contrato_id);
CREATE INDEX IF NOT EXISTS ix_otros_doc ON otros_contratos(documento_contratista);
CREATE INDEX IF NOT EXISTS ix_doc_sha ON documentos(sha256);

-- ------------------------------------------------------------ RUD (UNGRD) y CENU (DANE), agregados por municipio

-- Registro Único de Damnificados, agregado por municipio (fuente: datosdelterremoto.org, captura diaria del RUD).
CREATE TABLE IF NOT EXISTS rud_municipio (
    divipola            TEXT,
    departamento        TEXT NOT NULL,
    municipio           TEXT NOT NULL,
    fecha_corte         TEXT NOT NULL,
    familias            INTEGER,
    personas            INTEGER,
    viv_destruidas      INTEGER,
    viv_averiadas       INTEGER,
    viv_habitables      INTEGER,
    viv_nohabitables    INTEGER,
    poblacion_2026      INTEGER,
    tasa_pct            REAL,                     -- personas damnificadas / población
    PRIMARY KEY (departamento, municipio, fecha_corte)
);

-- Censo Económico Nacional Urbano 2024, agregado por municipio (no tiene geografía más fina).
-- Códigos del diccionario oficial DANE (catálogo 917): unit_type 1/5/8 fijo, 2 semifijo,
-- 3 vivienda con actividad económica visible, 6 emplazamiento móvil.
CREATE TABLE IF NOT EXISTS cenu_municipio (
    divipola            TEXT PRIMARY KEY,
    unidades            INTEGER,
    fijo                INTEGER,
    semifijo            INTEGER,
    vivienda            INTEGER,
    movil               INTEGER,
    con_dato_rut        INTEGER,                 -- unidades a las que se les preguntó RUT
    sin_rut             INTEGER,
    con_dato_camara     INTEGER,
    sin_camara          INTEGER,
    con_dato_sexo       INTEGER,
    mujeres             INTEGER,
    con_dato_etnia      INTEGER,
    afro                INTEGER,
    indigena            INTEGER,
    propietario_60_mas  INTEGER,
    comercio            INTEGER,
    servicios           INTEGER,
    industria           INTEGER
);

-- ---------------------------------------------------------------------------------------------
-- Cumplimiento por actividad: una fila por obligación del contrato en cada informe (p09).
-- n = 0 y resultado 'sin_obligaciones' = informe en el que no se pudieron leer obligaciones.
CREATE TABLE IF NOT EXISTS actividades_informe (
    id_documento   TEXT NOT NULL,
    contrato_id    TEXT,
    n              INTEGER NOT NULL,
    obligacion     TEXT,
    gestion        TEXT,
    evidencia      TEXT,
    segmentacion   TEXT,                         -- tabla, texto
    resultado      TEXT,                         -- realizada_con_evidencia, realizada_sin_evidencia, generica, no_requerida, no_reporta, dudoso, celda_vacia, sin_obligaciones
    probabilidad   REAL,
    metodo         TEXT,                         -- jev, codigo
    PRIMARY KEY (id_documento, n)
);

-- Obligaciones de los contratos que ejecutan apoyos, tomadas del texto del contrato (p09b): son las filas `n` de
-- actividades_informe para esos contratos (segmentacion = 'obligaciones_del_contrato')
CREATE TABLE IF NOT EXISTS obligaciones_contrato (
    contrato_id      TEXT NOT NULL,
    n                INTEGER NOT NULL,
    texto            TEXT,
    documento_fuente TEXT,                       -- documento del contrato de donde sale
    probabilidad     REAL,                       -- Jev: es obligación de quien ejecuta
    metodo           TEXT,
    PRIMARY KEY (contrato_id, n)
);

-- Proyectos de inversión y programas de subsidio encontrados en contratos, prensa y normas (p10),
-- con lo que reporta MapaInversiones (DNP) cuando tienen BPIN.
CREATE TABLE IF NOT EXISTS presupuesto_hacienda (    -- ejecución de las rentas reorientadas por proyecto (tablero de Cali, hoja de Hacienda)
    fila_hacienda       INTEGER,
    id_pae              TEXT,                    -- actividad del Plan de Acción Específico a la que el tablero la asocia
    bp                  TEXT,                    -- código del proyecto en el banco de Cali (BP-2600xxxx)
    bpin                TEXT,                    -- BPIN nacional, si se conoce la equivalencia BP → BPIN
    organismo           TEXT,
    concepto            TEXT,
    criterio            TEXT,                    -- cómo la cruzó el tablero (correspondencia directa, pendiente, agrupada)
    asignado            REAL,                    -- COMFIS
    rp                  REAL,                    -- registro presupuestal: plata comprometida
    pagos               REAL,
    agrupado            INTEGER,                 -- 1 = RP y pagos se reportan juntos con otras actividades (no se prorratean)
    tabla               TEXT,                    -- Detalle vinculado, Pendientes
    corte               TEXT,
    fuente_id           TEXT
);

CREATE TABLE IF NOT EXISTS proyectos (
    id                  TEXT PRIMARY KEY,        -- BPIN si lo tiene; si no, 'sinbpin:<n>'
    bpin                TEXT,
    nombre              TEXT,
    programa            TEXT,
    entidad             TEXT,
    municipio           TEXT,
    tipo_apoyo          TEXT,
    poblacion           TEXT,
    monto_anunciado     REAL,
    operador            TEXT,
    norma               TEXT,
    bpin_fuente         TEXT,                    -- de dónde salió el BPIN (secop, ficha, prensa...)
    mi_valor_total      REAL,                    -- MapaInversiones
    mi_valor_ejecutado  REAL,
    mi_fuente_recursos  TEXT,
    mi_estado           TEXT,
    mi_url              TEXT,
    fuente_url          TEXT,
    notas               TEXT
);
CREATE TABLE IF NOT EXISTS contrato_proyecto (   -- SECOP II "BPIN por proceso" (d9na-abhe)
    contrato_id   TEXT NOT NULL,
    bpin          TEXT NOT NULL,
    fuente        TEXT,                          -- secop_bpin, semilla
    PRIMARY KEY (contrato_id, bpin)
);
CREATE INDEX IF NOT EXISTS ix_contrato_proyecto_bpin ON contrato_proyecto(bpin);

-- ---------------------------------------------------------------------------------------------
-- Alcance: qué contratos tienen que ver con subsidios o apoyos directos a afectados (p11b).
CREATE TABLE IF NOT EXISTS contrato_alcance (
    contrato_id    TEXT PRIMARY KEY,
    alcance        TEXT NOT NULL,                -- apoyo_afectados_sismo, subsidio_otro, no_entrega_apoyos, dudoso
    probabilidad   REAL,                         -- de Jev (NULL si lo decidió una regla o la semilla)
    metodo         TEXT,                         -- jev, semilla (proyectos_subsidios.csv), regla_ps_persona_natural
    programa_id    TEXT,                         -- programa de apoyo al que sirve, si se sabe
    motivo         TEXT
);
-- Qué contrato sirve a qué programa (muchos a muchos). relacion: ejecuta, constituye, marco_nacional, otro_territorio.
CREATE TABLE IF NOT EXISTS contrato_programa (
    contrato_id   TEXT NOT NULL,
    programa_id   TEXT NOT NULL,
    relacion      TEXT NOT NULL,
    fuente        TEXT,                          -- semilla_proyectos, semilla_contratos, bpin, contrato
    evidencia     TEXT,
    PRIMARY KEY (contrato_id, programa_id)
);
-- Líneas de apoyo que no están en el catálogo anunciado pero tienen contrato: salen de la semilla de proyectos,
-- del BPIN que paga el contrato o, si no hay más, del contrato mismo (p11b).
CREATE TABLE IF NOT EXISTS programa_derivado (
    programa_id     TEXT PRIMARY KEY,
    nombre          TEXT,
    entidad         TEXT,
    municipio       TEXT,
    en_cali         INTEGER,
    tipo_apoyo      TEXT,
    monto_anunciado REAL,
    norma           TEXT,
    bpin            TEXT,
    fuente_url      TEXT,
    origen          TEXT,                        -- semilla_proyectos, bpin, contrato
    motivo          TEXT
);
-- Una fila por programa de subsidio o apoyo: lo anunciado, lo contratado, lo girado, lo dispersado y lo que falta (p15).
CREATE TABLE IF NOT EXISTS subsidio_resumen (
    programa_id          TEXT PRIMARY KEY,
    nombre               TEXT,
    origen               TEXT,                   -- catalogo (programa anunciado) o derivado (línea identificada por contrato o BPIN)
    entidad              TEXT,
    en_cali              INTEGER,
    tipo_apoyo           TEXT,
    unidad_beneficiaria  TEXT,                   -- hogar, negocio, persona
    operador             TEXT,
    monto_anunciado      REAL,
    girado_nacion        REAL,                   -- giros de la Nación que alimentan el programa (compartido si son varios)
    n_contratos          INTEGER,                -- contratos que lo ejecutan o lo constituyen
    n_contratos_marco    INTEGER,                -- contratos del marco nacional o del mismo programa en otro territorio
    valor_contratos      REAL,
    pagado_secop         REAL,
    n_facturas           INTEGER,                -- facturas radicadas en SECOP II en esos contratos
    n_docs               INTEGER,                -- documentos publicados de esos contratos
    n_docs_ejecucion     INTEGER,                -- de ellos, informes y soportes de ejecución
    beneficiarios_en_docs REAL,                  -- mayor número de beneficiarios que reporta un documento de ejecución
    dispersado_reportado REAL,                   -- lo que la entidad reporta como pagado a beneficiarios (tablero)
    pagos_reportados     INTEGER,
    brecha_sin_soporte   REAL,                   -- dispersado sin contrato ni documento que muestre cómo llegó la plata
    bpin                 TEXT,
    mi_valor_ejecutado   REAL,
    hacienda_asignado    REAL,                   -- rentas reorientadas: asignado a los proyectos BP del programa
    hacienda_comprometido REAL,                  -- registro presupuestal (RP)
    hacienda_pagado      REAL,
    hacienda_detalle     TEXT,                   -- qué filas de Hacienda y si vienen agrupadas
    alertas_abiertas     INTEGER,
    medidas_no_cumple    TEXT,                   -- reglas que no cumple (programa y sus contratos)
    que_se_puede_seguir  TEXT,                   -- «paso: estado» por cada eslabón; estado = sí, no, parcial, no aplica, pendiente
    pasos_si             INTEGER,                -- eslabones con evidencia pública
    pasos_aplican        INTEGER,                -- eslabones que aplican a este programa
    falta                TEXT,                   -- por qué no hay evidencia en cada eslabón que falta
    norma                TEXT,
    fuente_url           TEXT,
    departamento         TEXT,                   -- departamento(s) donde aplica, separados por «; » o «nacional»
    municipio            TEXT,                   -- municipio(s) donde aplica (si se sabe)
    foco                 TEXT,                   -- reactivacion_negocios (núcleo del reto) | apoyo_hogares | otro
    foco_regla           TEXT,                   -- por qué quedó en ese foco
    entrega_detalle      TEXT                    -- evidencia de entrega que no viene de la dispersión (p. ej. hoteles del tablero)
);


-- ------------------------------------------------------------------ línea de tiempo
-- Cumplimiento de cada informe en el tiempo: el mes que reporta (periodo) o, si no lo trae, el mes en que se publicó.
DROP VIEW IF EXISTS v_cumplimiento_en_el_tiempo;
CREATE VIEW v_cumplimiento_en_el_tiempo AS
SELECT a.contrato_id, a.id_documento, d.nombre_archivo, d.categoria, d.cuota,
       COALESCE(d.periodo, substr(d.fecha_carga, 1, 7)) AS mes,
       CASE WHEN d.periodo IS NOT NULL THEN 'periodo reportado' ELSE 'mes de publicación' END AS fuente_del_mes,
       d.fecha_carga AS publicado,
       count(*) AS obligaciones,
       sum(a.resultado = 'realizada_con_evidencia') AS con_evidencia,
       sum(a.resultado = 'realizada_sin_evidencia') AS sin_evidencia,
       sum(a.resultado = 'generica') AS generica,
       sum(a.resultado = 'no_reporta') AS no_reporta,
       round(1.0 * sum(a.resultado IN ('realizada_con_evidencia', 'realizada_sin_evidencia'))
             / nullif(sum(a.resultado IN ('realizada_con_evidencia', 'realizada_sin_evidencia', 'generica', 'no_reporta')), 0), 3) AS pct_cumplimiento
FROM actividades_informe a JOIN documentos d ON d.id_documento = a.id_documento
WHERE a.n > 0
GROUP BY a.contrato_id, a.id_documento;

-- Un evento por fila, con fecha, para pintar la línea de tiempo de un programa o de un contrato.
DROP VIEW IF EXISTS v_linea_tiempo;
DROP VIEW IF EXISTS v_lt_contratos;
DROP VIEW IF EXISTS v_lt_otros;
-- (D1 admite hasta 5 partes por UNION: los eventos van en dos vistas y se unen en v_linea_tiempo)
CREATE VIEW v_lt_contratos AS
SELECT c.fecha_firma AS fecha, 'contrato_firmado' AS evento, cp.programa_id, c.id_contrato AS contrato_id, NULL AS documento_id,
       c.valor AS monto, c.contratista AS detalle
FROM contratos c LEFT JOIN contrato_programa cp ON cp.contrato_id = c.id_contrato AND cp.relacion IN ('ejecuta', 'constituye')
WHERE c.fecha_firma IS NOT NULL
UNION ALL
SELECT c.fecha_inicio, 'contrato_inicia', cp.programa_id, c.id_contrato, NULL, NULL, NULL
FROM contratos c LEFT JOIN contrato_programa cp ON cp.contrato_id = c.id_contrato AND cp.relacion IN ('ejecuta', 'constituye')
WHERE c.fecha_inicio IS NOT NULL
UNION ALL
SELECT c.fecha_fin, 'contrato_termina', cp.programa_id, c.id_contrato, NULL, NULL, NULL
FROM contratos c LEFT JOIN contrato_programa cp ON cp.contrato_id = c.id_contrato AND cp.relacion IN ('ejecuta', 'constituye')
WHERE c.fecha_fin IS NOT NULL;
CREATE VIEW v_lt_otros AS
SELECT v.publicado, 'informe_cumplimiento', cp.programa_id, v.contrato_id, v.id_documento, NULL,
       'mes ' || v.mes || ' · ' || COALESCE(CAST(round(100 * v.pct_cumplimiento) AS INTEGER) || ' % de actividad concreta', 'sin obligaciones juzgables')
FROM v_cumplimiento_en_el_tiempo v
LEFT JOIN contrato_programa cp ON cp.contrato_id = v.contrato_id AND cp.relacion IN ('ejecuta', 'constituye')
UNION ALL
SELECT p.fecha_factura, 'factura', cp.programa_id, p.contrato_id, NULL, p.valor_total, p.estado
FROM pagos p LEFT JOIN contrato_programa cp ON cp.contrato_id = p.contrato_id AND cp.relacion IN ('ejecuta', 'constituye')
WHERE p.fecha_factura IS NOT NULL
UNION ALL
SELECT f.fecha, 'giro', NULL, NULL, NULL, f.monto, f.origen_nombre || ' → ' || f.destino_nombre
FROM flujos f WHERE f.etapa = 'girado' AND f.fecha IS NOT NULL
UNION ALL
SELECT substr(a.fecha, 1, 7) || '-01', 'ayudas_del_mes', a.programa_id, NULL, NULL, sum(a.monto),
       count(*) || ' ayudas' || CASE WHEN max(a.fuente) = 'sintetico' THEN ' (sintéticas)' ELSE '' END
FROM ayudas a WHERE a.fecha IS NOT NULL GROUP BY substr(a.fecha, 1, 7), a.programa_id, a.fuente = 'sintetico'
UNION ALL
SELECT x.fecha_acto, 'acto_' || x.tipo, x.programa_id, x.contrato_id, x.documento_id, NULL, x.acto
FROM actos_asignacion x WHERE x.fecha_acto IS NOT NULL AND x.tipo IN ('asigna_a_beneficiarios', 'aprueba_linea');
CREATE VIEW v_linea_tiempo AS
SELECT t.*,
       CASE WHEN t.fecha < '2026-08-10' OR (t.evento <> 'contrato_termina' AND t.fecha > date('now', '+1 day')) THEN 1 ELSE 0 END AS fecha_dudosa
FROM (SELECT * FROM v_lt_contratos UNION ALL SELECT * FROM v_lt_otros) t;
