# Auditoría de seguridad y estabilidad — API Verídia (2026-12-13)

Commit auditado: `c183e9d` (`master`). Producción: https://govtech-backend.i-montes.workers.dev.

Esta auditoría tiene dos partes:

- **Revisión de código.** La hizo una ejecución en la nube y está en [anexo de código](2026-12-13-anexo-codigo.md). Su red no podía llegar a producción, así que dejó sin confirmar lo que dependía de ella.
- **Pruebas contra producción.** Las hizo un agente local sin contexto previo y están en [anexo de producción](2026-12-13-anexo-produccion.md).
  - Usó 1.357 peticiones HTTP y 6 consultas de solo lectura al D1.
  - No usó login, cuentas demo ni credenciales, y no creó datos.
  - No hubo ningún 5xx.

Este documento cruza las dos partes y deja un solo backlog.

## Resumen

1. **Lo que aguanta.** Probé la autenticación sin token, con tokens inventados y con prefijos cruzados en `/v1`, las rutas internas, `/operador`, `/panel` y `/admin`. Las 121 pruebas dieron 401. También pasan:
   - el CORS con orígenes hostiles;
   - los webhooks;
   - las pruebas de inyección (el SQL siempre va con `bind`);
   - las respuestas de error, que no traen stack ni SQL;
   - la regla k ≥ 5 celda por celda.

   No hay secretos en el repo y las 420 pruebas pasan.
2. **Privacidad (alta).** El filtro `mes` es acumulado. Restando dos meses consecutivos salen cambios de 1 a 4 personas, y en el bloque de confirmación aparece el monto de una sola persona. Está demostrado con datos `demo=1`; con los reales todavía no se puede, porque tienen un solo mes. Con el próximo mes real, la fuga sería real.
3. **Privacidad (media).** En las celdas suprimidas, `fecha_corte` revela que hay entre 1 y 4 personas y la fecha de la última ayuda.
4. **Abuso (media).**
   - El límite por IP (100 por minuto) no corta en la práctica. Unas 370 peticiones en 63 s desde una IP, más una ráfaga de verificación de 140 en segundos, no recibieron ningún 429.
   - Cualquier valor inventado de `ciudad` o `comuna` escribe en KV.
5. **Endurecimiento (media/baja).**
   - `/admin` responde sin `no-store`.
   - Ningún cuerpo JSON tiene límite de tamaño.
   - No hay cabeceras de seguridad.
   - `localhost` está en el CORS de producción.
6. **Estabilidad.**
   - La latencia mediana es de unos 230 ms y es casi toda de red (`/health` da 237 ms).
   - No hubo errores y la caché KV acierta desde la segunda petición.
   - Sin filtro de programa, las consultas del portal recorren `ayudas` completa (`SCAN`). Hoy lo tapa la caché, pero cada MISS cuesta un recorrido completo.

## Hallazgos consolidados

Estado:

- **confirmado**: se observó en producción.
- **código**: se dedujo del código y no se puede observar sin credenciales.
- **latente**: el código lo permite, pero hoy los datos no lo exponen.

