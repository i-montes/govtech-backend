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
Celdas de ayudas del seed: Cali (8 personas distintas, visible), Jamundí (3), Yumbo (1 persona con 5
ayudas) y Palmira (5 individuales sin `id_protegido`, que no cuentan como personas), las tres
ocultas. La alerta mixta abierta del contrato 2 no cuenta en `con_alertas` (queda en 1).

`import.jsonl` emite un token `interno` y uno `publico` por `POST /admin/tokens` y prueba
`POST /import`: el 403 `scope_insuficiente` con el token `publico`, validaciones (400, 415), un CSV
con una fila inválida, un JSON que actualiza, una importación de ayudas con una individual sin `id_protegido` (rechazada, R20),
un `id_protegido` mal formado, una llave foránea inexistente y una agregada con `id_protegido` (rechazada), y un CSV con columna `Documento` que se rechaza entero
(400 `columnas_prohibidas`), un CSV sin encabezado (400 `columnas_desconocidas`, sin repetir sus
valores) y comprueba que el `sha256` de la fuente no cambió tras esos rechazos. Corre después de `datos.jsonl`
(orden alfabético), así que las entidades que agrega no cambian sus conteos. El 413 por tamaño se
prueba en `test/unit/importar.test.ts`: `hono batch` recalcula `content-length`. Ahí también
están el tope de 500 filas (413 `demasiadas_filas`) y que ninguna guarda toca R2 ni D1.

`beneficiarios.jsonl` emite un token `interno` por `POST /admin/tokens` y usa el token 2 del seed
(`publico`) para los 403 `scope_insuficiente` de `POST /beneficiarios` y `GET /semaforo/:id`.
Registra dos beneficiarios con el mismo teléfono en distinto formato (`+57 300 555 0101` y
`300 555 0101`, que se canonicaliza con el prefijo 57): el segundo da un posible duplicado. Repetir el primer documento con puntos da el
mismo `id_protegido`, 200 y sigue habiendo un solo duplicado pendiente. Luego crea una entrega de
hace más de 30 días y comprueba el semáforo (`amarillo`) y `GET /beneficiarios/:id/estado`. El hash
que `expectNotContains` busca en ese paso es `hmac(HMAC_SECRET de .dev.vars.example, "tel:573005550101")`.

`admin.jsonl` prueba la revocación y la recuperación de cuentas: emite un token (`publico` e `interno`)
por `POST /admin/tokens`, busca al consumidor por correo (normalizado; 404 si no existe, 400 si no es
un correo, 401 sin `ADMIN_TOKEN`), revoca el token (después da 401 en `/v1/cuenta`; 404 con un id
desconocido), lo reemite (el nuevo funciona y conserva el scope `interno`), suspende (el nuevo da
401; reemitir da 409), reactiva (el token sigue revocado) y reemite otra vez (funciona). Corre
primero (orden alfabético) con su propio correo, así que no cambia los conteos de los demás.

`evaluar-alertas.jsonl` prueba `POST /alertas/contratos/:id/evaluar`: `CO1.PCCNTR.9000002` (pagado sin
informe) da `nuevas: 1` y la segunda vez `nuevas: 0`; `CO1.PCCNTR.9000001` no da alertas. Luego
comprueba el `detalle` por `/v1/contratos/:id`. Se llama así, y no `alertas.jsonl`, para correr
después de `datos.jsonl` (orden alfabético): la alerta nueva cambiaría sus conteos de alertas.

`reportes.jsonl` prueba `POST /reportes` (403 con token `publico`, 201, 400 por canal o texto,
400 `referencia_invalida` sin repetir el id) y que el texto no sale por `/public/alertas` ni
`/v1/alertas`.

`whatsapp.jsonl` prueba `GET /webhook/whatsapp` (200 con el challenge en `text/plain`, 403, 400) y
`POST /webhook/whatsapp` (401 sin firma o con firma mala, 400 si el JSON firmado no parsea). Registra
dos beneficiarios con teléfono y una entrega para cada uno. El procesamiento corre en `waitUntil`,
así que los efectos se comprueban con el `GET /semaforo/:id` siguiente (estable en local: no hizo
falta esperar). A: "Nada" → `rojo` con la alerta alta. B: "todo", "menos 195.000" (no llega a
alerta) → `amarillo`; el mismo mensaje "todo" reenviado (mismo id) no cambia nada, porque un
duplicado con la misma fecha e id mayor ganaría y daría `verde`; un botón `respuesta_todo` sí da
`verde`. El 413 (256 KB) se prueba en `test/unit/whatsapp.test.ts`.

## Llaves extra del runner

`scripts/test-http.ts` añade cuatro llaves que `hono batch` ignora:

- `expectSaved`: compara valores guardados con `save` (p. ej. headers).
- `expectContains`: lista de cadenas que el cuerpo de la respuesta debe contener (p. ej. `"rol":"operador"` en la bitácora del panel).
- `expectNotContains`: lista de cadenas que el cuerpo de la respuesta no debe contener. Se usa
  para comprobar que no salen PII (`id_protegido`, `nombre_normalizado`, `telefono_hash` y los
  valores sintéticos del beneficiario del seed).
