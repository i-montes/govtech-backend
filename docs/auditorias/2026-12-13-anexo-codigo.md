# Auditoría de seguridad y estabilidad — API Verídia (2026-12-13)

> **Alcance real de esta ejecución.** La auditoría dinámica contra producción (Partes A y C) **no se pudo ejecutar**: el proxy de salida de la sesión respondió `403 connect_rejected` para `govtech-backend.i-montes.workers.dev:443` ("this session's network settings don't allow this host"). No se hizo ninguna petición a producción (0 de 1.500 del presupuesto). Lo que sigue es la **Parte B (revisión de código y dependencias), verificada con evidencia en el repo**. Todo lo que dependía de producción está marcado **"sin confirmar"** y la sección 5 dice cómo probarlo.

```
$ curl -s -m 15 -o /dev/null -w "%{http_code}\n" https://govtech-backend.i-montes.workers.dev/health
000    # proxy: govtech-backend.i-montes.workers.dev:443 — connect_rejected, HTTP 403
```

Commit auditado: `c183e9d` (master). Sin cambios al código.

## 1. Resumen ejecutivo

1. Estado general (solo código): **sólido**. Auth con tokens hasheados (HMAC + pepper), comparación en tiempo constante, lápidas de revocación en KV, SQL con `bind`, k ≥ 5 aplicado de forma consistente, AES-256-GCM con IV aleatorio.
2. `bun run typecheck` OK; `bun run test`: **39 archivos, 420 pruebas, todas pasan**; `bun audit`: 1 vulnerabilidad **moderada**, solo en `esbuild` de desarrollo (no llega al Worker).
3. No se encontraron secretos en el repo ni en `git log -p -50` (solo `.dev.vars.example` con placeholders).
4. Top 1 (S-01, media): `/admin/*` y varias rutas admin no envían `Cache-Control: no-store`, ni en errores; devuelven tokens `vrd_` en claro.
5. Top 2 (S-02, media): ningún endpoint JSON (`/v1/registro`, logins, `/admin`) limita el tamaño del cuerpo; solo los webhooks lo hacen.
6. Top 3 (S-03, media, sin confirmar): `?mes=` es un corte acumulado; restar meses consecutivos puede revelar incrementos < 5 personas (ataque de diferenciación sobre k-anonimato).
7. Top 4 (E-01, media): la caché KV de `/public` crea una llave por cada valor libre de `ciudad`/`comuna`/`departamento`; la cuota de escrituras de KV puede agotarse con valores únicos.
8. Top 5 (S-04, media, sin confirmar): `contratistaPublico` decide por heurística (`esCedula`) si un documento es NIT; formatos con puntos/guion o cédulas de 9 dígitos filtrarían el nombre de una persona natural.
9. Falta toda la medición de latencia, carga, CORS real, cabeceras reales y 429 en producción (Partes A y C).

## 2. Hallazgos

Severidades: crítica / alta / media / baja / informativa. "Sin confirmar" = deducido del código, no probado en vivo.