| ID | Sev. | Qué | Estado | Origen | Corrección |
|---|---|---|---|---|---|
| A-01 | **alta** | Diferencias entre meses acumulados revelan incrementos de 1 a 4 personas y montos individuales, en celdas de comuna y en `confirmacion` | confirmado (demo), latente (reales) | D-01 ≡ S-03 | Aplicar k también al incremento entre cortes, o publicar cortes no acumulados con supresión complementaria. Redondear a múltiplos de 5 como alternativa. `src/services/portal.ts` |
| A-02 | media | `fecha_corte` sale en celdas suprimidas | confirmado | D-02 | Si la celda está suprimida, devolver null o la fecha del agregado padre. Revisar `consulta`, `panoramaCiudad` e `impacto` |
| A-03 | media | El límite por IP `RL_IP` no corta (ningún 429 a 3,7 veces el límite) | confirmado. Causa sin determinar: los logs no muestran eventos (la observabilidad parece apagada o con muestreo) | D-03 | Activar la observabilidad y buscar `rate limit ip: el limitador falló`. Revisar la binding (`namespace` y límite por colo). Como respaldo, añadir una regla de rate limiting en Cloudflare (WAF) |
| A-04 | media | Valores inventados de `ciudad` y `comuna` escriben en KV (17 de 20 salieron de caché al repetirlos) | confirmado | D-04 ≡ E-01 | Validar contra el catálogo antes de `kvCache` y no cachear respuestas vacías. `src/routes/public.ts`, `src/routes/transparencia.ts`, `src/middleware/cache.ts` |
| A-05 | media | `/admin/*` no envía `Cache-Control: no-store` (en producción se ve en los 401 y 404) | confirmado | D-06 ≡ S-01 | `app.use('/admin/*', sinCache)` |
| A-06 | media | No hay `bodyLimit` en las rutas JSON. Sin token se rechaza el cuerpo de 1 MB, pero las rutas que leen el cuerpo antes de autenticar lo parsean entero | código | S-02 | `hono/body-limit` global (unos 16 KB) con 413 |
| A-07 | baja | Faltan cabeceras de seguridad (HSTS, nosniff, Referrer-Policy, XFO) y CSP en `/docs` | confirmado | D-05 ≡ S-05 | `hono/secure-headers` y una CSP para `/docs` |
| A-08 | baja | Un contratista con documento puntuado (5 con forma de cédula) se mostraría como empresa | latente (0 de 93 contratos ligados a programas) | D-07 ≡ S-04 | Normalizar el documento antes de `esCedula`, también en la ingesta |
| A-09 | baja | `http://localhost:4321` está en `CORS_ORIGENES` de producción | código | S-11 | Dejarlo solo cuando no sea producción |
| A-10 | baja | `/v1/openapi.json` (177 KB) se regenera en cada petición y está fuera del límite por IP | confirmado (p50 de unos 400 ms) | S-06 | Generarlo una vez por isolate o cachearlo |
| A-11 | baja | `SCAN` de `ayudas` en las consultas del portal; faltan índices en `contratos` y `seguimiento_confirmacion` | confirmado (EXPLAIN) | E-04 | Índice `(sintetico, municipio COLLATE NOCASE, fecha)` o columnas normalizadas |
| A-12 | baja | Los crons no tienen `try` por fila en avisos, y el mensaje de error va a la bitácora sin `resumenError` | código | E-05, E-06 | `try/catch` por fila y `resumenError` |
| A-13 | baja | Higiene: `.env*` no está en `.gitignore`, `esbuild` de desarrollo es vulnerable y el Basic de Twilio se compara con `timingSafeEqual` (filtra el largo) | código | S-13, S-14, S-09 | `.gitignore`, `bun audit fix` y comparar los `sha256` |
| A-14 | info | Documentación y errores: faltan 2 rutas `/seguimiento/*` en el OpenAPI, el 413 del webhook dice "5 MB" cuando el tope es 256 KB, y un método no permitido devuelve 404 | confirmado | D-08, D-09, D-10 | Documentar las rutas y corregir el mensaje |
| A-15 | info | Decisiones aceptadas para la hackatón: el limitador deja pasar si falla, `ADMIN_TOKEN` es estático, rotar la clave AES destruye los datos y hay ventanas de caché de sesión de 60 a 300 s | código | S-07, S-08, S-10, S-12, S-15 | Revisar antes de un piloto real |

## Backlog para la siguiente tarea

| # | Hallazgos | Tarea | Esfuerzo | Archivos |
|---|---|---|---|---|
| 1 | A-01, A-02 | Privacidad del portal: k sobre los incrementos entre meses, supresión de `fecha_corte` y del bloque de confirmación, con pruebas usando datos sintéticos | M | `src/services/portal.ts`, `test/unit/`, `test/http/portal.jsonl` |
| 2 | A-03 | Diagnosticar el límite por IP (activar observabilidad, revisar la binding) y añadir una regla WAF de respaldo | S–M | `cloudflare.config.ts`, `src/middleware/rate-limit.ts` |
| 3 | A-04, A-10 | Caché: validar contra el catálogo, no cachear vacíos y cachear el OpenAPI | M | `src/routes/public.ts`, `src/routes/transparencia.ts`, `src/middleware/cache.ts`, `src/routes/docs.ts` |
| 4 | A-05, A-06, A-07, A-09 | Endurecer HTTP: `sinCache` en `/admin`, `bodyLimit`, `secureHeaders`, CSP en `/docs` y `localhost` fuera de producción | S | `src/index.ts`, `cloudflare.config.ts` |
| 5 | A-08 | Normalizar los documentos de contratistas | S | `src/services/transparencia.ts`, `src/workers/seguimiento.ts` |
| 6 | A-11 | Índices nuevos (migración aditiva) y verificación con EXPLAIN | M | `src/db/schema.ts`, `migrations/` |
| 7 | A-12, A-13, A-14 | Crons, higiene y documentación | S | `src/services/avisos.ts`, `src/workers/seguimiento.ts`, `.gitignore`, `package.json`, `src/routes/docs-internas.ts` |

Queda pendiente probar con credenciales, en local o en un entorno de pruebas:

- cuotas y `X-RateLimit-*` por token;
- 403 por scope;
- IDOR;
- los 200 de `/admin`;
- el límite `RL_REGISTRO` de los logins.
