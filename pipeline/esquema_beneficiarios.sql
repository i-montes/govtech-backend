-- Tablas del lado de los beneficiarios (p11..p14). Sólo CREATE TABLE IF NOT EXISTS: comun.conectar()
-- aplica este archivo en cada conexión. No toca las tablas de esquema.sql; lo que haría falta como
-- columna nueva en una tabla existente va aquí como tabla anexa con la misma llave.
--
-- Regla de lectura: en estas tablas NO hay veredictos de compatibilidad entre programas. Se guarda
-- lo que dice cada programa, lo que dos programas comparten y qué tan frecuente es cada combinación.

-- ------------------------------------------------------------ p11: catálogo de programas

-- Anexa a `programas` (misma llave). Un programa del catálogo ampliado = una fila.
CREATE TABLE IF NOT EXISTS programa_atributos (
    programa_id             TEXT PRIMARY KEY,   -- = programas.id
    nombre                  TEXT,
    origen                  TEXT,               -- programas_csv | proyectos_subsidios | tablero_cali
    filas_semilla           TEXT,               -- filas (base 0) de proyectos_subsidios.csv que lo describen
    entidad                 TEXT,               -- texto de la fuente
    entidad_id              TEXT,               -- entidades.id
    entidades_norm          TEXT,               -- etiquetas normalizadas, separadas por ';'
    operador                TEXT,               -- texto de la fuente
    operadores_norm         TEXT,               -- etiquetas normalizadas, separadas por ';' (MOVII;SUPERGIROS...)
    municipio               TEXT,               -- texto de la fuente
    territorios_norm        TEXT,               -- etiquetas, separadas por ';' (Cali;Valle del Cauca;ZONA_AFECTADA...)
    nombra_cali             INTEGER,            -- 1 si el texto de municipio nombra a Cali
    tipo_apoyo              TEXT,               -- texto de la fuente
    tipo_apoyo_cat          TEXT,               -- etiquetas por palabras clave, separadas por ';'
    poblacion               TEXT,               -- población objetivo declarada (texto de la fuente)
    poblacion_etiquetas     TEXT,               -- etiquetas por palabras clave, separadas por ';'
    unidad_beneficiaria     TEXT,               -- hogar | negocio | persona | varios_o_no_aplica | dudoso (Jev)
    unidad_prob             REAL,
    unidad_regla            TEXT,               -- la misma lectura hecha por palabras clave (para contrastar)
    monto_programa          REAL,               -- bolsa total anunciada o registrada
    monto_por_beneficiario  REAL,               -- sólo si la fuente lo dice: el código saca los montos del texto y Jev elige
    monto_por_beneficiario_prob REAL,
    monto_por_beneficiario_nota TEXT,           -- fragmento de donde sale
    candidatos_monto        TEXT,               -- JSON con los montos que encontró el código
    norma                   TEXT,
    norma_verificacion      TEXT,               -- qué dice la norma citada según fuente oficial, cuando se revisó
    bpin                    TEXT,
    url_fuente              TEXT,
    notas                   TEXT,
    descripcion_evaluada    TEXT,               -- texto exacto que leyó Jev
    -- ¿la descripción disponible menciona de forma explícita exclusión o condición frente a OTROS apoyos?
    condicion_otros_apoyos  TEXT,               -- exclusion | condicion | no_menciona | dudoso
    condicion_prob          REAL,               -- probabilidad de la opción elegida
    condicion_probabilidades TEXT,              -- JSON con todas las probabilidades
    modelo                  TEXT,
    actualizado_en          TEXT
);