| ID | Sev. | Categoría | Descripción | Evidencia | Impacto | Corrección sugerida |
|---|---|---|---|---|---|---|
| S-01 | media | Cabeceras | `/admin` no pasa por `sinCache`. Solo 5 handlers ponen `no-store` a mano; `/demo/sembrar`, `/dispositivos/:id/*`, `/usuarios/:id/desactivar`, `/tokens/:id/revocar`, `/consumidores/:id/{suspender,reactivar}` y los 401 de `admin.use('*')` no. Los handlers que devuelven tokens sí (líneas 83, 113, 204, 229, 278). | `src/index.ts:50-53` (solo `/operador` y `/panel` con `sinCache`); `src/routes/admin.ts:45-55` (middleware sin header), `:60,135,145,153,235,243,252` | Hoy los que devuelven secretos sí llevan `no-store`; el resto y los errores quedan a merced de un proxy intermedio. Frágil: un handler nuevo que devuelva un secreto sin el header lo filtra. Sin confirmar en vivo. | `app.use('/admin/*', sinCache)` en `index.ts` (igual que `/panel`). |
| S-02 | media | Robustez / DoS | `zValidator('json')` lee el cuerpo completo sin tope. Solo las rutas con `leerCuerpo(req, max)` (webhooks, import) tienen límite. No hay `bodyLimit`. | `grep bodyLimit src` → sin resultados; `src/routes/twilio.ts:248` (64 KB) y `src/routes/whatsapp.ts:287` (256 KB) son las únicas excepciones | Un JSON de varios MB a `/v1/registro`, `/panel/sesion/codigo` o `/admin/*` se parsea entero antes de validar (CPU/memoria del isolate). El límite por IP (100/min) lo acota poco. Sin confirmar en vivo (la prueba de 1 MB). | `hono/body-limit` (p. ej. 16 KB) global para métodos con cuerpo; 413 con `ApiError`. |
| S-03 | media | Privacidad (k) | Las cifras con `mes` son **acumuladas** y cada celda se suprime solo si `atendidos < 5`. Dos consultas consecutivas (`mes=2026-10`, `mes=2026-11`) permiten restar y obtener el incremento mensual aunque sea 1–4 personas; no hay supresión complementaria. Igual con `programa`/`comuna` vs. total. | `src/services/portal.ts:46-52` (`dondeAyudas`, `substr(a.fecha,1,7) <= ?`), `:99-104` (`resumen` suprime solo la celda individual), `:118-124` (`meses` solo exige ≥ K acumulado) | Posible inferencia de que "en octubre se agregaron 2 personas" en una comuna, lo que la regla k ≥ 5 quería evitar. **Sin confirmar** (depende de los datos reales; demo `demo=1` no aplica). | Publicar solo meses/serie con incremento ≥ K, o redondear/ruido; suprimir el complemento cuando una celda hermana está suprimida; prueba con datos sintéticos. |
| S-04 | media | Privacidad | Un contratista se muestra salvo que `esCedula(documento)`: solo dígitos y (≤ 8 dígitos o 10 que empiezan por 1). Un documento con puntos/guion (`1.234.567`, `12345678-9`), un NIT de persona natural (cédula + DV, 9 dígitos) o una cédula de 10 dígitos que no empiece por 1 pasan por empresa y exponen el nombre de una persona natural. | `src/services/transparencia.ts:340-342`; `src/workers/seguimiento.ts:350-354` | Posible exposición de nombre de persona natural en `/public/transparencia/contratos` y `/programas/:id`. **Sin confirmar** (requiere los datos de `contratos.documento_contratista`). | Normalizar (quitar `.`/`-`/espacios) antes de evaluar; tratar como persona natural todo documento sin dígito de verificación válido de NIT o con 9–10 dígitos que no sea un NIT conocido; revisar por SQL cuántos documentos caen en cada caso. |
| S-05 | baja | Cabeceras | Ninguna respuesta lleva `X-Content-Type-Options`, `Referrer-Policy`, `Strict-Transport-Security` ni `X-Frame-Options`, y `/docs` (Scalar, carga JS de CDN) no tiene CSP. Solo el archivo de documentos pone `nosniff`. | `grep secureHeaders\|Strict-Transport src` → sin resultados; `src/routes/v1/contratos.ts:250`; `src/routes/docs.ts:454` | En una API JSON el riesgo es bajo (`nosniff` es lo útil). HSTS puede darlo Cloudflare en el edge (sin confirmar). `X-Frame-Options`/CSP aplican solo a `/docs`. | `hono/secure-headers` global con `nosniff`, `Referrer-Policy: no-referrer`; CSP solo en `/docs` (con el origen del CDN). |
| S-06 | baja | DoS / rendimiento | `/v1/openapi.json` está excluida del límite por IP y no usa caché: cada petición regenera el documento OpenAPI 3.1 completo. `/docs` también va sin límite. | `src/middleware/rate-limit.ts:164-166`; `src/routes/docs.ts:440-452` | CPU gratis para un atacante: no hay 429. Sin confirmar la latencia en producción. | Generar el documento una vez por isolate (const) o `kvCache`/`Cache-Control: public, max-age=300`; dejar el límite por IP. |
| S-07 | baja | Disponibilidad | Los limitadores fallan **abiertos**: si `RL_IP`, `RL_TOKEN` o el DO de cuota fallan, se deja pasar (con log). | `src/middleware/rate-limit.ts:61-68`, `:131-135` | Decisión consciente y documentada; durante una falla de Cloudflare el límite desaparece. | Aceptable para hackatón; para producción, fallar cerrado en `/admin` y logins. |
| S-08 | baja | Auth | `ADMIN_TOKEN` es un único secreto estático sin validación de longitud mínima; la comparación es de tiempo constante (sha256 de ambos lados). Sin rotación ni auditoría por actor. | `src/routes/admin.ts:45-55` | Solo preocupa si el secreto es corto. Sin confirmar su valor. | Exigir ≥ 32 bytes aleatorios al arrancar; registrar en la bitácora cada llamada admin. |
| S-09 | baja | Webhooks | `autorizado()` (Twilio) usa `timingSafeEqual`, que retorna `false` si el largo difiere: filtra el largo de la clave por tiempo. La verificación de Meta (GET) compara sha256, y la firma POST compara hex de largo fijo: bien. | `src/services/whatsapp-twilio.ts:39-48`; `src/lib/crypto.ts:161-166`; `src/routes/whatsapp.ts:292-295` | Marginal (la clave va en la URL de Twilio y es larga). | Comparar `sha256` de ambos lados como en `whatsapp.ts`. |
| S-10 | baja | Webhooks / rate limit | Una llamada a `/webhook/twilio*` con Basic válido **omite** el límite por IP; sin Basic o con Basic inventado sí pasa por `rateLimitIp`. Diseño intencional. | `src/index.ts:80-85` | Si la clave se filtra, no hay freno de ráfagas. Bajo. | Cuota propia generosa para Twilio, o validar `X-Twilio-Signature`. |
| S-11 | baja | CORS | `CORS_ORIGENES` de producción incluye `http://localhost:4321`. | `cloudflare.config.ts:73` | Una página local en el equipo de un usuario puede llamar a `/panel` y `/operador` con tokens Bearer que tenga (no hay cookies). Bajo. | Dejar `localhost` solo en `mode !== 'production'`. |
| S-12 | baja | Caché de sesión/token | Un token suspendido se sigue aceptando hasta 300 s (`tok:`), y una sesión de operador/panel con usuario desactivado hasta 60 s (`ses:`), salvo que el flujo admin invalide la caché. La revocación explícita sí es inmediata (lápidas `rev:`/`rses:`). | `src/services/tokens.ts:99-114,128-147`; `src/services/acceso-operador.ts:407-433` | Ventana acotada y documentada. Informativo/baja. | Documentar; invalidar `ses:` al desactivar usuarios (ya lo hace `revocarSesiones`). |
| S-13 | baja | Higiene | `.gitignore` cubre `.env`, `.env.production` y `.dev.vars`, pero no `.env.*` (p. ej. `.env.local`). | `.gitignore` | Riesgo de subir un `.env.local`. | Agregar `.env*` y `!.dev.vars.example`. |
| S-14 | baja | Dependencias | `bun audit`: `esbuild <= 0.24.2` (GHSA-67mh-4wv8-2f99, **moderada**) vía `@hono/cli`, `drizzle-kit` y `vite > tsx`. Solo herramientas de desarrollo. | ver sección 3 | No llega al bundle del Worker. | `bun audit fix`; subir `drizzle-kit` o forzar `esbuild` ≥ 0.25 con `overrides`. |
| S-15 | informativa | Cifrado | `src/lib/cifrado.ts`: AES-256-GCM, IV de 12 bytes aleatorio, validación de largo de clave (32 B), formato versionado `v1:`. Sin AAD ni soporte para rotar la clave (cambiarla deja ilegibles los teléfonos). | `src/lib/cifrado.ts:88-115` | Correcto. La rotación hoy es destructiva. | Prefijo `v2:` + dos claves activas para rotar; usar el `id_protegido` como AAD. |
| S-16 | informativa | Errores | `errorHandler` devuelve cuerpos genéricos en 500 y 400 y registra solo nombre + código SQLite/D1, sin mensaje ni parámetros. No hay stack ni SQL en respuestas (por código). | `src/lib/errors.ts:184-231` | Bien. Sin confirmar en vivo. | — |
| S-17 | informativa | SQL | Todo `prepare(` con `${}` interpola fragmentos fijos o listas de `?`; los valores van con `.bind(...)`. `LIKE` del usuario escapa `%` y `_`. Las vistas salen de una lista cerrada. | `src/services/portal.ts:119-314`; `src/services/transparencia.ts:46-71`; `src/routes/v1/seguimiento.ts:207,373`; `src/workers/seguimiento.ts:158,442,491`; `src/routes/v1/seguimiento.ts:168` (LIKE sin ESCAPE: `%`/`_` actúan de comodín) | Sin inyección. En `v1/seguimiento.ts:168` el comodín no escapado es un detalle funcional. | Reutilizar el helper de LIKE literal de `transparencia.ts`. |
| E-01 | media | Estabilidad | `kvCache` escribe una llave por cada query válida. `ciudad`, `comuna`, `departamento`, `municipio` aceptan cualquier texto de 1–80 caracteres, y un valor desconocido igual responde 200 → `CACHE.put`. | `src/middleware/cache.ts:20-64`; `src/routes/public.ts:87,32-42`; `src/routes/transparencia.ts:34` | Valores únicos agotan la cuota diaria de escrituras de KV y llenan el namespace (TTL 300 s lo limita). El límite por IP (100/min) lo frena poco. **Sin confirmar** el impacto real (cuota del plan). | Validar `ciudad`/`departamento` contra el catálogo antes de la caché; no cachear respuestas vacías/404; o cachear con la API de Cache. |
| E-02 | media | Robustez | Respuestas sin paginación ni `LIMIT` que crecen con los datos: `/public/transparencia/programas`, `/contratos`, `/programas/:id` (lista todos los contratos del programa), `/fuentes`, `/territorios`. | `src/services/transparencia.ts:296,652,344-370,877` (no hay `LIMIT`; el único está en `:617`) | Respuestas y tiempos crecientes; el tope práctico es el tamaño de la caché KV (25 MB por valor). Sin confirmar tamaños. | Paginar o tope por defecto (p. ej. 200) con `total`. |
| E-03 | baja | Robustez | `GET /v1/seguimiento/vistas/:vista` hace `SELECT * FROM <vista>` sin `LIMIT` (con token `vrd_`). | `src/routes/v1/seguimiento.ts:373` | Respuesta ilimitada para un consumidor autenticado. | `LIMIT`/paginación. |
| E-04 | media | Rendimiento | `ayudas` solo tiene índices en `programa_id` e `id_protegido`; las consultas del portal filtran y agrupan por `sintetico`, `municipio`, `comuna`, `fecha` y `estado` (con `upper(a.municipio)`, que además anula un índice). `beneficiarios.comuna`, `contratos.entidad_id`, `contratos.documento_contratista`, `seguimiento_confirmacion.estado` tampoco. | `migrations/*.sql` (índices); `src/services/portal.ts:46-52,65-85`; `src/services/avisos.ts:180-187` | Recorridos completos de `ayudas` en cada petición no cacheada; hoy barato por el volumen, mal escalado. **Sin confirmar** con `EXPLAIN QUERY PLAN` ni latencia. | Índice compuesto `ayudas(sintetico, municipio, comuna, fecha)`; guardar `municipio_norm`; `EXPLAIN QUERY PLAN` de las 6 consultas del portal. |
| E-05 | baja | Crons | `procesarAvisos` envía hasta 100 avisos en serie y siembra 200 por corrida cada 15 min; `enviarAviso` maneja sus propios errores (`reprogramado`/`sin_respuesta`). `registrarAviso` se espera en un bucle sin `try`: un fallo aborta la siembra y el error se registra una vez. Hay `.catch` en todos los crons. | `src/services/avisos.ts:180-207`; `src/index.ts:101-134` | Trabajo acotado (LIMIT 100/200). Una fila rota frena el resto de la corrida. | `try/catch` por fila y contador de errores. |
| E-06 | baja | Crons / privacidad | `correrSeguimiento` guarda `(e as Error).message` en `detalle` de la bitácora; el comentario promete que nunca lleva datos de personas, pero un error de D1/fetch puede traer valores. | `src/workers/seguimiento.ts:516-520` | Sin confirmar si algún mensaje trae datos. | Pasar el error por `resumenError`. |
| E-07 | informativa | Crons | Tres crons: 05:05, 10:00 y cada 15 min UTC. El de 10:00 corre con `LIMITE_DIARIO = 5000` contratos. | `cloudflare.config.ts:30-34`; `src/routes/seguimiento.ts:36` | Acotado por diseño. Duración en producción sin medir. | Medir duración y subrequests en logs. |

