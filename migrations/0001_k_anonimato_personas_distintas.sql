-- k-anonimato por personas distintas: v_publico_ayudas sustituye a la vista de 0000.
-- Las ayudas individuales cuentan personas distintas (sin id_protegido, cada ayuda es una persona);
-- las agregadas aportan su n_beneficiarios declarado.
DROP VIEW IF EXISTS v_publico_ayudas;
--> statement-breakpoint
CREATE VIEW v_publico_ayudas AS
SELECT a.municipio,
       p.nombre                      AS programa,
       e.nombre                      AS entidad,
       e.tipo                        AS tipo_entidad,
       a.estado,
       substr(a.fecha, 1, 7)         AS mes,
       COUNT(DISTINCT CASE WHEN a.es_agregada = 0 THEN COALESCE(a.id_protegido, 'ayuda:' || a.id) END)
         + COALESCE(SUM(CASE WHEN a.es_agregada = 1 THEN a.n_beneficiarios END), 0) AS beneficiarios,
       SUM(a.monto)                  AS monto
FROM ayudas a
JOIN entidades e ON e.id = a.entidad_id
LEFT JOIN programas p ON p.id = a.programa_id
GROUP BY 1, 2, 3, 4, 5, 6
HAVING COUNT(DISTINCT CASE WHEN a.es_agregada = 0 THEN COALESCE(a.id_protegido, 'ayuda:' || a.id) END)
         + COALESCE(SUM(CASE WHEN a.es_agregada = 1 THEN a.n_beneficiarios END), 0) >= 5;