-- Un par (a < b) por fila: qué comparten dos programas. Es un inventario de coincidencias, no un juicio.
CREATE TABLE IF NOT EXISTS programa_pares (
    programa_a              TEXT NOT NULL,
    programa_b              TEXT NOT NULL,
    misma_unidad            INTEGER,            -- 1/0; NULL si alguna unidad es dudosa o no aplica
    unidad_comun            TEXT,
    mismo_municipio         INTEGER,            -- 1 si los dos nombran el mismo municipio
    municipio_comun         TEXT,
    territorio_solapa       INTEGER,            -- 1 si sus ámbitos se solapan (un municipio dentro de un depto. o zona)
    territorio_comun        TEXT,
    mismo_tipo_apoyo        INTEGER,
    tipo_apoyo_comun        TEXT,
    misma_poblacion         INTEGER,            -- comparten al menos una etiqueta de población declarada
    poblacion_comun         TEXT,
    misma_entidad           INTEGER,
    entidad_comun           TEXT,
    mismo_operador          INTEGER,
    operador_comun          TEXT,
    n_coincidencias         INTEGER,            -- cuántas de las seis dimensiones comparten
    alguno_menciona_condicion INTEGER,          -- 1 si alguno de los dos trae condicion_otros_apoyos = exclusion o condicion
    PRIMARY KEY (programa_a, programa_b)
);

-- ------------------------------------------------------------ p12: sintéticos

-- Parámetros con los que se generó la corrida: cuáles son cifra pública y cuáles supuesto.
CREATE TABLE IF NOT EXISTS sint_parametros (
    parametro               TEXT PRIMARY KEY,
    valor                   TEXT,
    clase                   TEXT,               -- cifra_publica | supuesto | derivado
    fuente                  TEXT
);

-- Anexa a `beneficiarios`: todo lo que hay aquí es SINTÉTICO.
CREATE TABLE IF NOT EXISTS sint_beneficiarios (
    id_protegido            TEXT PRIMARY KEY,   -- = beneficiarios.id_protegido = HMAC-SHA256(sal, id_sintetico)
    id_sintetico            TEXT NOT NULL,      -- SINT-P-000001 (no es un documento)
    es_jefe_hogar           INTEGER NOT NULL DEFAULT 0,
    es_propietario          INTEGER NOT NULL DEFAULT 0,
    condicion_vivienda      TEXT,               -- destruida | no_habitable | averiada | habitable (RUD), sólo hogares
    personas_hogar          INTEGER,            -- sólo hogares
    sexo_propietario        TEXT,               -- sólo propietarios (CENU gender)
    etnia_propietario       TEXT,               -- sólo propietarios (CENU ethnic_group_flag)
    comuna_supuesta         INTEGER NOT NULL DEFAULT 1   -- 1 = la comuna sale del reparto por puntos de calor
);

-- Anexa a `unidades_productivas`.
CREATE TABLE IF NOT EXISTS sint_unidades (
    id                      TEXT PRIMARY KEY,   -- = unidades_productivas.id
    unit_type               INTEGER,            -- código CENU (1 fijo, 2 semifijo, 3 vivienda con actividad, 6 móvil)
    rut                     TEXT,               -- si | no | sin_dato (a los móviles el CENU no les pregunta)
    camara_comercio         TEXT,               -- si | no | sin_dato
    afectada                INTEGER,            -- 1 si está entre las afectadas del censo de afectación económica
    pidio_capital_semilla   INTEGER
);

-- Anexa a `ayudas`: marca de sintético y de dónde sale la cifra de cada fila.
CREATE TABLE IF NOT EXISTS sint_ayudas (
    ayuda_id                TEXT PRIMARY KEY,   -- = ayudas.id
    sintetico               INTEGER NOT NULL DEFAULT 1,
    operador                TEXT,               -- MOVII, SUPERGIROS, EFECTY, WWB...
    n_giro                  INTEGER,            -- 1..3 dentro del hogar y el operador (arriendo)
    meses                   INTEGER,            -- mensualidades que cubre el giro (arriendo)
    categoria               TEXT,               -- A/B/C (línea WWB)
    monto_anunciado         REAL,               -- lo que el programa anuncia para esta ayuda
    base_cifra              TEXT                -- de qué cifra pública sale el total, o 'supuesto'
);

