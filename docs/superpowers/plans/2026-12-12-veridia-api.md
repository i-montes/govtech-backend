# Verídia API — plan de implementación

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Convertir el esqueleto Hono en el worker `veridia`: D1 con Drizzle, R2, KV, API pública con tokens, rate limit en capas, documentación y rutas internas del dominio.

**Architecture:** Hono sobre Cloudflare Workers, construido con Vite y el CLI `cf`. Las rutas son delgadas y delegan en `services/`. El acceso a datos va en `db/queries.ts` (Drizzle). Middleware en cadena para `/v1`: `rateLimitIp` → `auth` → `rateLimitToken` → `cuota` (Durable Object).

**Tech Stack:** Hono 5, drizzle-orm + drizzle-kit, zod, @hono/zod-validator, @hono/zod-openapi, @scalar/hono-api-reference, vitest, `cf` CLI y bun.

**Spec:** `docs/superpowers/specs/2026-12-12-veridia-api-design.md`

## Global Constraints

- Nunca crear `wrangler.toml` ni `wrangler.jsonc`. Los bindings van en `cloudflare.config.ts` con `bindings.*` de `cf/config`.
- Usar bun: `bun add`, `bun run typecheck`, `bunx`.
- Tras cambiar `cloudflare.config.ts`, correr `bun run typecheck` y usar el `Env` generado: `new Hono<{ Bindings: Env }>()`.
- Nombre técnico `veridia`. Nombre visible "Verídia" (título de la documentación y campo `servicio` del health).
- No crear recursos remotos de Cloudflare ni fijar IDs. Todo se prueba en local.
- PII: `nombre_normalizado`, `telefono_hash`, `documento` e `id_protegido` nunca salen por `/v1` ni por `/public`.
- k-anonimato: ninguna celda de ayudas publicada con menos de 5 beneficiarios.
- Mensajes de error de la API en español, con forma `{ "error": { "codigo": string, "mensaje": string } }`.
- Verificar rutas con `bunx hono batch`, nunca con `bun run dev`.

## Review Focus

1. **Token mal formado o adivinado** (`Bearer vrd_x`, `Bearer abc`, sin header, token revocado): siempre 401 con el mismo mensaje y sin consultar D1 cuando el formato es inválido. Prueba en Task 5.
2. **IP falsificada con `X-Forwarded-For`:** el limitador por IP usa solo `cf-connecting-ip`, y un `X-Forwarded-For` distinto no reinicia el contador. Prueba en Task 6.
3. **Registro repetido con el mismo correo** (otras mayúsculas o espacios): no crea un segundo consumidor y responde igual que el primero, para no revelar qué correos existen. Prueba en Task 5.
4. **Celdas pequeñas de ayudas** (municipio con 3 beneficiarios): no aparecen en `/v1/ayudas/agregados`. Prueba en Task 8.
5. **Cuota agotada a medianoche UTC:** el contador del Durable Object se reinicia por día (`YYYY-MM-DD` UTC) y `Retry-After` apunta al siguiente día. Prueba en Task 6.

---

## Estructura de archivos

```
src/
  index.ts                 app: monta rutas, CORS, onError, exporta CuotaToken
  types.ts                 AppEnv (Bindings = Env, Variables), tipos compartidos
  routes/
    registro.ts            POST /v1/registro, GET /v1/registro/verificar
    cuenta.ts              GET /v1/cuenta, POST /v1/cuenta/tokens/rotar, GET /v1/cuenta/uso
    datos.ts               /v1/contratos, /v1/ayudas/agregados, /v1/programas, ...
    public.ts              /public/indicadores, /public/alertas (sin token, KV cache)
    docs.ts                /v1/openapi.json, /docs
    admin.ts               POST /admin/tokens (ADMIN_TOKEN)
    import.ts              POST /import
    beneficiarios.ts       POST /beneficiarios, GET /beneficiarios/:id/estado
    semaforo.ts            GET /semaforo/:id
    entregas.ts            POST /entregas
    reportes.ts            POST /reportes
    whatsapp.ts            GET/POST /webhook/whatsapp
  services/
    tokens.ts              crear, verificar, rotar, revocar tokens
    registro.ts            alta de consumidor + verificación de correo
    correo.ts              envío vía binding CORREO
    turnstile.ts           validación Turnstile
    identity.ts            HMAC → id_protegido
    matching.ts            normalización + similitud
    alerts.ts              reglas de alertas
    semaforo.ts            cálculo verde/amarillo/rojo
    whatsapp.ts            cliente WhatsApp Cloud API
    socrata.ts             cliente SECOP (datos.gov.co)
    archivos.ts            R2: llaves y subida con sha256
  durable/
    cuota-token.ts         Durable Object CuotaToken
  db/
    schema.ts              tablas Drizzle + vistas existentes
    client.ts              getDb(env)
    queries.ts             consultas
  middleware/
    auth.ts                requireToken(scope)
    rate-limit.ts          rateLimitIp, rateLimitToken, cuota
    cache.ts               kvCache(ttl)
  lib/
    crypto.ts              hmacHex, sha256Hex, randomToken, timingSafeEqual
    errors.ts              ApiError, errorHandler
    validators.ts          schemas zod
    utils.ts
migrations/                generadas por drizzle-kit (+ vistas en 0001)
seed/synthetic.sql
test/unit/*.test.ts        vitest
test/http/*.jsonl          escenarios de `hono batch`
drizzle.config.ts
vitest.config.ts
.dev.vars.example
docs/api.md                guía de uso de la API pública
```

