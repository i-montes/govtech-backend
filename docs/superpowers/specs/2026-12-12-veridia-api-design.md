# Verídia — diseño de la API

Fecha: 2026-12-12

## Intención

Verídia es el registro único de apoyos y contratación por el sismo del 10 de agosto de 2026.
Un worker de Cloudflare (Hono) recibe datos de entidades, fuentes públicas (SECOP/Socrata),
beneficiarios y WhatsApp, cruza duplicados, calcula alertas y expone la información a terceros
(periodistas, ONG, entidades de control) por medio de una API con token.

## Metas

- Esquema de `esquema.sql` como base en D1, modelado con Drizzle.
- API pública versionada (`/v1`) con acceso por token: registro con nombre y correo,
  verificación del correo, emisión del token, rotación y revocación.
- Rate limit difícil de evadir y difícil de tumbar.
- Documentación de la API (OpenAPI + página `/docs`).
- Rutas internas del dominio: import, beneficiarios, semáforo, entregas, reportes, WhatsApp.

## No metas (por ahora)

- Panel web de administración.
- Niveles de acceso con aprobación manual (decisión aplazada, ver "Pendiente").

## Anti-metas

- Publicar PII o datos que permitan reidentificar beneficiarios.
- Que un registro masivo o un cliente abusivo degrade el servicio para los demás.

## Restricciones

- CLI `cf`, no wrangler. Bindings en `cloudflare.config.ts`; secretos en `.dev.vars`.
- Gestor de paquetes: bun (hay `bun.lock`).
- Nombre técnico `veridia` (worker, bucket, base); nombre visible **Verídia**.
- Nunca escribir el tipo de bindings a mano: usar el `Env` generado por `bun run typecheck`.

## Enfoques considerados para el rate limit

1. **Contadores en KV** — descartado: consistencia eventual (~60 s) y 1 escritura/s por llave;
   ráfagas desde varias regiones lo superan.
2. **Solo `bindings.rateLimit()`** — rápido y barato, pero por ubicación y aproximado; sirve contra
   ráfagas, no como cuota exacta.
3. **Capas (elegido):** `rateLimit` por IP antes de todo trabajo → `rateLimit` por token → cuota
   diaria exacta por token en un Durable Object (SQLite). KV solo como caché de tokens válidos y
   de respuestas públicas. Registro protegido con Turnstile + límite por IP + verificación de correo.

## Decisiones

- **Drizzle** (`drizzle-orm/d1`) para tablas; las vistas `v_publico_*` se mantienen en SQL dentro de
  la migración y Drizzle las declara con `sqliteView(...).existing()`.
- **Tokens:** formato `vrd_<tokenId>_<secreto>`; se guarda solo `HMAC-SHA256(TOKEN_PEPPER, secreto)`.
  El token se muestra una vez. Alcances (`scopes`): `publico`, `interno`, `admin`.
- **Funcionarios** usan el mismo sistema de tokens con scope `interno`, emitidos por un endpoint
  admin protegido con el secreto `ADMIN_TOKEN`.
- **R2:** `fuentes/<fuente_id>/<sha256>.<ext>` (crudos), `documentos/<id_documento>.<ext>` (SECOP).
- **Docs:** `@hono/zod-openapi` en rutas públicas, `/v1/openapi.json` y UI Scalar en `/docs`.

## Pendiente (decisión del usuario, al final)

Alcance de los datos vía API. Por defecto se implementa: contratación, pagos, documentos,
verificaciones, alertas de contratos, programas, entidades y fuentes en detalle; ayudas solo
agregadas (k ≥ 5). Alternativas: ayudas individuales sin identificar, o niveles con aprobación manual.
