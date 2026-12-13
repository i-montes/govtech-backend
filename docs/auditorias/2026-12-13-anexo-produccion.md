# Auditoría dinámica de la API en producción de Verídia

- Objetivo: `https://govtech-backend.i-montes.workers.dev`. Fecha: 2026-12-13.
- Código revisado (solo lectura): `/Users/imontes/projects/govtech` en `master` (c183e9d). No se modificó nada y no se hicieron commits.
- El registro de cada petición (método, ruta, status, cabeceras y curl equivalente) quedó en el equipo donde se corrió; no se versiona.

## 1. Presupuesto usado

| Recurso | Usado | Máximo |
|---|---|---|
| Peticiones HTTP | **1.357** | 1.500 |
| Consultas D1 de solo lectura | **6** (3 SELECT agregados y 3 EXPLAIN QUERY PLAN) | 6 |

- La salida de la primera consulta D1 quedó cortada en la terminal, así que la repetí. Por eso son 3 SELECT y no 2.
- Concurrencia máxima: 5 en la prueba de carga y 4 en la segunda ráfaga de A9. Nunca pasé de 18 peticiones por segundo.
- En las 1.357 peticiones no hubo ningún 5xx, ningún 429 y ningún error de red.
- Distribución de status: 200 ×1.127, 401 ×165, 204 ×27, 404 ×18, 400 ×17, 403 ×2 y 413 ×1.

## 2. Resumen

1. La autenticación aguanta. Hice 121 pruebas sobre `/v1`, las rutas internas, `/operador`, `/panel` y `/admin`, sin token, con tokens inventados y con prefijos cruzados. Todas dieron 401 con un mensaje único por familia. No hubo 200 ni 500, y ningún mensaje distingue un caso de otro.
2. CORS de `/panel` y `/operador` es correcto. Solo los 3 orígenes de `CORS_ORIGENES` reciben `Access-Control-Allow-Origin`, tanto en el preflight como en el 401. `/v1` y `/public` usan `*` sin `Allow-Credentials`.
3. **Fuga por diferencias (alta).** En `mes`, los datos son acumulados (`<=`). Al restar dos meses consecutivos aparecen cambios de 1 a 4 personas en 23 celdas de comuna, y también en el bloque de confirmación, con el monto de una sola persona. Lo verifiqué con datos `demo=1`. Los datos reales tienen hoy un solo mes, así que todavía no se puede explotar con ellos.
4. **Las celdas suprimidas filtran existencia y fecha (media).** `fecha_corte` sale aunque `suprimido: true`. Si no es null, en la celda hay entre 1 y 4 personas, y además da la fecha de la última ayuda.
5. **No se observó el límite por IP (media).** Hice unas 600 peticiones a `/public/*` en unos 3 minutos, con picos de unas 370 en 63 s, y no llegó ningún 429. El límite configurado es de 100 por minuto.
6. **Cada valor inventado de `ciudad` o `comuna` escribe en KV (media).** Las respuestas son 200 MISS y, al repetir, HIT (17 de 20). Junto con el punto 5, cualquiera puede generar escrituras en KV sin límite.
7. No hay cabeceras de seguridad en ninguna ruta: faltan HSTS, nosniff, Referrer-Policy, X-Frame-Options y CSP, también en `/docs`. `/admin` responde sin `Cache-Control: no-store`.
8. No encontré documentos, teléfonos, correos ni nombres de personas naturales en 34 rutas públicas ni en 20 fichas de programa. En las respuestas no hay conteos de personas entre 1 y 4.
9. El filtro de contratistas solo reconoce cédulas escritas solo con dígitos. Hay 5 documentos con puntuación que parecen cédulas y harían visible el nombre. Hoy ninguno está ligado a un programa (0 de 93), así que es un riesgo latente.
10. Rendimiento estable: p50 de unos 230 ms (casi todo es el RTT, porque `/health` da 237 ms), 0 % de errores y la caché KV acierta desde la 2.ª petición. Las consultas del portal hacen `SCAN` de `ayudas`, salvo cuando se filtra por `programa`.