## 3. Resultados de las pruebas y revisiones de código

| Comando | Resultado |
|---|---|
| `bun install` | OK |
| `bun run typecheck` | OK (`cf workers types && tsc`, sin errores) |
| `bun run test` | **39 archivos, 420 pruebas, 0 fallos**, 9,3 s |
| `bun audit` | 1 vulnerabilidad: **moderada** — `esbuild <= 0.24.2` (GHSA-67mh-4wv8-2f99) vía `@hono/cli`, `drizzle-kit`, `vite > tsx` (solo dev) |
| Secretos | `git ls-files` solo trae `.dev.vars.example` (placeholders) y `test/unit/secretos.test.ts`; `git log -p -50` sin tokens `vrd_/vso_/vsp_` reales ni claves; sin llaves AES en `src/` |

Revisión por tema (cumple salvo lo indicado):

| Tema | Resultado | Referencia |
|---|---|---|
| Comparación en tiempo constante (tokens, sesiones) | Pasa: HMAC del secreto con pepper contra el hash guardado | `tokens.ts:117-118`, `acceso-operador.ts:426-427` |
| Prefijos y formato | Pasa: regex estricta por prefijo; `vso_` en `/panel` y `vrd_`/`vsp_` en `/operador` se rechazan sin tocar KV/D1; mismo 401 para todo | `auth.ts:22-24`, `sesion.ts:15-19`, `sesion-panel.ts:9-12` |
| Revocación y lápidas | Pasa: `rev:`/`rses:` con TTL mayor que la caché y escritura previa | `tokens.ts:133-138`, `acceso-operador.ts:450-455` |
| Ventana de caché | Ver S-12 | — |
| SQL con plantillas | Pasa (S-17) | — |
| k ≥ 5 en `portal.ts` | Pasa por celda; riesgo de diferenciación (S-03) | `portal.ts:99-104`, `:118-124`, `:140-160` |
| k ≥ 5 en `transparencia.ts` | Pasa: `HAVING COUNT(*) >= K` en combinaciones de programas; contratistas con heurística (S-04) | `transparencia.ts:607,617,340-342` |
| Cifrado de teléfono | Pasa (S-15) | `cifrado.ts` |
| Webhooks | Pasa: sin credencial/firma inválida → 401; verificación Meta con token inventado → 403; tope de cuerpo 64/256 KB | `twilio.ts:253-258`, `whatsapp.ts:297-334` |
| Crons | Pasa con matices (E-05, E-06, E-07) | `index.ts:101-134` |

