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
    fuente              TEXT NOT NULL CHECK (fuente IN ('resolucion','csv','api','secop','agregado','whatsapp')),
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
    origen              TEXT NOT NULL,           -- tablero_cali, palabra_clave, nacional_cali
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
    confianza           REAL,
    metodo_clasificacion TEXT,                   -- nombre, texto, manual
    -- archivo local
    ruta_local          TEXT,
    sha256              TEXT,
    paginas             INTEGER,
    tiene_texto         INTEGER,                 -- 0 = escaneado, necesita OCR
    resumen_texto       TEXT                     -- primeros caracteres, para revisión
);

CREATE TABLE IF NOT EXISTS verificaciones (
    contrato_id         TEXT NOT NULL REFERENCES contratos(id_contrato),
    regla               TEXT NOT NULL,
    resultado           TEXT NOT NULL CHECK (resultado IN ('cumple','no_cumple','sin_info','no_aplica')),
    esperado            TEXT,
    observado           TEXT,
    detalle             TEXT,
    calculado_en        TEXT DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (contrato_id, regla)
);

-- ------------------------------------------------------------ alertas

CREATE TABLE IF NOT EXISTS alertas (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    ayuda_id            TEXT REFERENCES ayudas(id),
    contrato_id         TEXT REFERENCES contratos(id_contrato),
    tipo                TEXT NOT NULL,
    severidad           TEXT NOT NULL DEFAULT 'media' CHECK (severidad IN ('baja','media','alta')),
    estado              TEXT NOT NULL DEFAULT 'abierta'
                        CHECK (estado IN ('abierta','en_revision','resuelta','descartada')),
    detalle             TEXT,
    creada              TEXT DEFAULT CURRENT_TIMESTAMP,
    CHECK (ayuda_id IS NOT NULL OR contrato_id IS NOT NULL)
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
GROUP BY 1, 2, 3, 4, 5, 6
HAVING SUM(COALESCE(a.n_beneficiarios, 1)) >= 5;

-- NOTA: la definición de v_publico_ayudas de arriba queda SUSTITUIDA por la de la migración
-- migrations/0001_k_anonimato_personas_distintas.sql (k >= 5 personas distintas por celda, no filas),
-- y esta a su vez por migrations/0003_k_anonimato_solo_id_protegido.sql: las individuales cuentan
-- solo por id_protegido distinto (sin el fallback 'ayuda:' || id). 0003 también redefine
-- v_publico_contratos.con_alertas (solo alertas sin ayuda_id y no resueltas ni descartadas).
-- Definición de 0001 (histórica):
-- CREATE VIEW v_publico_ayudas AS
-- SELECT a.municipio,
--        p.nombre                      AS programa,
--        e.nombre                      AS entidad,
--        e.tipo                        AS tipo_entidad,
--        a.estado,
--        substr(a.fecha, 1, 7)         AS mes,
--        COUNT(DISTINCT CASE WHEN a.es_agregada = 0 THEN COALESCE(a.id_protegido, 'ayuda:' || a.id) END)
--          + COALESCE(SUM(CASE WHEN a.es_agregada = 1 THEN a.n_beneficiarios END), 0) AS beneficiarios,
--        SUM(a.monto)                  AS monto
-- FROM ayudas a
-- JOIN entidades e ON e.id = a.entidad_id
-- LEFT JOIN programas p ON p.id = a.programa_id
-- GROUP BY 1, 2, 3, 4, 5, 6
-- HAVING COUNT(DISTINCT CASE WHEN a.es_agregada = 0 THEN COALESCE(a.id_protegido, 'ayuda:' || a.id) END)
--          + COALESCE(SUM(CASE WHEN a.es_agregada = 1 THEN a.n_beneficiarios END), 0) >= 5;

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