-- Verdad de los casos puestos a propósito. Un caso por fila.
CREATE TABLE IF NOT EXISTS sint_verdad (
    id                      INTEGER PRIMARY KEY AUTOINCREMENT,
    caso                    TEXT NOT NULL,      -- multi_programa | doble_operador | duplicado_telefono | duplicado_nombre
                                                -- | telefono_compartido | sin_confirmar | monto_distinto
    id_protegido            TEXT,
    id_protegido_b          TEXT,               -- el otro registro, en los casos de pares
    ayuda_id                TEXT,
    valor_esperado          REAL,
    valor_real              REAL,
    detalle                 TEXT
);

-- Solicitudes de confirmación enviadas (cohorte del piloto) y qué pasó de verdad con cada pago.
CREATE TABLE IF NOT EXISTS sint_solicitudes (
    ayuda_id                TEXT PRIMARY KEY,
    responde                INTEGER NOT NULL,   -- 0 = nunca contestó (caso sin_confirmar)
    verdad_tipo             TEXT,               -- todo | menos | nada | no_es_la_persona | otro
    monto_registrado        REAL,               -- lo que la entidad dice que giró
    verdad_monto_recibido   REAL                -- lo que de verdad le llegó (NULL si no aplica)
);

-- ------------------------------------------------------------ p13: confirmaciones por WhatsApp

CREATE TABLE IF NOT EXISTS confirmaciones_msg (
    id                      TEXT PRIMARY KEY,   -- msg_0001
    ayuda_id                TEXT NOT NULL,
    confirmacion_id         INTEGER,            -- confirmaciones.id si se alcanzó a registrar (todo/menos/nada)
    texto                   TEXT NOT NULL,
    plantilla               TEXT,               -- variante que generó el texto
    monto_registrado        REAL,
    verdad_tipo             TEXT NOT NULL,
    verdad_monto            REAL,               -- monto recibido que el mensaje dice de forma explícita (NULL si no lo dice)
    candidatos_monto        TEXT,               -- JSON: montos que encontró el código
    jev_tipo                TEXT,               -- opción elegida por Jev
    jev_tipo_prob           REAL,
    jev_tipo_probabilidades TEXT,               -- JSON
    tipo_final              TEXT,               -- jev_tipo si prob >= 0.7; si no, 'dudoso'
    jev_monto_opcion        TEXT,               -- llave del candidato elegido o 'ninguno'
    jev_monto_prob          REAL,
    monto_final             REAL,               -- monto elegido si prob >= 0.7
    acierto_tipo            INTEGER,
    acierto_monto           INTEGER,
    version                 TEXT,
    creado_en               TEXT
);

-- Matriz de confusión del clasificador sobre los mensajes sintéticos (evaluación interna, no son personas).
CREATE TABLE IF NOT EXISTS confirmaciones_eval (
    verdad_tipo             TEXT NOT NULL,
    tipo_final              TEXT NOT NULL,
    n                       INTEGER NOT NULL,
    PRIMARY KEY (verdad_tipo, tipo_final)
);

-- ------------------------------------------------------------ p14: concentración y combinación (sólo agregados, k >= 5)

CREATE TABLE IF NOT EXISTS concentracion (
    corte                   TEXT NOT NULL,      -- todas | programa:<id> | comuna:<n> | unidad:hogar...
    unidad                  TEXT NOT NULL,      -- beneficiario | comuna | programa: entre quiénes se reparte
    n                       INTEGER NOT NULL,   -- beneficiarios distintos detrás de la fila (nunca < 5)
    unidades                INTEGER,            -- cuántas unidades se comparan (beneficiarios, comunas o programas)
    monto_total             REAL,
    gini                    REAL,
    top1_pct                REAL,               -- parte de la plata del 1 % de unidades que más recibe
    top5_pct                REAL,
    top10_pct               REAL,
    n_top1                  INTEGER,            -- cuántas unidades son ese 1 % (NULL = suprimido por k)
    n_top5                  INTEGER,
    n_top10                 INTEGER,
    hhi                     REAL,               -- suma de participaciones al cuadrado (0..1)
    nota                    TEXT,
    PRIMARY KEY (corte, unidad)
);

