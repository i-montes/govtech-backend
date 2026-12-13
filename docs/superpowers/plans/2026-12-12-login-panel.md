# Login del panel Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A real two-step login (email first, then a 6-digit code) for the web panel. It serves the entity admin (role `funcionario`) and the veeduría (role `veeduria`). It adds `vsp_` sessions with immediate revocation and an access log, and uses demo accounts with code `123456`.

**Architecture:** The login reuses the operator login's building blocks: the peppered HMAC, `contadores_solicitud` for anti-enumeration, and KV tombstone plus cache for revocation. Panel codes and sessions get their own tables, because `sesiones.dispositivo_id` is NOT NULL. Migration 0005 is additive only. Routes live under `/panel` and are documented in `/docs` (OpenAPI) and `docs/api.md`.

**Tech Stack:** Hono on Cloudflare Workers, Drizzle with D1, KV, zod, `@hono/zod-openapi`, vitest, and `hono batch` HTTP tests through `scripts/test-http.ts`. Use bun and the `cf` CLI. Do not use wrangler and do not run `cf dev`.

**Spec:** `docs/superpowers/specs/2026-12-12-login-panel-design.md`

## Global Constraints

- **Roles allowed into the panel:** `funcionario` and `veeduria` only. An `operador` account is treated exactly like a nonexistent email.
- **Code:**
  - 6 digits, valid for 10 minutes, 3 attempts per solicitud.
  - Demo accounts (`es_demo = 1`) always use `123456` and send nothing.
  - Real accounts get a uniform random code. It goes to email (`enviarCorreo`) and to WhatsApp (`enviarTexto`). In local (`esLocal`), it is written to the log only.
- **Lockout:** when the 3 attempts of a real solicitud run out, set `usuarios.bloqueado_hasta` = now + 15 min. While the lock lasts (R-P4), `/panel/sesion/codigo` shows the account's real masked celular, sends nothing, creates no code row and anchors a fake solicitud. Deactivated accounts and `operador` emails use `celularFalso`.
- **Session:**
  - Token `vsp_<16 [a-z0-9]>_<43 base64url>`. The stored hash is `hmacHex(TOKEN_PEPPER, secreto)`.
  - Expires 8 h after issuance.
  - Validation order: KV tombstone `rsesp:<id>` (TTL 120 s), then KV cache `sesp:<id>` (60 s), then D1.
  - Revocation order: tombstone first, then the D1 write, then delete the cache.
- **Token separation:** `vsp_` never authenticates in `/operador` or `/v1`. `vso_` and `vrd_` never authenticate in `/panel`.
- **Anti-enumeration:** `/panel/sesion/codigo` always answers `202` with `{ solicitud, enviado_a: { correo, celular }, expira_en, intentos_max: 3 }`. The fields and shape must not depend on whether the account exists.
  - The masked email is derived from the typed email.
  - The celular is the real masked one when a panel-role account exists and is active. Otherwise it is `celularFalso` of the normalized email.
  - A fake solicitud is anchored in `contadores_solicitud`. `/verificar` answers `401 codigo_invalido` "Correo o código incorrectos." with `intentos_restantes`, identically for every cause.
- **Email:** normalized as trim plus lowercase. Masked as first character + `*****` + `@domain`, so the length is not revealed. Example: `n*****@cali.gov.co`.
- **Access log `bitacora_accesos`:**
  - Events: `codigo_solicitado`, `codigo_fallido`, `ingreso`, `bloqueo`, `cierre`.
  - `usuario_id` is NULL when there is no account. `origen` = `hmacHex(HMAC_SECRET, claveIp(c))`.
  - Never store the email in clear text or the code.
  - Write it inside `waitUntil` so timing does not reveal anything.
- **Limits:** 5 codes per hour per account. `RL_REGISTRO` per IP on `/panel/sesion/codigo` and `/panel/sesion/verificar`, raising `429 limite_sesion`. `rateLimitIp` applies to `/panel/*`.
- **Responses:**
  - Every `/panel/*` response, including errors, carries `Cache-Control: no-store`.
  - A malformed body gets `400 datos_invalidos`.
  - An invalid session gets `401 sesion_invalida` "Sesión ausente o vencida.".
- **Demo accounts:** seeded and restored daily by `asegurarDemo`.
  - `demo_panel_cali`: "Admin Demo Cali", `admin.demo@cali.gov.co`, `funcionario`, entity `demo_ent_cali`, phone `+573000009001`, CC `1000000101`, issued `2011-03-10`.
  - `demo_panel_veeduria`: "Veeduría Demo", `veeduria.demo@veridia.example`, `veeduria`, no entity, phone `+573000009002`, CC `1000000102`, issued `2011-03-11`.