## 4. Inventario de rutas

Montaje en `src/index.ts:54-98`. Todas las rutas públicas y de sesión pasan por `rateLimitIp` (100/min por IP; `/v1/registro` y `/v1/openapi.json` excluidas). "Resultado" = lo verificado **en código/pruebas unitarias**; las pruebas dinámicas (401/403 con token inventado, prefijo cruzado) quedaron **sin ejecutar** (ver sección 5).

| Ruta | Auth | Fuente | En OpenAPI | Resultado |
|---|---|---|---|---|
| `GET /health` | pública | `index.ts:42` | sin confirmar | pasa (solo `{servicio, ok}`) |
| `GET /v1/openapi.json`, `GET /docs` | pública | `docs.ts:440,454` | n/a | S-06, S-05 |
| `POST /v1/registro`, `GET/POST /v1/registro/verificar` | pública + Turnstile (+ `RL_REGISTRO` 5/min) | `registro.ts` | sí (`docs.ts`) | `no-store` en `:61`; sin confirmar en vivo |
| `GET /v1/cuenta`, `POST /v1/cuenta/tokens/rotar`, `GET /v1/cuenta/uso` | token `vrd_` (scope `publico`) | `cuenta.ts:11` | sí | código OK; sin confirmar en vivo |
| `/v1/*` contratos, catálogos, seguimiento (17 operaciones) | token `vrd_` (`publico`, cuota diaria) | `v1/*.ts` (`comun.ts:85`) | sí (generadas del mismo `OpenAPIHono`) | código OK; E-03 |
| `GET /public/indicadores`, `/alertas`, `/whatsapp`, `/panorama`, `/panorama/ciudad/:municipio`, `/territorio`, `/impacto`, `/consulta`, `/catalogos/{ciudades,comunas,programas,periodos}`, `/alertas/buscar`, `/alertas/:referencia` | pública (k ≥ 5, `demo=1`) | `public.ts` | `docs.ts`, `docs-transparencia.ts`, `docs-whatsapp.ts` (sin confirmar cada una) | k: pasa por celda (S-03) |
| `GET /public/transparencia/{territorios,resumen,programas,programas/:id,subsidios-contratacion,territorio,beneficiarios,contratos,ruta-del-dinero,control,fuentes}` | pública | `transparencia.ts` | `docs-transparencia.ts` | S-04, E-02 |
| `POST /operador/sesion/{codigo,verificar}` | pública + `RL_REGISTRO` | `operador.ts:38,44` | sí (`docs-operador.ts`) | no probadas (regla 1) |
| `GET /operador/{sesion,jornada,jornada/lista,compatibilidad}`, `POST /operador/sesion/cerrar` | sesión `vso_` | `operador.ts:62-118` | sí | código OK; sin confirmar en vivo |
| `POST /panel/sesion/{codigo,verificar}` | pública + `RL_REGISTRO` | `panel.ts:31,37` | sí (`docs-panel.ts`) | no probadas |
| `GET /panel/{sesion,bitacora}`, `POST /panel/sesion/cerrar` | sesión `vsp_` | `panel.ts:51-73` | sí | código OK; sin confirmar en vivo |
| `/admin/*` (demo/sembrar, tokens, consumidores, dispositivos, usuarios, panel/cuentas) | `ADMIN_TOKEN` (Bearer estático) | `admin.ts` | sí (`docs-internas.ts`) | S-01, S-08 |
| `/import`, `/beneficiarios`, `/entregas`, `/semaforo`, `/alertas` (PATCH/POST), `/reportes`, `/seguimiento`, `/negocios`, `/elegibilidad`, `/verificaciones`, `/auditorias`, `/consentimientos`, `/notificaciones`, `/confirmaciones` | token `vrd_` scope `interno` (`conTokenInterno`) | rutas correspondientes | sí (`docs.ts`, `docs-internas.ts`) | código OK |
| `GET/POST /webhook/whatsapp` | verify token / firma `X-Hub-Signature-256` | `whatsapp.ts` | sí | S-09 (código OK) |
| `POST /webhook/twilio`, `/webhook/twilio/estado` | HTTP Basic `twilio:<clave>` | `twilio.ts` | sí (`docs-whatsapp.ts`) | S-09, S-10 |