CREATE TABLE IF NOT EXISTS concentracion_detalle (
    dimension               TEXT NOT NULL,      -- comuna | programa | n_programas
    clave                   TEXT NOT NULL,
    n                       INTEGER NOT NULL,   -- beneficiarios distintos (nunca < 5)
    ayudas                  INTEGER,
    monto                   REAL,
    participacion           REAL,               -- parte del monto total
    monto_medio             REAL,               -- por beneficiario
    gini_interno            REAL,               -- entre los beneficiarios de la celda
    PRIMARY KEY (dimension, clave)
);

-- Pares de programas y conjuntos exactos de programas que recibe un mismo beneficiario.
-- Celdas con n < 5 se suprimen: n, lift y montos quedan NULL y suprimido = 1.
CREATE TABLE IF NOT EXISTS combinaciones (
    tipo                    TEXT NOT NULL,      -- par | conjunto
    clave                   TEXT NOT NULL,      -- 'a|b' o 'a|b|c' en orden alfabético
    programa_a              TEXT,               -- sólo pares
    programa_b              TEXT,
    k                       INTEGER,            -- cuántos programas hay en la combinación
    n_a                     INTEGER,
    n_b                     INTEGER,
    universo                INTEGER,            -- N con el que se calcula lo esperado
    n                       INTEGER,            -- beneficiarios con la combinación (NULL si suprimido)
    esperado                REAL,               -- si recibir cada programa fuera independiente
    lift                    REAL,               -- n / esperado
    rareza                  REAL,               -- -log10 de la probabilidad de ver algo tan alejado de lo esperado
    sentido                 TEXT,               -- mas_de_lo_esperado | menos_de_lo_esperado
    monto                   REAL,               -- toda la plata que reciben esos beneficiarios
    pct_monto               REAL,               -- parte del total
    pct_beneficiarios       REAL,               -- parte de los beneficiarios con alguna ayuda
    suprimido               INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (tipo, clave)
);

-- ------------------------------------------------------------------ demo: tipo de usuario (persona o negocio)
-- Sólo datos sintéticos (simulación p12/p13). Una fila por usuario: las personas (beneficiarios) y los negocios
-- (unidades productivas, con el id de su dueño). Para cada uno, cuántas ayudas y cuánta plata recibió.
CREATE INDEX IF NOT EXISTS ix_ayudas_id_protegido ON ayudas (id_protegido);
CREATE VIEW IF NOT EXISTS usuarios_sinteticos AS
SELECT b.id_protegido AS id, 'persona' AS tipo_usuario, b.nombre_normalizado AS nombre, b.municipio, b.comuna,
       CASE WHEN un.n > 0 THEN 'sí' ELSE 'no' END AS tiene_negocio, NULL AS sector, NULL AS es_informal,
       NULL AS tipo_puesto, NULL AS nivel_afectacion, NULL AS dueno_id,
       COALESCE(ay.ayudas, 0) AS ayudas, ay.monto, ay.programas
FROM beneficiarios b
LEFT JOIN (SELECT id_protegido, count(*) AS n FROM unidades_productivas GROUP BY 1) un ON un.id_protegido = b.id_protegido
LEFT JOIN (SELECT a.id_protegido, count(*) AS ayudas, sum(a.monto) AS monto, group_concat(DISTINCT a.programa_id) AS programas
           FROM ayudas a WHERE a.fuente = 'sintetico' GROUP BY 1) ay ON ay.id_protegido = b.id_protegido
UNION ALL
SELECT u.id, 'negocio', NULL, u.municipio, u.comuna, NULL, u.sector, u.es_informal, u.tipo_puesto, u.nivel_afectacion,
       u.id_protegido,
       COALESCE(ay.ayudas, 0), ay.monto, ay.programas
