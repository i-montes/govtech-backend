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

`datos.jsonl` emite su propio token por `POST /admin/tokens` (cuota por defecto, 10000) y cubre
`/v1` (datos), `/public`, `/v1/openapi.json` y `/docs`. El seed sube a R2 local los archivos de
`seed/r2/` (llave = ruta relativa); `doc_sintetico_1` tiene archivo y `doc_sintetico_2` no.

`import.jsonl` emite un token `interno` y uno `publico` por `POST /admin/tokens` y prueba
`POST /import`: el 403 `scope_insuficiente` con el token `publico`, validaciones (400, 415), un CSV
con una fila inválida, un JSON que actualiza, una importación de ayudas con un `id_protegido` mal
formado y una llave foránea inexistente, y un CSV con columna `Documento` que se rechaza entero
(400 `columnas_prohibidas`), un CSV sin encabezado (400 `columnas_desconocidas`, sin repetir sus
valores) y comprueba que el `sha256` de la fuente no cambió tras esos rechazos. Corre después de `datos.jsonl`
(orden alfabético), así que las entidades que agrega no cambian sus conteos. El 413 por tamaño se
prueba en `test/unit/importar.test.ts`: `hono batch` recalcula `content-length`. Ahí también
están el tope de 500 filas (413 `demasiadas_filas`) y que ninguna guarda toca R2 ni D1.

## Llaves extra del runner

`scripts/test-http.ts` añade dos llaves que `hono batch` ignora:

- `expectSaved`: compara valores guardados con `save` (p. ej. headers).
- `expectNotContains`: lista de cadenas que el cuerpo de la respuesta no debe contener. Se usa
  para comprobar que no salen PII (`id_protegido`, `nombre_normalizado`, `telefono_hash` y los
  valores sintéticos del beneficiario del seed).

## Presupuesto del límite por IP

Todas las peticiones salen de la misma IP local y `RL_IP` permite 100 por minuto; el contador
persiste entre archivos. La suite completa hace 80 peticiones limitadas por IP (auth 23, datos 27,
import 13, rate-limit 10, registro 7), así que quedan 20 de margen. Al agregar escenarios, mantener el total
por debajo de 100.