Diferencias código ↔ OpenAPI: **no se verificaron una por una** (requiere bajar `/v1/openapi.json`). El registro del OpenAPI se arma en `docs*.ts` a mano, así que es el riesgo típico de desfase; se recomienda un test que compare `app.routes` con `paths`.

## 5. Lo que NO se pudo probar y cómo probarlo

| Prueba | Motivo | Cómo hacerla |
|---|---|---|
| Toda la Parte A dinámica (401/403 sin token, token inventado, prefijo cruzado, CORS con orígenes hostiles, cabeceras, errores, webhooks, inyección, 429) | Host de producción bloqueado por la red de la sesión | Permitir `govtech-backend.i-montes.workers.dev` en el entorno (`update_environment`/ajustes de red) o correr el script desde un equipo con acceso; usar `bun test` con `app.request()` para las que no necesitan red |
| Parte C: latencia (12 rutas × 30), carga ligera 3 min a concurrencia 5, caché (`X-Cache`) | Ídem | Script con `curl -w` y un bucle secuencial; `autocannon -c 5 -d 180` en 4 rutas `/public` cacheadas, respetando ≤ 20 req/s |
| k ≥ 5 y PII en `/public/*` con filtros pequeños | Ídem | Recorrer ciudades/comunas/programas de `/public/catalogos/*` con y sin `demo=1` y buscar `atendidos < 5`, documentos, teléfonos; comparar meses consecutivos (S-03) |
| Heurística NIT (S-04) | Requiere datos | `SELECT documento_contratista, length(...) FROM contratos` en D1 (lectura) |
| Planes de consulta (E-04) | Requiere D1 | `EXPLAIN QUERY PLAN` con `wrangler d1`/`cf` en una copia local con `scripts/db-local.ts` |
| Flujos con sesión (`/panel`, `/operador`, `/v1` con token) | Regla 1: sin login, sin cuentas demo | Entorno local o de pruebas con códigos de login en el log (`BASE_URL` local) |
| Resultado esperado de `/admin/*` | Sin credenciales | Pruebas locales con `ADMIN_TOKEN` de `.dev.vars` |