- **Migration:** `migrations/0005_panel.sql` contains only `ALTER TABLE … ADD COLUMN`, `CREATE TABLE` and `CREATE INDEX`. Leave 0000–0004 byte-identical.
- **Commits:** Spanish messages. Never add `Co-Authored-By`, `Claude-Session` or "Generated with" lines. Implementers never spawn subagents.
- **Verification:** `bun run typecheck && bun run test && bun run build && bun run test:http` must pass at the end of every task.

## Review Focus

1. **Enumeration through `/panel/sesion/codigo`.** Compare an existing email, a nonexistent one, an `operador` email, a locked account and a deactivated one. Status, fields, `intentos_max`, and the format of `enviado_a` must match. The real celular appears only for an active panel account (locked or not, R-P4).
2. **Lockout side channel.** The 3rd failure on a real solicitud locks the account. The `/verificar` response must look the same as a fake solicitud's 3rd failure. Per R-P4, a locked account's next `/codigo` shows its real masked celular, sends nothing, creates no code row and anchors a fake solicitud; deactivated accounts and `operador` emails use `celularFalso`.
3. **Cross-token use.** `vsp_` on `/operador/sesion` and `/v1/programas`, and `vso_` or `vrd_` on `/panel/sesion`, all give 401 with the code of the route they were sent to.
4. **Revocation.** After `/panel/sesion/cerrar` or deactivating the user, the very next request gives 401, even with a warm `sesp:` cache.
5. **Log scoping.** A `funcionario` sees only events of accounts in its own entity. No event ever exposes `origen` or an email.

---

### Task 1: Esquema, migración 0005 y consultas

**Files:**
- Modify: `src/db/schema.ts` (`usuarios.correo`; new `codigosPanel`, `sesionesPanel`, `bitacoraAccesos`)
- Create: `migrations/0005_panel.sql`, generated with `bun run db:generate`, plus its snapshot and journal entry
- Create: `src/db/panel.ts`
- Test: `test/unit/esquema-panel.test.ts`, using the `node:sqlite` approach of `test/unit/esquema-operador.test.ts`

**Interfaces:**
- Produces, in `src/db/panel.ts`, all taking `env: Pick<Env,'DB'>`:
  - `obtenerUsuarioPorCorreo(env, correo): Promise<{ id, rol, nombre, entidadId, telefono, estado, bloqueadoHasta, esDemo } | null>`
  - `crearCodigoPanel(env, { id, usuarioId, codigoHash, expiraEn, creadoEn, origen }): Promise<void>`
  - `obtenerCodigoPanel(env, id)`
  - `registrarIntentoFallidoPanel(env, id): Promise<number | null>`: atomic `UPDATE … RETURNING intentos`
  - `consumirCodigoPanel(env, id, ahora): Promise<boolean>`: a single guarded UPDATE with `usado_en IS NULL`, `expira_en > ahora` and `intentos < 3`
  - `contarCodigosPanelDesde(env, usuarioId, desde): Promise<number>`
  - `bloquearUsuario(env, id, hasta): Promise<void>`
  - `insertarSesionPanel(env, { id, usuarioId, hash, expiraEn, creadoEn })`
  - `obtenerSesionPanelVigente(env, id)`: joins `usuarios` to get the state and role
  - `revocarSesionPanel(env, id, ahora)`
  - `idsSesionesPanelVivas(env, usuarioId, ahora): Promise<string[]>`
  - `registrarAcceso(env, { id, usuarioId: string | null, evento, origen, creadoEn })`
  - `listarBitacora(env, { entidadId: string | null, pagina, porPagina }): Promise<{ evento, usuario: { nombre, rol } | null, creado_en }[]>`. When `entidadId` is null, list all events. Otherwise list only events whose user belongs to that entity. Order is `creado_en DESC`.
  - `insertarCuentaPanel(env, {...})`

- [ ] **Step 1: Write the failing schema test.** Apply 0000–0005 on `node:sqlite` and assert:
  - `usuarios.correo` exists and is unique when not null; two NULLs are allowed.
  - `codigos_panel.intentos` CHECK 0..3.
  - The `bitacora_accesos.evento` CHECK rejects `otro`.
  - The `sesiones_panel.usuario_id` FK rejects an unknown user.
  - 0000–0004 still apply unchanged.