FROM unidades_productivas u
LEFT JOIN (SELECT a.id_protegido, count(*) AS ayudas, sum(a.monto) AS monto, group_concat(DISTINCT a.programa_id) AS programas
           FROM ayudas a JOIN programa_atributos pa ON pa.programa_id = a.programa_id
           WHERE a.fuente = 'sintetico' AND pa.unidad_beneficiaria = 'negocio' GROUP BY 1) ay ON ay.id_protegido = u.id_protegido;

-- Cada ayuda sintética con el tipo de usuario que la recibe: negocio si el programa apoya negocios; si no, persona
-- (o su hogar).
CREATE VIEW IF NOT EXISTS ayudas_sinteticas AS
SELECT a.id, a.id_protegido,
       CASE pa.unidad_beneficiaria WHEN 'negocio' THEN 'negocio' WHEN 'hogar' THEN 'persona (hogar)' ELSE 'persona' END AS tipo_usuario,
       a.programa_id, a.monto, a.fecha, a.estado, a.canal, a.municipio, a.comuna
FROM ayudas a LEFT JOIN programa_atributos pa ON pa.programa_id = a.programa_id
WHERE a.fuente = 'sintetico' AND a.es_agregada = 0;

-- Beneficiarios, ayudas y contratos por programa: cuántos usuarios (personas o negocios) recibieron ayudas de
-- cada programa, cuánta plata, y qué contratos ejecutan ese programa. Las ayudas sintéticas y las reales
-- (agregadas del tablero) van en filas separadas por `origen_datos`: no se suman entre sí.
DROP VIEW IF EXISTS beneficiarios_por_programa;
CREATE VIEW beneficiarios_por_programa AS
WITH ay AS (
    SELECT a.programa_id,
           CASE WHEN a.fuente = 'sintetico' THEN 'sintético' ELSE 'real (agregado del tablero)' END AS origen_datos,
           CASE pa.unidad_beneficiaria WHEN 'negocio' THEN 'negocio' WHEN 'hogar' THEN 'persona (hogar)' ELSE 'persona' END AS tipo_usuario,
           CASE WHEN a.es_agregada = 1 THEN a.n_beneficiarios END AS n_agregado,
           a.id_protegido, a.monto, a.canal
    FROM ayudas a LEFT JOIN programa_atributos pa ON pa.programa_id = a.programa_id
), ct AS (
    SELECT cp.programa_id, count(*) AS contratos, sum(c.valor) AS valor_contratos,
           group_concat(c.contratista, ' | ') AS contratistas, group_concat(c.id_contrato, ' ') AS ids_contratos
    FROM contrato_programa cp JOIN contratos c ON c.id_contrato = cp.contrato_id
    WHERE cp.relacion IN ('ejecuta', 'constituye') GROUP BY 1
)
SELECT ay.programa_id, COALESCE(s.nombre, ay.programa_id) AS programa, s.foco, ay.tipo_usuario, ay.origen_datos,
       -- personas o negocios distintos (sólo se pueden contar en los sintéticos: el tablero no publica personas)
       CASE WHEN ay.origen_datos = 'sintético' THEN COUNT(DISTINCT ay.id_protegido) END AS beneficiarios,
       -- pagos o entregas: en el tablero, los registros de pago que reporta; en los sintéticos, las filas de ayuda
       CASE WHEN ay.origen_datos = 'sintético' THEN COUNT(*) ELSE SUM(ay.n_agregado) END AS pagos,
       SUM(ay.monto) AS monto, group_concat(DISTINCT ay.canal) AS canales,
       COALESCE(ct.contratos, 0) AS contratos, ct.valor_contratos, ct.contratistas, ct.ids_contratos
FROM ay LEFT JOIN subsidio_resumen s ON s.programa_id = ay.programa_id LEFT JOIN ct ON ct.programa_id = ay.programa_id
GROUP BY ay.programa_id, ay.tipo_usuario, ay.origen_datos;