## 6. Backlog priorizado para la siguiente tarea

| Prioridad | Hallazgo | Tarea | Esfuerzo | Archivos |
|---|---|---|---|---|
| 1 | — | Repetir Partes A y C con acceso a producción y completar este informe | M | (script en `scripts/`) |
| 2 | S-01 | `sinCache` global en `/admin/*` | S | `src/index.ts`, `test/` |
| 3 | S-02 | `bodyLimit` global para cuerpos JSON | S | `src/index.ts` |
| 4 | E-01 | Validar `ciudad`/`departamento`/`comuna` contra catálogo y no cachear vacíos | M | `src/routes/public.ts`, `src/routes/transparencia.ts`, `src/middleware/cache.ts` |
| 5 | S-03 | Supresión complementaria y serie mensual sin diferenciación | M | `src/services/portal.ts`, `test/` |
| 6 | S-04 | Normalizar documentos y endurecer la heurística de persona natural; revisar datos | M | `src/services/transparencia.ts`, `src/workers/seguimiento.ts` |
| 7 | E-02, E-03 | Paginación/tope en programas, contratos, vistas | M | `src/services/transparencia.ts`, `src/routes/v1/seguimiento.ts`, `src/routes/docs-transparencia.ts` |
| 8 | E-04 | Índices en `ayudas`, `contratos`, `seguimiento_confirmacion` (nueva migración) | M | `src/db/schema.ts`, `migrations/` |
| 9 | S-06, S-05 | Caché del OpenAPI y `secureHeaders`; CSP en `/docs` | S | `src/routes/docs.ts`, `src/index.ts` |
| 10 | S-11, S-13, S-14, S-09 | `localhost` fuera de producción, `.env*`, `bun audit fix`, comparación por sha256 | S | `cloudflare.config.ts`, `.gitignore`, `package.json`, `src/services/whatsapp-twilio.ts` |
| 11 | E-05, E-06 | `try/catch` por fila en avisos; `resumenError` en la bitácora | S | `src/services/avisos.ts`, `src/workers/seguimiento.ts` |
| 12 | S-07, S-08, S-10, S-15 | Decisiones de producción: fail-closed, `ADMIN_TOKEN` mínimo, rotación de clave AES | L | `src/middleware/rate-limit.ts`, `src/routes/admin.ts`, `src/lib/cifrado.ts` |