- `firmaWhatsApp: true`: el runner firma el paso como Meta y agrega
  `x-hub-signature-256: sha256=<hex HMAC-SHA256(WHATSAPP_APP_SECRET de .dev.vars.example, body)>`.
  El `body` debe ser una cadena JSON (batch la manda tal cual, así que se firman esos bytes) y no
  puede llevar `{{var}}`. La app no tiene atajo de pruebas. `.dev.vars` debe tener el mismo
  `WHATSAPP_APP_SECRET` que `.dev.vars.example`.

## Presupuesto del límite por IP

`RL_IP` permite 100 peticiones por minuto e IP, y el contador persiste entre archivos. En local,
`hono batch` (runtime de Vite) pasa el header `cf-connecting-ip` tal cual a la app; sin él, la app
ve `127.0.0.1`. Por eso cada archivo manda en **todos** sus pasos su propia IP del rango de
documentación (RFC 5737), y su presupuesto es independiente del resto:

| Archivo | `cf-connecting-ip` | Peticiones limitadas por IP |
| --- | --- | --- |
| `admin.jsonl` | `203.0.113.10` | 22 |
| `auth.jsonl` | `203.0.113.1` | 23 |
| `beneficiarios.jsonl` | `203.0.113.2` | 14 |
| `datos.jsonl` | `203.0.113.3` | 28 |
| `health.jsonl` | `203.0.113.4` | 0 (`/health` y el 404 no pasan por `RL_IP`) |
| `import.jsonl` | `203.0.113.5` | 13 |
| `registro.jsonl` | `203.0.113.6` | 7 (y 5 de `RL_REGISTRO`, que también va por IP) |
| `rate-limit.jsonl` | sin header (`127.0.0.1`) | 10 |
| `evaluar-alertas.jsonl` | `203.0.113.7` | 8 |
| `reportes.jsonl` | `203.0.113.8` | 10 |
| `whatsapp.jsonl` | `203.0.113.9` | 23 |

`rate-limit.jsonl` no cambia: no lleva `cf-connecting-ip` y usa la IP local por defecto.
`scripts/test-http.ts` falla si un archivo nuevo tiene un paso sin `cf-connecting-ip`, mezcla IPs
o repite la IP de otro archivo. Un archivo nuevo toma la siguiente (`203.0.113.10`, …) y debe
quedarse por debajo de 100 peticiones por sí solo.

`transparencia.jsonl` (IP 203.0.113.14, 23 peticiones) prueba el observatorio de la parte 2 (`/public/transparencia/*`).
El seed agrega el seguimiento de `prog_cali` (en Cali, con `CO1.PCCNTR.9000001` que lo ejecuta y su alcance) y dos medidas
(M1 del contrato 1, M8 del contrato 2). Comprueba el resumen (2 documentos de ejecución, 2 contratos, MISS y luego HIT de la
caché), el filtro `ciudad=cali` (sin distinguir mayúsculas), la lista de programas y la ficha de `prog_cali` (el contratista
sale `null` porque el seed no trae su NIT; nunca `documento_contratista`), subsidios frente a contratación con y sin `demo`,
territorio y beneficiarios (sin PII), contratos, la ruta del dinero (del territorio y del programa, 404 si no existe), las 18
medidas de control y las fuentes, con sus 400 por parámetro no admitido o mal formado. Corre después de `portal.jsonl` y
`beneficiarios.jsonl`, que agregan ayudas: no compara conteos de personas.

`portal.jsonl` (IP 203.0.113.12) prueba las rutas del portal (Diseño parte 1): `/public/panorama`, el panel de una
ciudad (Cali visible; Yumbo, con 1 persona, llega `suprimido: true` y sin cifras), `/public/territorio`, `/public/impacto`
(con `demo=1` el seed no tiene sintéticos: suprimido), los catálogos y `/public/consulta`, con sus 400 por formato o por
parámetro no admitido. Con un token `interno` registra un negocio, elegibilidad (201 y luego 200 al actualizar), una
verificación (que devuelve los otros programas del beneficiario), una auditoría y un consentimiento; con uno `publico`, 403.
Publica la alerta 2 (de una ayuda) con `PATCH /alertas/2`: sale por `/public/alertas/buscar?referencia=REC-0002` sin su
detalle interno ni la ayuda, y su recorrido por `/public/alertas/REC-0002` después de agregar un evento y marcar
`detalle_disponible`. Corre después de `import.jsonl` y `beneficiarios.jsonl`, así que no compara conteos exactos.

`twilio.jsonl` (IP 203.0.113.13) prueba WhatsApp por Twilio con los envíos simulados (sin `TWILIO_API_KEY_SID`):
registra un beneficiario con teléfono y una entrega (su seguimiento queda `pendiente`), el webhook con clave errada o
sin Basic (401, y sin Basic con `WWW-Authenticate`: Twilio sólo manda la clave tras ese desafío), la consulta de ayudas desde el teléfono registrado y desde otro (no ve nada), la confirmación con el
botón `respuesta_todo` (seguimiento `confirmada`, semáforo `verde`), el mismo `MessageSid` reenviado (no cuenta dos
veces), BAJA de un segundo beneficiario (`revocado`, y el aviso manual queda `omitido`), el webhook de estado y
`GET /public/whatsapp`. Ninguna respuesta trae el teléfono ni el documento. Corre después de `beneficiarios.jsonl`,
que también deja un aviso pendiente, así que no cuenta pendientes.