- [ ] **Step 2: Run `bunx vitest run test/unit/esquema-panel.test.ts`.** Expected: FAIL, because 0005 does not exist yet.
- [ ] **Step 3: Implement the schema, generate 0005 and write `src/db/panel.ts`.** Check that 0005 contains only additive statements.
- [ ] **Step 4: Run the test (PASS), then the full verification.**
- [ ] **Step 5: Commit** "feat(panel): esquema y consultas del login del panel (migración 0005)".

### Task 2: Pedir y verificar el código, cuentas demo

**Files:**
- Create: `src/services/acceso-panel.ts`, `src/routes/panel.ts`
- Modify: `src/services/sesion-token.ts`: make `formatoSesion` and `parsearSesion` accept the prefix (`'vso' | 'vsp'`) without changing current `vso_` behavior. Add `correoEnmascarado(correo)`.
- Modify: `src/services/demo-operador.ts` (`asegurarDemo`): add the two demo panel accounts. On every run, restore them to `activo` with `bloqueado_hasta = NULL`, using UPDATEs scoped strictly to their ids.
- Modify: `src/index.ts`: mount `/panel` with `rateLimitIp` and a `Cache-Control: no-store` middleware. This is the same pattern as `/operador`, so extract it if that's convenient.
- Test: `test/unit/acceso-panel.test.ts`, `test/http/panel.jsonl` (new IPs 203.0.113.50–59; rotate every ≤5 code or verify calls)

**Interfaces:**
- Consumes: Task 1's `src/db/panel.ts`. From `acceso-operador.ts`: `anclarSolicitud`, `falloSinFila`, `contadorDe`, `solicitudCaducada` and `INTENTOS_MAX`. From `sesion-token.ts`: `celularEnmascarado` and `celularFalso`.
- Produces:
  - `solicitarCodigoPanel(env, ctx, { correo, origen, ahoraMs }): Promise<RespuestaCodigoPanel>`
  - `verificarCodigoPanel(env, ctx, { solicitud, codigo, origen, ahoraMs }): Promise<{ ok: true; token; expiraEn; usuario: { nombre, rol, entidad: { id, nombre, nit } | null } } | { ok: false; intentosRestantes: number }>`
  - `CODIGO_DEMO_PANEL = '123456'`
  - `codigoAleatorioPanel(): string` (6 digits, uniform)
  - the `panel` router in `src/routes/panel.ts`

- [ ] **Step 1: Write the failing unit tests.**
  - `codigoAleatorioPanel` matches `/^\d{6}$/`.
  - `correoEnmascarado(' Nombre@Cali.gov.co ')` returns `'n*****@cali.gov.co'`.
  - For an existing panel email, a nonexistent email and an `operador` email, the response has identical keys and `intentos_max: 3`.
  - The demo account verifies with `123456` and gets a token starting with `vsp_`.
  - Three wrong codes on a real account set `bloqueado_hasta`, and the next `/codigo` uses `celularFalso`.
- [ ] **Step 2: Run them.** Expected: FAIL (module missing).
- [ ] **Step 3: Implement the service and the routes `POST /panel/sesion/codigo` and `POST /panel/sesion/verificar`.** Follow the operator's anti-enumeration and `waitUntil` layout in `src/services/acceso-operador.ts`. Log the events as in Global Constraints. The email subject is "Tu código de acceso a Verídia". The body is the code plus "Vence en 10 minutos. No lo compartas con nadie."
- [ ] **Step 4: Add the HTTP lines to `test/http/panel.jsonl`.**
  1. Seed via `POST /admin/demo/sembrar`.
  2. The entity demo gets `/codigo` 202 with `enviado_a.correo` = `a*****@cali.gov.co`, then `/verificar` with `123456` gives 200. Assert `usuario.rol: "funcionario"`, `usuario.entidad.nombre: "Alcaldía de Cali"`, the token prefix `vsp_`, and the `Cache-Control` header `no-store`.
  3. The veeduría demo gets 200 with `rol: "veeduria"` and `entidad: null`.
  4. `/codigo` for `nadie@ejemplo.gov.co` gives 202 with the same keys.
  5. `/verificar` with `000000` gives 401 `codigo_invalido` with `intentos_restantes`.
  6. A malformed body gives 400 `datos_invalidos`.
- [ ] **Step 5: Run the full verification and commit** "feat(panel): pedir y verificar el código del panel con cuentas demo".

### Task 3: Sesión del panel, cierre y bitácora

