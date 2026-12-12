# Escenarios HTTP

Se ejecutan con `bun run test:http` (migra y siembra el D1 local con `seed/synthetic.sql`).

## Tokens de prueba (sintéticos)

El hash guardado es `hex(HMAC-SHA256(clave = TOKEN_PEPPER de .dev.vars.example, mensaje = secreto))`.

| Uso | Cuota diaria | Token |
| --- | --- | --- |
| Solo la prueba de rate limit | 3 | `vrd_testtoken0000001_FAKE-secret-uno-000000000000000000000000000` |
| Pruebas de auth y datos | 100000 | `vrd_testtoken0000002_FAKE-secret-dos-000000000000000000000000000` |

Ambos consumidores están `activo` y sus tokens tienen scopes `["publico"]`.

`auth.jsonl` usa solo el token 2. La rotación se prueba con un token emitido en el mismo batch por
`POST /admin/tokens` (con `ADMIN_TOKEN` de `.dev.vars.example`), para no revocar los del seed.
`registro.jsonl` hace 5 `POST /v1/registro`, justo el límite de `RL_REGISTRO` (5 por minuto e IP);
ese contador persiste en `.cloudflare/state` entre corridas de `hono batch`.