## Anexo: segunda pasada independiente (misma fecha, otra ejecución de la rutina)

Una segunda ejecución de esta rutina, también sin acceso a producción (mismo bloqueo del proxy; la solicitud de añadir el host al entorno requiere aprobación humana y fue rechazada), revisó el código por su cuenta. Confirma lo anterior (typecheck OK, 420/420 tests, `bun audit` con 1 moderada de esbuild, sin secretos reales) y aporta estos puntos que no aparecen arriba. Todo es lectura de código; nada se probó en vivo.

| ID | Sev. | Descripción | Evidencia | Corrección sugerida |
|---|---|---|---|---|
| A-01 | baja | `departamento` en `/v1/seguimiento/programas` se enlaza con `bind`, pero se arma como `%${q.departamento}%` sin escapar y sin `ESCAPE`: `%` y `_` son comodines. `transparencia.ts` ya lo resuelve con `comoTexto`. Exige token `vrd_`; no hay fuga, solo resultados que no corresponden. | `src/routes/v1/seguimiento.ts:167-169` frente a `src/services/transparencia.ts:46-47` | Reutilizar `comoTexto` y `ESCAPE '\\'`. |
| A-02 | baja | `LIMIT ${porPagina} OFFSET ${...}` va interpolado en `programa_pares`. Seguro hoy (zod fuerza un entero de 1 a 200), frágil si cambia el esquema. | `src/routes/v1/seguimiento.ts:207` | `LIMIT ? OFFSET ?` con `bind`. |
| A-03 | media (sin confirmar) | Complemento a S-03: además de la diferencia entre meses, los totales publicados junto a las celdas visibles permiten deducir la suma de las suprimidas. Si queda una sola celda suprimida (p. ej. una comuna), su valor exacto (<5) sale de `total - Σ visibles`. `celdas_suprimidas` indica cuántas son. | `src/services/portal.ts:176-203` (total sin compensar), `:222-238` (`visibles`, `celdas_suprimidas`); `src/services/transparencia.ts:561-567` | Supresión complementaria: suprimir también la menor celda visible cuando solo hay una suprimida, o agrupar las suprimidas en «otras» con k ≥ 5. Probar en vivo con filtros de una comuna o un programa. |
| A-04 | informativa | Un token con formato válido e id inventado cuesta una lectura de KV y una consulta a D1 por petición; no se cachea el resultado negativo. Queda detrás del límite por IP (100/min). | `src/services/tokens.ts:91-115` | Cachear negativos 30 a 60 s en KV. |
| A-05 | informativa | El cifrado del teléfono no usa AAD: un cifrado copiado a otra fila de `beneficiarios` se descifra igual. Exige acceso de escritura a D1. | `src/lib/cifrado.ts:19-33` | `v2:` con `additionalData = id_protegido`. |
| A-06 | informativa | `.dev.vars.example:21` trae `TELEFONO_CLAVE=ZGV2LXRlbGVmb25vLWNsYXZlLTMyLWJ5dGVzLW5vLXU=`, que decodifica a `dev-telefono-clave-32-bytes-no-u`. Es un valor de ejemplo evidente; solo importaría si producción usara esa misma clave. | `.dev.vars.example:21` | Confirmar que la clave de producción es distinta y poner un marcador no válido en el ejemplo. |

Backlog adicional: A-03 (M; `src/services/portal.ts`, `src/services/transparencia.ts`, tests de portal) junto con S-03; A-01 y A-02 (S; `src/routes/v1/seguimiento.ts`); A-04, A-05 y A-06 (S; `src/services/tokens.ts`, `src/lib/cifrado.ts`, `.dev.vars.example`).