---

## Fase A — Base, datos y acceso

### Task 1: Base del proyecto y bindings

**Files:**
- Modify: `package.json`, `cloudflare.config.ts`, `src/index.ts`, `README.md`, `.gitignore`
- Create: `src/types.ts`, `src/lib/errors.ts`, `.dev.vars.example`, `vitest.config.ts`, `test/http/health.jsonl`

**Interfaces:**
- Produces: `type AppEnv = { Bindings: Env; Variables: { consumidor?: ConsumidorCtx; tokenId?: string } }`; `class ApiError(status: number, codigo: string, mensaje: string)`; `errorHandler: ErrorHandler<AppEnv>`; `GET /health → { servicio: "Verídia", ok: true }`.
- Produces bindings:
  - `DB: bindings.d1()`, `CACHE: bindings.kv()`, `ARCHIVOS: bindings.r2()`.
  - `RL_IP: bindings.rateLimit({ namespace: "1001", simple: { limit: 100, period: 60 } })`.
  - `RL_TOKEN: bindings.rateLimit({ namespace: "1002", simple: { limit: 300, period: 60 } })`.
  - `RL_REGISTRO: bindings.rateLimit({ namespace: "1003", simple: { limit: 5, period: 60 } })`.
  - `CORREO: bindings.sendEmail()`.
  - Secretos: `HMAC_SECRET`, `TOKEN_PEPPER`, `TURNSTILE_SECRET`, `ADMIN_TOKEN`, `WHATSAPP_TOKEN`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET` (R7, Task 11).
  - Textos: `CORREO_REMITENTE`, `BASE_URL`, `CUOTA_DIARIA_DEFAULT: bindings.text("10000")`.
  - Export `CuotaToken: exports.durableObject({ storage: "sqlite" })`, al que se accede con `ctx.exports.CuotaToken`.

- [ ] **Step 1:** Renombrar a `veridia` en `package.json` (`name`) y en `cloudflare.config.ts` (`worker.name`). Agregar los scripts `"test": "vitest run"`, `"db:generate": "drizzle-kit generate"` y `"db:migrate:local"` (ver Task 2).
- [ ] **Step 2:** `bun add drizzle-orm zod @hono/zod-validator @hono/zod-openapi @scalar/hono-api-reference` y `bun add -d drizzle-kit vitest`.
- [ ] **Step 3:** Declarar los bindings y el export anteriores en `cloudflare.config.ts`. Crear `src/durable/cuota-token.ts` con un `CuotaToken extends DurableObject` vacío, exportado desde `src/index.ts`. Correr `bun run typecheck` y confirmar que `.cloudflare/types` incluye `DB`, `RL_IP` y `CORREO`.
- [ ] **Step 4:** `.dev.vars.example` con todas las llaves secretas y valores falsos (`TURNSTILE_SECRET=1x0000000000000000000000000000000AA`, el secreto de prueba de Cloudflare que siempre pasa). Copiarlo a `.dev.vars`.
- [ ] **Step 5:** Escribir `test/http/health.jsonl`: `{"method":"GET","path":"/health","expect":{"status":200}}` más un caso con `/no-existe`, que espera 404 con `error.codigo = "no_encontrado"`.
- [ ] **Step 6:** Implementar `/health`, `app.notFound`, `app.onError(errorHandler)` y CORS (`hono/cors`, abierto solo en `/v1/*` y `/public/*`). Correr `bunx hono batch - < test/http/health.jsonl`. Esperado: todo `ok`.
- [ ] **Step 7:** Commit `chore: base de Verídia con bindings D1, KV, R2, rate limit y correo`.

### Task 2: Esquema Drizzle y migración inicial

**Files:**
- Create: `drizzle.config.ts`, `src/db/schema.ts`, `src/db/client.ts`, `migrations/0000_*.sql` (generada), `seed/synthetic.sql`, `test/unit/schema.test.ts`

**Interfaces:**
- Produces: `getDb(env: Env): DrizzleD1Database<typeof schema>`. Una tabla Drizzle por cada tabla de `esquema.sql`, con el mismo nombre en snake_case y los mismos CHECK (los CHECK van con `check()` de drizzle). Vistas `vPublicoAyudas` y `vPublicoContratos` declaradas con `sqliteView(...).existing()`.
- Tablas nuevas:
  - `api_consumidores(id TEXT PK, nombre TEXT NOT NULL, correo TEXT NOT NULL UNIQUE, organizacion TEXT, uso_declarado TEXT, estado TEXT NOT NULL DEFAULT 'pendiente' CHECK IN ('pendiente','activo','suspendido'), cuota_diaria INTEGER, creado_en TEXT DEFAULT CURRENT_TIMESTAMP, verificado_en TEXT)`.
  - `api_verificaciones(codigo_hash TEXT PK, consumidor_id TEXT NOT NULL REFERENCES api_consumidores, expira_en TEXT NOT NULL, usado_en TEXT)`.
  - `api_tokens(id TEXT PK, consumidor_id TEXT NOT NULL REFERENCES api_consumidores, hash TEXT NOT NULL, nombre TEXT, scopes TEXT NOT NULL DEFAULT '["publico"]', creado_en TEXT DEFAULT CURRENT_TIMESTAMP, ultimo_uso TEXT, revocado_en TEXT, expira_en TEXT)` e índice en `consumidor_id`.
  - `reportes_ciudadanos(id INTEGER PK AUTOINCREMENT, canal TEXT NOT NULL CHECK IN ('whatsapp','web','sms'), municipio TEXT, comuna TEXT, programa_id TEXT REFERENCES programas, ayuda_id TEXT REFERENCES ayudas, texto TEXT NOT NULL, telefono_hash TEXT, estado TEXT NOT NULL DEFAULT 'nuevo' CHECK IN ('nuevo','revisado','convertido_alerta','descartado'), creado_en TEXT DEFAULT CURRENT_TIMESTAMP)`.
  - `documentos.ruta_local` pasa a ser la llave de R2 (mismo nombre de columna, sin cambio de tipo).

- [ ] **Step 1:** `drizzle.config.ts` con `dialect: "sqlite"`, `schema: "./src/db/schema.ts"` y `out: "./migrations"`.
- [ ] **Step 2:** Escribir `src/db/schema.ts` y correr `bun run db:generate`.
- [ ] **Step 3:** Al final de la migración generada, pegar a mano los `CREATE VIEW v_publico_ayudas` y `v_publico_contratos` copiados literalmente de `esquema.sql`, más los cuatro `CREATE INDEX ix_*`.
- [ ] **Step 4:** `db:migrate:local` = `cf d1 migrations apply DB --local --dir migrations`. Si `cf` rechaza el nombre del binding en local, buscar la forma correcta con `bunx cf cli search "apply d1 migrations locally"` y fijarla en el script. Correrlo. Esperado: migración aplicada.
- [ ] **Step 5:** `seed/synthetic.sql` con datos sintéticos mínimos para las pruebas:
  - 3 entidades, 2 programas y 2 fuentes.
  - 8 ayudas en "Cali" (celda de 8) y 3 en "Jamundí" (celda de 3, debe quedar oculta).
  - 2 contratos con pagos, 1 documento y 1 alerta abierta.
  - 1 consumidor `activo` con `cuota_diaria = 3` y un token conocido (`vrd_testtoken0001_<secreto>`, con su hash calculado con el `TOKEN_PEPPER` de `.dev.vars.example`).

  Agregar el script `db:seed:local`. Los datos sintéticos de Pablo se agregan después en `seed/` sin cambiar estos.
- [ ] **Step 6:** Prueba `test/unit/schema.test.ts`: las tablas exportadas incluyen `apiTokens`, `apiConsumidores` y `reportesCiudadanos`, y `apiTokens.hash` es `notNull`. Correr `bun run test`.
- [ ] **Step 7:** Commit `feat(db): esquema Drizzle, migración inicial y seed sintético`.

### Task 3: Utilidades criptográficas, identidad y matching

**Files:**
- Create: `src/lib/crypto.ts`, `src/services/identity.ts`, `src/services/matching.ts`, `test/unit/crypto.test.ts`, `test/unit/identity.test.ts`, `test/unit/matching.test.ts`

**Interfaces:**
- Produces:
  - `hmacHex(secret: string, data: string): Promise<string>`.
  - `sha256Hex(data: ArrayBuffer | string): Promise<string>`.
  - `randomToken(bytes: number): string` (base64url).
  - `timingSafeEqual(a: string, b: string): boolean`.
  - `idProtegido(env: Pick<Env,"HMAC_SECRET">, tipoDoc: string, documento: string): Promise<string>`: normaliza (mayúsculas, sin puntos, espacios ni guiones) y devuelve el HMAC de `${tipoDoc}:${doc}`.
  - `normalizarNombre(s: string): string`: minúsculas, sin tildes, sin dobles espacios, con las palabras ordenadas.
  - `similitud(a: string, b: string): number`: 0..1 con Jaro-Winkler.
  - `candidatosDuplicado(nuevo, existentes): { idProtegido: string; metodo: string; score: number }[]`: devuelve `mismo_telefono` con score 1, o `nombre_similar+municipio` si `similitud ≥ 0.92` y el municipio coincide.

- [ ] **Step 1:** Escribir las pruebas que fallan:
  - `idProtegido("CC", "1.234.567")` es igual a `idProtegido("cc", "1234567")` y tiene 64 caracteres hex.
  - Con otro secreto da otro valor.
  - `normalizarNombre("  José  PÉREZ ")` es igual a `normalizarNombre("perez jose")`.
  - `similitud("jose perez","jose peres") > 0.92`.
  - `timingSafeEqual("a","ab") === false`.
- [ ] **Step 2:** Correr `bun run test`. Esperado: FAIL.
- [ ] **Step 3:** Implementar con Web Crypto (`crypto.subtle`).
- [ ] **Step 4:** Correr `bun run test`. Esperado: PASS.
- [ ] **Step 5:** Commit `feat: identidad protegida y matching de duplicados`.

### Task 4: Servicio de tokens

**Files:**
- Create: `src/services/tokens.ts`, `test/unit/tokens.test.ts`
- Modify: `src/db/queries.ts`

**Interfaces:**
- Consumes: `hmacHex`, `randomToken` y `timingSafeEqual` (Task 3); `getDb` (Task 2).
- Produces:
  - `parsearToken(raw: string): { tokenId: string; secreto: string } | null`. El formato es `^vrd_([a-z0-9]{16})_([A-Za-z0-9_-]{43})$`; cualquier otra cosa devuelve `null`.
  - `emitirToken(env, consumidorId: string, scopes: Scope[], nombre?: string): Promise<{ token: string; tokenId: string }>`.
  - `verificarToken(env, raw: string): Promise<TokenValido | null>`, donde `TokenValido = { tokenId; consumidorId; scopes: Scope[]; cuotaDiaria: number }`.
    - Busca primero en KV `tok:<tokenId>` (guarda `{hash, consumidorId, scopes, cuotaDiaria, estado}` con TTL de 300 s); si no está, en D1.
    - Compara el hash en tiempo constante.
    - Rechaza si el token está revocado, expirado o el consumidor no está `activo`.
  - `revocarToken(env, tokenId: string): Promise<void>`: marca `revocado_en` y borra `tok:<tokenId>` de KV.
  - `type Scope = "publico" | "interno" | "admin"`.

- [ ] **Step 1:** Escribir las pruebas que fallan (solo funciones puras):
  - `parsearToken` acepta un token emitido por `formatoToken()`.
  - `parsearToken` rechaza `"vrd_x"`, `"Bearer vrd_..."`, el secreto con 42 caracteres y el prefijo `"vrx_"`.
- [ ] **Step 2:** Correr `bun run test`. Esperado: FAIL.
- [ ] **Step 3:** Implementar. `tokenId` son 16 caracteres `[a-z0-9]` y el secreto es `randomToken(32)`.
- [ ] **Step 4:** Correr `bun run test`. Esperado: PASS.
- [ ] **Step 5:** Commit `feat: emisión y verificación de tokens con hash HMAC`.

### Task 5: Registro, verificación de correo, cuenta y autenticación

**Files:**
- Create: `src/services/registro.ts`, `src/services/correo.ts`, `src/services/turnstile.ts`, `src/middleware/auth.ts`, `src/routes/registro.ts`, `src/routes/cuenta.ts`, `src/routes/admin.ts`, `src/lib/validators.ts`, `test/http/registro.jsonl`, `test/http/auth.jsonl`

**Interfaces:**
- Consumes: Task 4.
- Produces:
  - `requireToken(scope: Scope): MiddlewareHandler<AppEnv>`. Lee `Authorization: Bearer <token>`. Si `parsearToken` devuelve `null`, responde 401 sin consultar KV ni D1. Fija `c.var.consumidor` y `c.var.tokenId`.
  - `POST /v1/registro { nombre, correo, organizacion?, uso, turnstile }`:
    - Limitado por `RL_REGISTRO` con la llave `cf-connecting-ip`.
    - Valida Turnstile, normaliza el correo (trim y minúsculas) y crea el consumidor `pendiente` si no existe.
    - Genera el código (`randomToken(24)`, guardado como `sha256Hex`, expira en 30 min) y envía el correo con el enlace `${BASE_URL}/v1/registro/verificar?codigo=...`.
    - **Siempre** responde 202 `{ mensaje: "Si el correo es válido, recibirás un enlace de verificación." }`.
  - `GET /v1/registro/verificar?codigo=`: código válido y sin usar → consumidor `activo`, `emitirToken(..., ["publico"])`, responde 200 `{ token, aviso: "Guárdalo: no se volverá a mostrar." }`. Si no, 400 `codigo_invalido`.
  - `GET /v1/cuenta` (scope `publico`) → `{ nombre, correo, organizacion, tokens: [{ id, nombre, creado_en, ultimo_uso }] }`.
  - `POST /v1/cuenta/tokens/rotar` → revoca el token actual y devuelve uno nuevo.
  - `POST /admin/tokens { nombre, correo, scopes }`:
    - Exige `Authorization: Bearer ${ADMIN_TOKEN}`, comparado con `timingSafeEqual`.
    - Crea el consumidor `activo` y emite el token (para funcionarios con scope `interno`).

- [ ] **Step 1:** Escribir `test/http/auth.jsonl`:
  - `/v1/cuenta` sin header → 401.
  - Con `Bearer abc` → 401.
  - Con `Bearer vrd_aaaaaaaaaaaaaaaa_<43 chars inválidos>` → 401.
  - Con el token del seed → 200 y `save` del nombre.
  - Rotar con el token del seed → 200; usar el viejo → 401; usar el nuevo → 200.
- [ ] **Step 2:** Escribir `test/http/registro.jsonl`:
  - POST válido → 202.
  - El mismo correo con mayúsculas → 202 con un body idéntico.
  - `turnstile` vacío → 400 `turnstile_invalido`.
  - `verificar?codigo=malo` → 400.
- [ ] **Step 3:** Correr `bun run db:migrate:local && bun run db:seed:local && bunx hono batch - < test/http/auth.jsonl`. Esperado: FAIL.
- [ ] **Step 4:** Implementar. En local, si `CORREO_REMITENTE` está vacío, `correo.ts` escribe el enlace con `console.log` en lugar de enviarlo.
- [ ] **Step 5:** Correr ambos batch. Esperado: todo `ok`.
- [ ] **Step 6:** Commit `feat: registro con verificación de correo, cuenta y tokens de funcionarios`.

### Task 6: Rate limit en capas y cuota diaria

**Files:**
- Create: `src/middleware/rate-limit.ts`, `test/unit/cuota.test.ts`, `test/http/rate-limit.jsonl`
- Modify: `src/durable/cuota-token.ts`, `src/index.ts`

**Interfaces:**
- Consumes: `c.var.tokenId` y `c.var.consumidor.cuotaDiaria` (Task 5).
- Produces:
  - `CuotaToken.consumir(limite: number, ahoraMs: number): Promise<{ permitido: boolean; restante: number; reiniciaEnMs: number }>`. Usa la tabla SQLite `uso(dia TEXT PRIMARY KEY, n INTEGER)`, con `dia` en formato `YYYY-MM-DD` UTC. La operación es atómica (el DO serializa las llamadas) y borra los días anteriores a 7 días.
  - `uso(): Promise<{ dia: string; n: number }[]>`, usado por `GET /v1/cuenta/uso`.
  - `diaUtc(ms: number): string` y `inicioSiguienteDiaUtc(ms: number): number`, exportadas para pruebas.
  - `rateLimitIp: MiddlewareHandler`: llave `ip:<cf-connecting-ip>`. En IPv6 se agrupa por el prefijo /64. Ignora `X-Forwarded-For`. Si el limitador rechaza, responde 429 `limite_ip` con `Retry-After: 60`.
  - `rateLimitToken: MiddlewareHandler`: llave `tok:<tokenId>` en `RL_TOKEN`. Si rechaza, 429 `limite_token`.
  - `cuota: MiddlewareHandler`: llama a `ctx.exports.CuotaToken.getByName(tokenId).consumir(...)` con `cuotaDiaria ?? CUOTA_DIARIA_DEFAULT`. Fija `X-RateLimit-Limit`, `X-RateLimit-Remaining` y `X-RateLimit-Reset`. Si la cuota se agotó, 429 `cuota_agotada` con `Retry-After` hasta la medianoche UTC. Si el DO falla, deja pasar la petición (*fail-open*) y lo registra con `console.error`; las capas 1 y 2 siguen activas.
  - Orden en `/v1/*` (excepto `/v1/registro*` y `/v1/openapi.json`): `rateLimitIp → requireToken → rateLimitToken → cuota`.

- [ ] **Step 1:** Escribir pruebas unitarias:
  - `diaUtc(Date.UTC(2026,11,12,23,59))` es `"2026-12-12"`.
  - `inicioSiguienteDiaUtc` del mismo instante es `Date.UTC(2026,11,13)`.
  - La agrupación IPv6 de `2001:db8:1:2:aaaa::1` es `2001:db8:1:2::/64`.
- [ ] **Step 2:** Escribir `test/http/rate-limit.jsonl`:
  - Con el token del seed (cuota 3), tres GET a `/v1/cuenta` → 200, con `X-RateLimit-Remaining` 2, 1 y 0.
  - La cuarta → 429 `cuota_agotada` con `Retry-After`.
  - Otra petición con `X-Forwarded-For: 1.2.3.4` sigue en 429.
- [ ] **Step 3:** Correr las pruebas. Esperado: FAIL.
- [ ] **Step 4:** Implementar.
- [ ] **Step 5:** Correr `bun run test`. Después reiniciar el estado local (volver a correr el seed y borrar `.cloudflare/state` del DO si hace falta) y correr el batch. Esperado: PASS.
- [ ] **Step 6:** Commit `feat: rate limit por IP y token, y cuota diaria en Durable Object`.

### Task 7: Archivos en R2 y caché KV

**Files:**
- Create: `src/services/archivos.ts`, `src/middleware/cache.ts`, `test/unit/archivos.test.ts`

**Interfaces:**
- Produces:
  - `llaveFuente(fuenteId: string, sha: string, ext: string): string` → `fuentes/<fuenteId>/<sha>.<ext>`.
  - `llaveDocumento(id: string, ext: string): string` → `documentos/<id>.<ext>`.
  - `guardarCrudo(env, fuenteId, body: ArrayBuffer, ext): Promise<{ llave; sha256 }>`: idempotente; si la llave existe, no la reescribe.
  - `kvCache(ttlSeg: number): MiddlewareHandler`: llave `cache:<path>?<query ordenada>`, guarda solo respuestas 200 JSON y agrega `X-Cache: HIT|MISS`.

- [ ] **Step 1:** Escribir pruebas:
  - Formato de las llaves.
  - `llaveDocumento("a/../b","pdf")` rechaza el id con `/` o `..` (lanza `ApiError` 400).
- [ ] **Step 2:** Correr las pruebas. Esperado: FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Correr las pruebas. Esperado: PASS.
- [ ] **Step 5:** Commit `feat: almacenamiento en R2 y caché en KV`.

### Task 8: Rutas de datos `/v1` con OpenAPI y documentación

**Files:**
- Create: `src/routes/datos.ts`, `src/routes/public.ts`, `src/routes/docs.ts`, `docs/api.md`, `test/http/datos.jsonl`
- Modify: `src/db/queries.ts`, `src/index.ts`

**Interfaces:**
- Consumes: los middleware de las Tasks 5 a 7 y las vistas de la Task 2.
- Produces (todas con `requireToken("publico")`, paginación `?pagina=1&por_pagina=50` con máximo 200 y respuesta `{ datos: T[], pagina, por_pagina, total }`):
  - `GET /v1/contratos?municipio=&entidad_id=&programa_id=&estado=`
  - `GET /v1/contratos/:id` → contrato + `pagos` + `verificaciones` + `alertas`.
  - `GET /v1/contratos/:id/documentos`
  - `GET /v1/documentos/:id/archivo` → stream desde R2, o 404.
  - `GET /v1/ayudas/agregados?municipio=&mes=` → `v_publico_ayudas`.
  - `GET /v1/contratos/agregados` → `v_publico_contratos`.
  - `GET /v1/programas`, `GET /v1/entidades`, `GET /v1/fuentes`.
  - `GET /v1/alertas`: solo alertas con `contrato_id`, sin `ayuda_id`.
  - `GET /public/indicadores` y `GET /public/alertas`: sin token, con `rateLimitIp` y `kvCache(300)`, solo agregados.
  - `GET /v1/openapi.json` (sin token), con título "Verídia API" y `securitySchemes.bearer`.
  - `GET /docs`: UI Scalar.

- [ ] **Step 1:** Escribir `test/http/datos.jsonl`, usando un token emitido por `/admin/tokens` con cuota alta:
  - `/v1/ayudas/agregados` incluye Cali y no incluye Jamundí.
  - `/v1/contratos?por_pagina=500` → 400.
  - `/v1/contratos/:id` incluye `pagos`.
  - `/v1/alertas` no tiene ninguna fila con `ayuda_id`.
  - `/public/indicadores` dos veces → la segunda responde `X-Cache: HIT`.
  - `/v1/openapi.json` → 200.
  - Ninguna respuesta contiene las cadenas `id_protegido`, `nombre_normalizado` ni `telefono_hash`; se verifica con un `expect` sobre el body.
- [ ] **Step 2:** Correr el batch. Esperado: FAIL.
- [ ] **Step 3:** Implementar con `OpenAPIHono` y schemas zod de respuesta que listen los campos de forma explícita, para que ninguna columna PII se filtre por un `select *`.
- [ ] **Step 4:** Escribir `docs/api.md` con estas secciones:
  - Registro y verificación.
  - Uso del token (`Authorization: Bearer`).
  - Rotación y revocación.
  - Límites (100/min por IP, 300/min por token, cuota diaria) y lectura de los headers `X-RateLimit-*`.
  - Códigos de error.
  - Política de datos (k ≥ 5, sin PII).
  - Ejemplos con `curl`.
- [ ] **Step 5:** Correr el batch. Esperado: todo `ok`.
- [ ] **Step 6:** Commit `feat: API pública /v1 con OpenAPI y documentación`.

---

## Fase B — Rutas internas del dominio (scope `interno`)

Todas con `rateLimitIp → requireToken("interno") → rateLimitToken`, sin cuota diaria. Cada ruta valida su entrada con `@hono/zod-validator` y tiene su `test/http/<ruta>.jsonl`, que cubre un caso válido, uno inválido (400) y uno con token `publico` (403 `scope_insuficiente`).

### Task 9: Import de fuentes y entidades

**Files:** `src/routes/import.ts`, `src/services/socrata.ts`, `test/http/import.jsonl`, `test/unit/socrata.test.ts`

**Interfaces:**
- `POST /import?tipo=entidades|programas|ayudas|contratos&fuente_id=`: body CSV (`text/csv`) o JSON array.
  - Guarda el crudo con `guardarCrudo` y actualiza `fuentes.sha256` y `fuentes.descargada_en`.
  - Hace upsert por PK, en lotes de 50 con `db.batch`.
  - Responde `{ insertados, actualizados, errores: [{ fila, mensaje }] }`.
- `socrata.ts`: `traerContratos(params: { desde: string; municipio?: string }): Promise<ContratoSecop[]>` y `mapearContrato(row): NewContrato`. Consulta el dataset `jbjy-vk9h` de datos.gov.co con `$where`, `$limit` y `$offset`.

- [ ] **Step 1:** Pruebas:
  - `mapearContrato` con una fila de ejemplo de SECOP (fixture en `test/fixtures/secop-contrato.json`) produce `id_contrato` y `valor` numéricos.
  - En el batch, un CSV con 2 filas válidas y 1 inválida devuelve `insertados: 2` y un error.
- [ ] **Step 2:** Correr las pruebas. Esperado: FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Correr las pruebas. Esperado: PASS.
- [ ] **Step 5:** Commit.

### Task 10: Beneficiarios, entregas y semáforo

**Files:** `src/routes/beneficiarios.ts`, `src/routes/entregas.ts`, `src/routes/semaforo.ts`, `src/services/semaforo.ts`, `test/unit/semaforo.test.ts`, `test/http/beneficiarios.jsonl`

**Interfaces:**
- `POST /beneficiarios { tipo_doc, documento, nombre, municipio, comuna?, telefono? }`:
  - Calcula `idProtegido` y `nombre_normalizado`; el teléfono se guarda como `hmacHex(HMAC_SECRET, telefono)`.
  - Crea filas en `posibles_duplicados` a partir de `candidatosDuplicado`.
  - Responde `{ id_protegido, posibles_duplicados: number }`. El documento nunca se guarda.
- `POST /entregas { id_protegido?, entidad_id, programa_id?, monto, tipo, fecha, fuente }` → crea una `ayuda` con estado `reportada`.
- `GET /semaforo/:id_protegido` → `{ color: "verde"|"amarillo"|"rojo", razones: string[] }`. La regla es `calcularSemaforo(ayudas, confirmaciones, alertas)`:
  - **rojo:** alguna alerta abierta de severidad alta, o confirmación `nada`.
  - **amarillo:** confirmación `menos`, ayuda `en_disputa`, posibles duplicados pendientes, o ayuda reportada hace más de 30 días sin confirmar.
  - **verde:** el resto.

- [ ] **Step 1:** Pruebas unitarias de `calcularSemaforo`, un caso por regla. En el batch: registrar el mismo documento dos veces da el mismo `id_protegido`.
- [ ] **Step 2:** Correr las pruebas. Esperado: FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Correr las pruebas. Esperado: PASS.
- [ ] **Step 5:** Commit.

### Task 11: Alertas, reportes ciudadanos y WhatsApp

**Files:** `src/services/alerts.ts`, `src/routes/reportes.ts`, `src/routes/whatsapp.ts`, `src/services/whatsapp.ts`, `test/unit/alerts.test.ts`, `test/http/whatsapp.jsonl`

**Interfaces:**
- `evaluarContrato(contrato, pagos, documentos): NuevaAlerta[]`, con estas reglas:
  - `pagado_sin_informe`: `valor_pagado > 0` y ningún documento `informe_contratista`. Severidad alta.
  - `diferencia_tablero`: `|valor - valor_tablero| / valor > 0.05`. Severidad media.
  - `pago_sobre_valor`: `valor_pagado > valor`. Severidad alta.
- `evaluarAyuda(ayuda, confirmaciones): NuevaAlerta[]`:
  - `confirmacion_nada`: severidad alta.
  - `confirmacion_menos`: si `monto_reportado < monto * 0.9`, severidad media.
- `POST /reportes`: es interno; el canal web público queda fuera de alcance. Crea un `reportes_ciudadanos`.
- `GET /webhook/whatsapp`: verificación de Meta (`hub.mode=subscribe`, `hub.verify_token == WHATSAPP_VERIFY_TOKEN`) → responde `hub.challenge`; si no, 403.
- `POST /webhook/whatsapp`:
  - Valida `X-Hub-Signature-256` (`sha256=<hex HMAC-SHA256(WHATSAPP_APP_SECRET, cuerpo crudo)>`) con `timingSafeEqual`; si falla, 401 (R7). `WHATSAPP_TOKEN` es solo para enviar mensajes.
  - Las respuestas `todo`, `menos` o `nada` crean una `confirmacion`; el texto libre crea un `reportes_ciudadanos` con canal `whatsapp`.
  - Responde siempre 200 rápido y procesa con `c.executionCtx.waitUntil`.
- Las rutas de WhatsApp no usan `requireToken`, pero sí `rateLimitIp`.

- [ ] **Step 1:** Pruebas unitarias, una por regla de alerta. En el batch:
  - Verificación GET con un token correcto o incorrecto.
  - POST sin firma → 401.
- [ ] **Step 2:** Correr las pruebas. Esperado: FAIL.
- [ ] **Step 3:** Implementar.
- [ ] **Step 4:** Correr las pruebas. Esperado: PASS.
- [ ] **Step 5:** Commit.

---

## Fase C — Cierre

### Task 12: Endurecimiento y documentación de despliegue

- [ ] **Step 1:** Documentar en `README.md`:
  - Las reglas de WAF y rate limiting por zona que se configuran en el panel de Cloudflare: capa de borde antes del worker, bloqueo de ASN abusivos y challenge en `/v1/registro`.
  - Crear el widget Turnstile.
  - Habilitar Email Sending para el remitente.
  - Los secretos que hay que cargar con `cf`.

  Todo esto lo ejecuta una persona; el agente no crea recursos.
- [ ] **Step 2:** Correr `bun run typecheck && bun run test && bun run build` y todos los `test/http/*.jsonl`. Esperado: todo verde.
- [ ] **Step 3:** Commit.

### Task 13 (pendiente de decisión): alcance de los datos

Revisar con el usuario el alcance de los datos expuestos por `/v1`:

1. Lo actual.
2. Ayudas individuales sin identificar.
3. Niveles con aprobación manual.

Según la decisión, agregar las rutas o un nivel `investigador` en `api_consumidores`.