-- ------------------------------------------------------------------ vistas recomendadas para el dashboard
-- 1) Subsidios frente a contratación: por programa, la plata que llegó a usuarios y la plata en contratos.
DROP VIEW IF EXISTS vista_subsidios_vs_contratacion;
CREATE VIEW vista_subsidios_vs_contratacion AS
SELECT s.programa_id, s.nombre AS programa, s.foco,
       s.dispersado_reportado AS a_usuarios_real,
       (SELECT sum(a.monto) FROM ayudas a WHERE a.programa_id = s.programa_id AND a.fuente = 'sintetico') AS a_usuarios_sintetico,
       s.valor_contratos AS en_contratos,
       s.n_contratos AS contratos,
       (SELECT group_concat(DISTINCT c.contratista) FROM contrato_programa cp JOIN contratos c ON c.id_contrato = cp.contrato_id
        WHERE cp.programa_id = s.programa_id AND cp.relacion IN ('ejecuta','constituye')) AS contratistas,
       s.pagado_secop AS pagado_en_secop
FROM subsidio_resumen s
WHERE s.en_cali = 1;

-- 2) Subsidios por persona, anonimizado: cuántas personas reciben 1, 2 o 3+ programas y en qué rango de plata.
--    Sólo celdas con 5 o más personas.
DROP VIEW IF EXISTS vista_subsidios_por_persona;
CREATE VIEW vista_subsidios_por_persona AS
WITH p AS (
  SELECT a.id_protegido, count(DISTINCT a.programa_id) AS programas, sum(a.monto) AS monto
  FROM ayudas a WHERE a.fuente = 'sintetico' AND a.id_protegido IS NOT NULL GROUP BY 1
)
SELECT CASE WHEN programas >= 3 THEN '3 o más' ELSE CAST(programas AS TEXT) END AS programas_por_persona,
       CASE WHEN monto < 1000000 THEN '1. menos de $1 M' WHEN monto < 3000000 THEN '2. $1 M a $3 M'
            WHEN monto < 5000000 THEN '3. $3 M a $5 M' ELSE '4. $5 M o más' END AS rango_de_plata,
       count(*) AS personas, sum(monto) AS monto, round(avg(monto)) AS promedio_por_persona
FROM p GROUP BY 1, 2 HAVING count(*) >= 5;

-- 3) Subsidios por comuna (barrio): personas y negocios con ayuda, plata y programas. Sólo celdas con 5 o más.
DROP VIEW IF EXISTS vista_subsidios_por_comuna;
CREATE VIEW vista_subsidios_por_comuna AS
SELECT a.municipio, a.comuna,
       count(DISTINCT a.id_protegido) AS personas,
       count(DISTINCT CASE WHEN pa.unidad_beneficiaria = 'negocio' THEN a.id_protegido END) AS negocios,
       count(*) AS ayudas, sum(a.monto) AS monto,
       round(sum(a.monto) / count(DISTINCT a.id_protegido)) AS plata_por_persona,
       group_concat(DISTINCT a.programa_id) AS programas
FROM ayudas a LEFT JOIN programa_atributos pa ON pa.programa_id = a.programa_id
WHERE a.fuente = 'sintetico'
GROUP BY 1, 2 HAVING count(DISTINCT a.id_protegido) >= 5;

-- 4) Combinaciones de programas por persona (anonimizado): qué pares reciben juntos y cuánta plata.
DROP VIEW IF EXISTS vista_combinaciones_programas;
CREATE VIEW vista_combinaciones_programas AS
WITH pp AS (SELECT DISTINCT id_protegido, programa_id FROM ayudas WHERE fuente = 'sintetico' AND id_protegido IS NOT NULL)
SELECT x.programa_id AS programa_a, y.programa_id AS programa_b, count(*) AS personas_en_los_dos
FROM pp x JOIN pp y ON y.id_protegido = x.id_protegido AND y.programa_id > x.programa_id
GROUP BY 1, 2 HAVING count(*) >= 5;