## 3. Hallazgos

| ID | Severidad | Categoría | Descripción | Evidencia | Impacto | Corrección sugerida |
|---|---|---|---|---|---|---|
| D-01 | **Alta** | Privacidad (k-anonimato) | `mes` es un corte acumulado (`substr(a.fecha,1,7) <= ?` en `dondeAyudas`, `src/services/portal.ts`). Cada celda pasa k ≥ 5 por separado, pero la resta de dos meses consecutivos no se controla. | `curl -si '…/public/panorama/ciudad/Cali?demo=1&mes=2026-09'` y `…&mes=2026-10` → 200. Comuna 8: atendidos 9 → 10. Comuna 16: 5 → 6. En Pereira, de 2026-11 a 2026-12, las comunas 9, 11 y 14 suben +4. En total hay 23 diferencias de 1 a 4 en 16 cortes (4 ciudades × 4 meses). En Armenia, de 2026-11 a 2026-12, `confirmacion.recibio_menos` pasa de 42 a 43 personas y `reportado` de 43.650.062 a 48.286.006: es el monto de **una** persona y lo que respondió. | Se pueden aislar personas nuevas: cuántas llegaron a una comuna ese mes, su monto y si dijeron que no recibieron todo. Hoy solo se reproduce con datos sintéticos, porque los reales tienen 1 mes (2026-10) y una sola celda agregada en Cali. Con un segundo mes real, la fuga sería real. | Aplicar el umbral también al delta entre cortes publicables (suprimir o redondear el incremento si es menor que k), o publicar solo cortes mensuales no acumulados con supresión complementaria. Otra opción es redondear los conteos a múltiplos de 5 o añadir ruido. Lo mismo para el bloque `confirmacion`. |
| D-02 | **Media** | Privacidad | `consulta()` devuelve `fecha_corte` (MAX(fecha)) aunque el resumen esté suprimido. | Cali tiene 7 comunas suprimidas. `curl -si '…/public/consulta?demo=1&ciudad=Cali&comuna=7'` → `"fecha_corte":"2026-10-24",…,"suprimido":true`. Las comunas 11 y 14 dan `2026-11-07` y `2026-12-09`. Las comunas 1, 12, 20 y 21 dan `fecha_corte:null`. | Distingue una celda con 0 personas de una con entre 1 y 4, y da la fecha exacta de la última ayuda en esa celda pequeña. Combinado con `mes=` y `programa=`, sirve para ubicar a una persona en el tiempo. | Si la celda está suprimida, devolver `fecha_corte` del agregado padre (ciudad) o null. Revisar `panoramaCiudad` y `impacto` con el mismo criterio. |
| D-03 | **Media** | Disponibilidad / abuso | No se observó el límite por IP `RL_IP` (100 por 60 s) en `/public/*`. | B2: 230 peticiones en 119,7 s a 4 rutas `/public`, todas 200. A9: 250 peticiones secuenciales a `/public/whatsapp` en 56 s, todas 200. A9b: 120 más en 7 s con concurrencia 4, todas 200. En total, 370 en unos 63 s desde la misma IP sin ningún 429. Ninguna respuesta pública trae `X-RateLimit-*` ni `Retry-After`. | Sin un freno efectivo por IP, quedan abiertos a ráfagas el scraping masivo, las escrituras en KV (D-04) y la carga sobre D1 en los MISS. | Revisar en los logs del Worker si aparece `rate limit ip: el limitador falló; se deja pasar` (fail-open en `permitido`). Confirmar el `namespace` de la binding y que el límite es por colo y eventual. Como respaldo, añadir una regla de rate limiting de Cloudflare (WAF) en la zona. **No verificado:** la causa (no tengo acceso a los logs). |
| D-04 | **Media** | Costo / abuso de caché | `ciudad` y `comuna` aceptan cualquier texto de 1 a 80 caracteres. Un valor inexistente responde 200 y `kvCache` lo escribe en KV. | B3: 20 valores aleatorios (`/public/consulta?ciudad=zz<hex>`) → 20 × 200 MISS de 169 B. Al repetir cada uno: 17 HIT, con unos 210 ms frente a unos 420 ms del MISS. Los 3 MISS restantes se explican porque KV es eventualmente consistente. A10: las 12 cargas de inyección también dieron 200 MISS, así que también se escribieron. `/public/indicadores` no acepta parámetros (`?x=1` → 400 `parametro_invalido`). | Cada valor nuevo es una escritura en KV, que tiene costo y una cuota diaria en el plan gratis. Con D-03, una sola IP puede generar cientos por minuto. | No escribir en caché respuestas vacías o con 0 resultados, o validar `ciudad` y `comuna` contra el catálogo (lista cerrada) antes de `kvCache`. |
| D-05 | Baja | Cabeceras | Ninguna respuesta trae `Strict-Transport-Security`, `X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options` ni `Content-Security-Policy`. Tampoco `/docs`, que es HTML. | `curl -si '…/docs'` → 200 `text/html`, solo `content-type` y `server: cloudflare`. Pasa lo mismo en `/health`, `/public/indicadores`, `/panel/*` y `/admin/*`. | Bajo en una API JSON. En `/docs` se puede incrustar en un iframe (clickjacking) y no tiene CSP. | Middleware global con `hono/secure-headers` (HSTS, nosniff, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`) y una CSP específica para `/docs`. |
| D-06 | Baja | Cabeceras / caché | `/admin/*` no envía `Cache-Control: no-store`. `/panel` y `/operador` sí lo envían en 401, 404 y 400. Los preflight `OPTIONS` de `/panel` y `/operador` tampoco lo llevan. | `curl -si -X POST '…/admin/tokens'` → 401 sin `cache-control`. Pasa lo mismo en `GET /admin/dispositivos` y `GET /admin/noexiste`. | Las respuestas de `/admin`, incluidos los 200 con datos de consumidores o tokens (no los pude probar), podrían quedar en cachés intermedias o del navegador. | `app.use('/admin/*', sinCache)`. |
| D-07 | Baja | Privacidad (contratistas) | `contratistaPublico` usa `esCedula`: una cadena solo de dígitos con 8 o menos, o con 10 que empiecen por 1. Un documento con puntos, guiones o espacios nunca se toma como cédula, y el nombre se publica. | D1 sobre `contratos` (2.452 filas): 1.709 sin documento, 703 con 9 dígitos (NIT), 24 con 10 dígitos que no empiezan por 1 (probablemente NIT con DV), 14 con puntuación, 3 con letras. **5 con puntuación quedan en 5 a 8 dígitos al limpiarlos**, que es la forma de una cédula. Entre los 93 contratos ligados a programas (los únicos que salen en `/public/transparencia/programas/:id`): 0 de esos 5, 1 con puntuación y 2 de 10 dígitos que no empiezan por 1. En 20 fichas revisadas hay 19 contratistas distintos y todos parecen organizaciones: 16 con marcador societario y 3 siglas de una palabra. | Hoy no hay fuga observada. Si uno de esos 5 contratos se liga a un programa, se publicaría el nombre de una persona natural. | Normalizar el documento (quitar `.`, `-` y espacios, y separar el DV) antes de `esCedula`. Ante la duda, ocultar el nombre. Aplicarlo también en la ingesta (`src/workers/seguimiento.ts`). |
| D-08 | Informativa | Inventario | Faltan en el OpenAPI `POST /seguimiento/sincronizar` y `GET /seguimiento/estado` (internas, token `vrd_` con scope `interno`). `/docs` y `/v1/openapi.json` tampoco están, lo cual es normal. Todas las demás rutas del código (91 operaciones) coinciden con el OpenAPI. | Diff entre `out/openapi.json` y `src/routes/*`. Las dos rutas responden 401 sin token o con token falso. | Documentación incompleta de rutas internas. | Documentarlas en `docs-internas.ts`. |
| D-09 | Informativa | Errores | El 413 de `/webhook/whatsapp` dice "El cuerpo supera el máximo de 5 MB.", pero el límite es de 256 KB (`MAX_CUERPO_WEBHOOK`). | `POST /webhook/whatsapp` con 1 MB → 413 `cuerpo_demasiado_grande` en 600 ms. | Mensaje engañoso. | Parametrizar el mensaje de `leerCuerpo` con el tope real. |
| D-10 | Informativa | Errores | Un método no permitido devuelve 404 `no_encontrado`, no 405. Un `%00` en la ruta lo corta Cloudflare con un 400 HTML que no es JSON. | `DELETE /public/indicadores` → 404. `PUT /health` → 404. `GET /public/transparencia/programas/%00` → 400 `text/html` (`cloudflare`). | Ninguno de seguridad. | Opcional: 405 con `Allow`. |
| D-11 | Informativa | Rendimiento / datos | Las respuestas públicas no traen `Cache-Control`, así que no se cachean en el navegador ni en el CDN y cada petición pasa por el Worker y KV. En datos reales, `elegibles: 10` contra `atendidos: 37.427` da `cobertura: 1` (`elegibles_fuente: registrados`). | `/public/consulta` y `/public/panorama`. | Calidad del indicador de cobertura. Latencia evitable. | `Cache-Control: public, max-age=60` en `/public/*`. Ocultar la cobertura si los elegibles no son comparables. |
| D-12 | Informativa | CORS | El preflight de `/v1` y `/public` anuncia `GET,HEAD,PUT,POST,DELETE,PATCH,QUERY` (el valor por defecto de `hono/cors`). | `curl -si -X OPTIONS -H 'Origin: https://evil.com' -H 'Access-Control-Request-Method: GET' '…/public/indicadores'` → 204, `access-control-allow-origin: *`, sin `allow-credentials`. | Ninguno: no hay credenciales ni cookies. | Opcional: `allowMethods: ['GET','HEAD','OPTIONS']` en `/public`. |

## 4. Resultados por prueba (parte A)

| Prueba | Resultado | Detalle |
|---|---|---|
| A1 Inventario | Pasa, con D-08 | El OpenAPI tiene 91 operaciones (177 KB). Solo faltan las 2 rutas `/seguimiento/*` internas. No hay rutas en el OpenAPI que no existan en el código. |
| A2 Autenticación `/v1` | Pasa | 6 rutas × {sin token, `vrd_` falso, `vsp_`, `vso_`} → 401 `token_invalido` + `WWW-Authenticate: Bearer`. |
| A2 Rutas internas | Pasa | Las 19 rutas internas (incluidas `/import`, `/beneficiarios`, `/entregas`, `/notificaciones`, `/confirmaciones/seguimiento`, `/seguimiento/*`, `/reportes`, `/semaforo`, `/alertas/*`, `/negocios`, `/elegibilidad`, `/verificaciones`, `/auditorias` y `/consentimientos`), sin token y con `vrd_` falso, y 5 de ellas también con `vsp_` → 401 `token_invalido`. |
| A2 `/operador` | Pasa | 5 rutas × {sin token, `vso_` falso, `vrd_`, `vsp_`} → 401 `sesion_invalida` + `no-store`. |
| A2 `/panel` | Pasa | 3 rutas × {sin token, `vsp_` falso, `vso_`, `vrd_`} → 401 `sesion_invalida` + `no-store`. |
| A2 `/admin` | Pasa (D-06 aparte) | 7 rutas × {sin token, Bearer de 64 hex, `vrd_`, `xyz`} → 401 `token_invalido`. |
| A3 CORS `/panel` y `/operador` | Pasa | Permitidos (localhost:4321, users y admin) → ACAO igual al origen en el preflight y en el 401, `Vary: Origin`. No reciben ACAO: `https://evil.com`, `null`, la variante en mayúsculas, `:8443`, `localhost:4322`, el subdominio `x.`, el sufijo `.evil.com`, `http://` ni la barra final. Nunca hay `Allow-Credentials`. |
| A3 CORS `/v1` y `/public` | Pasa | `ACAO: *` sin `Access-Control-Allow-Credentials` (D-12 es informativa). |
| A4 `no-store` en `/panel` y `/operador` | Pasa | En 401, 404 y 400. El preflight no lo lleva (D-06). |
| A4 `no-store` en `/admin` | **Falla** | D-06. |
| A4 HSTS, nosniff, Referrer-Policy, XFO y CSP en `/docs` | **Falla** | D-05. Ninguna está presente. |
| A5 Errores | Pasa | 30 casos: JSON malformado, tipos equivocados, parámetros repetidos o desconocidos, `pagina=-1`, `por_pagina=99999`, rutas inexistentes, métodos no permitidos y `../`. Respuestas 400, 404 o 401 en JSON. 0 × 500. No hay stack, SQL ni rutas internas. `pagina=1e3` se acepta como 1000. |
| A5 Cuerpo de 1 MB | Pasa | `POST /beneficiarios`, `/admin/tokens` e `/import` sin token → 401 en unos 550 ms (casi todo es la subida). `/webhook/whatsapp` → 413 en 600 ms (D-09). |
| A6 Webhooks | Pasa | Twilio: `/webhook/twilio` y `/estado`, sin Basic, con Basic inventado y con Basic sin base64 → 401 + `WWW-Authenticate: Basic realm="twilio"`. WhatsApp: POST sin firma, con firma `sha256=0…` y con `sha1=` → 401 `firma_invalida`. GET con verify_token inventado o sin él → 403. |
| A7 Datos personales en `/public` | Pasa, pero falla k-anonimato por diferencias | Revisé 34 rutas (con y sin `demo=1`), 20 cortes ciudad × mes, 9 catálogos y 20 fichas. 0 correos, 0 teléfonos, 0 documentos y 0 conteos de personas entre 1 y 4. Los únicos números de 6 o más dígitos en texto son ids de programa (`linea_CO1.PCCNTR…`, BPIN) y el número de WhatsApp institucional. **Falla por diferencias entre meses (D-01) y por `fecha_corte` en celdas suprimidas (D-02).** |
| A8 Contratistas | Pasa hoy, riesgo latente | `/public/transparencia/contratos` no publica nombres. En 20 fichas hay 27 campos `contratista`, todos de organizaciones. D-07. |
| A9 Límite por IP | **Falla** | D-03. Ningún 429 en unas 370 peticiones por minuto. No hay `X-RateLimit-*` en `/public` (por diseño solo van en las rutas con token, que no pude probar). |
| A10 Inyección | Pasa | `'`, `"`, `;--`, `%`, `_`, `' OR 1=1--`, `Cali' OR '1'='1`, `ＣＡＬＩ`, `\0`, `%'` y valores de 80, 81 y 3.000 caracteres en `ciudad` (en `/public/consulta` y `/catalogos/comunas`), y cargas en `tipo`, `comuna`, `programa` y la ruta `/programas/:id`. No hubo 500. Todos los resultados fueron vacíos o suprimidos (salvo `cali`, que es legítimo porque se compara sin mayúsculas). Más de 80 caracteres → 400. Las consultas usan `bind`. |

## 5. Métricas de la parte B

### B1. Latencia (30 peticiones secuenciales por ruta, en ms, medidas desde el cliente)

El piso de unos 230 ms es el RTT de la red: `/health`, que no toca D1 ni KV, da un p50 de 237.

| Ruta | p50 | p95 | p99 | máx | 1.ª | media 2–30 | errores | bytes | X-Cache 1.ª / resto | Cache-Control |
|---|---|---|---|---|---|---|---|---|---|---|
| `/health` | 237 | 293 | 307 | 310 | 259 | 242 | 0 % | 33 | — | — |
| `/v1/openapi.json` | 396 | 472 | 540 | 566 | 417 | 402 | 0 % | 176.772 | — | — |
| `/public/indicadores` | 234 | 334 | 1.295 | 1.669 | 380 | 287 | 0 % | 13.941 | MISS / HIT ×29 | — |
| `/public/catalogos/ciudades?demo=1` | 241 | 298 | 451 | 504 | 504 | 242 | 0 % | 323 | MISS / HIT ×29 | — |
| `/public/transparencia/resumen` | 231 | 322 | 366 | 370 | 370 | 234 | 0 % | 550 | MISS / HIT ×29 | — |
| `/public/transparencia/programas` | 239 | 279 | 367 | 402 | 402 | 241 | 0 % | 45.322 | MISS / HIT ×29 | — |
| `/public/transparencia/contratos` | 237 | 268 | 317 | 334 | 334 | 239 | 0 % | 25.735 | MISS / MISS ×1, HIT ×28 | — |
| `/public/transparencia/territorio?demo=1` | 227 | 263 | 540 | 652 | 652 | 227 | 0 % | 10.153 | MISS / HIT ×29 | — |
| `/public/alertas` | 227 | 294 | 318 | 318 | 318 | 230 | 0 % | 435 | MISS / HIT ×29 | — |
| `/public/consulta?demo=1&ciudad=Cali&mes=2026-11` | 223 | 285 | 454 | 518 | 518 | 228 | 0 % | 320 | MISS / HIT ×29 | — |
| `/public/panorama/ciudad/Pereira?demo=1` | 233 | 651 | 743 | 747 | 747 | 275 | 0 % | 4.270 | MISS / HIT ×29 | — |
| `/public/transparencia/programas?ciudad=Cali` | 232 | 291 | 359 | 375 | 320 | 235 | 0 % | 7.972 | MISS / MISS ×1, HIT ×28 | — |

- La caché KV funciona: la 1.ª petición es MISS (unos 300 a 750 ms) y las siguientes son HIT (unos 230 ms).
- Hay picos aislados en HIT, por ejemplo 1.669 ms en `indicadores`.
- Ninguna respuesta pública trae `Cache-Control` (D-11).

### B2. Carga ligera (concurrencia 5, 4 rutas públicas cacheadas, 120 s)

| Métrica | Valor |
|---|---|
| Rutas | `/public/indicadores`, `/public/alertas`, `/public/transparencia/resumen`, `/public/catalogos/ciudades?demo=1` |
| Peticiones | 230 en 119,7 s |
| Throughput | 1,92 req/s. Lo limité a propósito por el presupuesto, muy por debajo de 20 req/s. |
| p50 / p95 / p99 / máx | 222 / 503 / 667 / 737 ms |
| Códigos | 200 ×230. 0 × 429. 0 × 5xx. |
| X-Cache | HIT ×227, MISS ×3 |
| Por intervalo de 30 s | 58 / 57 / 57 / 58, todas 200 |
| Por ruta (p50 / p95) | indicadores 225/486, alertas 218/459, resumen 221/478, ciudades 221/546 |

El límite por IP de 100 por minuto no cortó, pese a unas 115 peticiones por minuto (ver D-03).

### B3. Escrituras en caché con valores inventados

| Métrica | Valor |
|---|---|
| Ruta | `/public/consulta?ciudad=zz<8 hex>`. `/public/indicadores` no admite parámetros (400). |
| 1.ª petición (20 valores) | 20 × 200, todas `X-Cache: MISS`, 169 B, media unos 420 ms |
| 2.ª petición (mismo valor) | 20 × 200: 17 `HIT` (unos 210 ms) y 3 `MISS` (unos 300 ms, por consistencia eventual de KV) |
| Conclusión | Cada valor inventado genera una escritura en KV con TTL de 300 s (D-04). |

### B4. Listas sin paginación

| Ruta | Bytes | Elementos |
|---|---|---|
| `/v1/openapi.json` | 176.772 | 91 operaciones |
| `/public/transparencia/programas` | 45.322 | 108 programas |
| `/public/transparencia/subsidios-contratacion?demo=1` | 41.987 | 108 programas |
| `/public/transparencia/subsidios-contratacion` | 35.437 | 108 programas |
| `/public/transparencia/contratos` | 25.735 | 83 en `por_programa` |
| `/public/indicadores` | 13.941 | 166 en `por_municipio` |
| `/public/transparencia/territorio?demo=1` | 10.153 | 59 comunas |
| `/public/transparencia/territorios` | 7.698 | 16 departamentos |
| `/public/transparencia/beneficiarios?demo=1` | 5.112 | 12 combinaciones |
| `/public/transparencia/control` | 4.328 | 18 medidas |
| `/public/transparencia/fuentes` | 3.325 | 10 fuentes |

`/public/alertas/buscar` sí pagina (`por_pagina` ≤ 100). Ninguna lista es preocupante por tamaño.

### B5. Planes de consulta (EXPLAIN QUERY PLAN en D1 de producción)

| Consulta (`src/services/portal.ts`) | Plan |
|---|---|
| Resumen de `consulta`, `panorama` e `impacto` (`ATENDIDOS` + `DINERO`, `WHERE sintetico=? AND substr(fecha,1,7)<=? AND upper(municipio)=upper(?)`) | `SCAN a` (ayudas completa) + `USE TEMP B-TREE FOR count(DISTINCT)`. La subconsulta correlacionada a `auditorias` usa `ix_auditoria_ayuda`. |
| `catalogoCiudades` (`GROUP BY municipio, departamento, divipola HAVING …`) | `SCAN a` + TEMP B-TREE para GROUP BY, count(DISTINCT) y ORDER BY |
| Celda con `programa` (`… AND a.programa_id = ?`) | `SEARCH a USING INDEX ix_ayuda_programa (programa_id=?)` + TEMP B-TREE |

Sin `programa`, todas las consultas del portal recorren `ayudas` completa:

- No hay índice sobre `sintetico`, `municipio` ni `fecha` utilizable con `upper()` o `substr()`.
- Hoy lo tapa la caché KV de 5 min.
- Cada MISS, incluidos los que provoca D-04, cuesta un SCAN.
- Sugerencia: añadir un índice `(sintetico, municipio COLLATE NOCASE, fecha)`, o guardar `municipio_norm` y `mes` como columnas.

## 6. Lo que no se pudo probar o quedó sin verificar

- **Rutas autenticadas con credenciales válidas:** `/v1` con token real, sesiones de operador o panel y `/admin` con `ADMIN_TOKEN`. Las reglas lo prohíben, así que no verifiqué cuotas, `X-RateLimit-*` por token, scope `interno` frente a `publico` (403), IDOR ni `Cache-Control` de los 200 de `/admin`.
- **Login:** no toqué `/panel/sesion/codigo`, `/panel/sesion/verificar`, `/operador/sesion/codigo` ni `/operador/sesion/verificar`, por regla. Tampoco el límite `RL_REGISTRO`.
- **Registro:** no llamé a `POST /v1/registro`. Solo hice un `GET` y un `POST /v1/registro/verificar` con datos inválidos (400 `codigo_invalido` y la página HTML con `no-store`).
- **Causa de D-03:** no la verifiqué. Puede que el limitador falle en abierto (fail-open, con log), que el límite sea por colo y eventual, o que la binding esté mal configurada. Hace falta revisar los logs del Worker. Tampoco comprobé la exención del límite por IP para Twilio con un Basic válido.
- **Datos reales y D-01:** hoy hay un solo mes publicable (2026-10) y una sola celda (Cali, sin comuna). La fuga está demostrada con datos sintéticos, que siguen el mismo código.
- **Contratos fuera de las 20 fichas:** no revisé las otras 63 fichas con contratos. Para D-07 me apoyé en la consulta agregada a D1 sobre los 93 contratos ligados a programas.
- **Planes de consulta:** solo analicé 3 (el límite era 6 consultas en total). No revisé `src/services/transparencia.ts` ni `elegibles()`.
- **Fuera de alcance por las reglas:** pruebas de denegación de servicio, carga sostenida por encima de unos 2 req/s y fuzzing amplio.