**Files:**
- Modify: `src/services/acceso-panel.ts`: add `verificarSesionPanel` and `revocarSesionesPanel`
- Create: `src/middleware/sesion-panel.ts` (`requireSesionPanel`, reusing `extraerBearer` and `sesionInvalida`)
- Modify: `src/routes/panel.ts`, `src/routes/admin.ts`
- Test: `test/unit/sesion-panel.test.ts`, `test/http/panel.jsonl`

**Interfaces:**
- Produces:
  - `verificarSesionPanel(env, raw): Promise<{ sesionId, usuarioId, rol, entidadId, expiraEn } | null>`
  - `revocarSesionesPanel(env, ids): Promise<void>`
  - `c.get('sesionPanel')`, typed in `AppEnv`

- [ ] **Step 1: Write the failing unit tests.**
  - A tombstone beats a valid cache, and D1 is not read.
  - An expired cached session is rejected.
  - A user who is no longer `activo` is rejected.
  - A `vso_` or `vrd_` token is rejected before KV or D1 is touched.
  - `revocarSesionesPanel` writes the tombstone before D1 and deletes the cache last.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement the session layer and the routes.**
  - `GET /panel/sesion` returns `{ usuario: { nombre, rol, entidad }, expira_en }`.
  - `POST /panel/sesion/cerrar` returns 204 and logs `cierre`.
  - `GET /panel/bitacora?pagina=&por_pagina=` reuses `PaginacionQuery` from `src/routes/v1/comun.ts`. A `veeduria` sees everything. A `funcionario` sees its own entity only.
  - The existing `POST /admin/usuarios/:id/desactivar` must also revoke the user's live panel sessions through `revocarSesionesPanel`.
- [ ] **Step 4: Add HTTP lines.**
  - Run `GET /panel/sesion` twice with the entity token, to warm the cache.
  - Check `GET /panel/bitacora` with the entity token: it contains `ingreso`, has no `origen` key, and has no `@`.
  - With the veeduría token it gives 200.
  - The entity token sent to `/operador/sesion` gives 401 `sesion_invalida`, and sent to `/v1/programas` gives 401 `token_invalido`.
  - The seed `vrd_` token sent to `/panel/sesion` gives 401 `sesion_invalida`.
  - `/panel/sesion/cerrar` gives 204, and then `/panel/sesion` gives 401.
- [ ] **Step 5: Run the full verification and commit** "feat(panel): sesión del panel, cierre y bitácora de accesos".

### Task 4: Alta provisional de cuentas y documentación

**Files:**
- Modify: `src/routes/admin.ts`: `POST /admin/panel/cuentas`
- Create: `src/routes/docs-panel.ts` (`registrarDocsPanel(registro: Registro)`, same pattern as `src/routes/docs-operador.ts`, tag "Panel", security scheme `sesionPanel`). Call it from `src/routes/docs.ts`. Add the admin route to `src/routes/docs-internas.ts`.
- Modify: `docs/api.md`: a "Panel (admin de entidad y veeduría)" section with the two-step flow, every endpoint and the new errors. Every `new ApiError(` code must be in the error table.
- Modify: `README.md`: demo panel accounts, code `123456`, and migration 0005 in the production order (apply 0005, then merge, then seed).
- Test: `test/http/panel.jsonl`, plus `test/unit/docs-rutas.test.ts`, extended to list the `/panel` routes

**Interfaces:**
- Consumes: `insertarCuentaPanel` from Task 1, and `normalizarDocumento` and `hmacHex` as the operator seeding uses them.

- [ ] **Step 1: Write the failing tests.**
  - `docs-rutas` expects `/panel/sesion/codigo`, `/panel/sesion/verificar`, `/panel/sesion`, `/panel/sesion/cerrar`, `/panel/bitacora` and `/admin/panel/cuentas` under the right tags.
  - HTTP: `POST /admin/panel/cuentas` with `ADMIN_TOKEN` creates a `veeduria` account and returns 201 `{ id }`. Repeating it gives 409. Without the token it gives 401. An invalid `rol: "operador"` gives 400.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement the endpoint and the docs.** The account is created with `es_demo = 0`.
  - Validation: email; `rol` is `funcionario` or `veeduria`; `entidad_id` is required for `funcionario`; the phone is E.164; document fields as in the operator login.
  - Error codes: `409 cuenta_existente` when the email, phone or document already exists, and `404 entidad_no_encontrada`.
- [ ] **Step 4: Run the full verification.** Check that `/v1/openapi.json` lists the panel routes.
- [ ] **Step 5: Commit** "feat(panel): alta provisional de cuentas y documentación del panel".
