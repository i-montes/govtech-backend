# Verídia

Verídia es una API (worker `govtech-backend`) que publica datos abiertos sobre contratación pública y sobre las ayudas entregadas tras una emergencia, y ofrece a funcionarios rutas internas para cargar beneficiarios y entregas, calcular un semáforo por beneficiario y recibir reportes ciudadanos. Las ayudas solo salen agregadas y nunca con datos de personas.

- Guía de uso de la API pública: [`docs/api.md`](docs/api.md)
- Referencia interactiva (OpenAPI + Scalar): `/docs`; documento OpenAPI en `/v1/openapi.json`

## Arquitectura

- **Hono 5** sobre Cloudflare Workers, construido con Vite y el CLI `cf` (no hay `wrangler.*`). Todos los bindings están en `cloudflare.config.ts`.
- **D1 + Drizzle** (`DB`): datos de dominio, consumidores y tokens. Migraciones en `migrations/`.
- **KV** (`CACHE`): caché de tokens verificados, caché de respuestas (solo de `/public`; `/v1` no se cachea en KV) y deduplicación de mensajes de WhatsApp.
- **R2** (`ARCHIVOS`): fuentes crudas importadas y documentos de contratos. Privado.
- **Durable Object `CuotaToken`** (SQLite): cuota diaria por token, reinicio a las 00:00 UTC.
- **Rate limit en 3 capas** (bindings `RL_IP`, `RL_TOKEN`, `RL_REGISTRO`): por IP, por token y por registro, más la cuota diaria. Ver "Protección en el borde".
- **Correo** (`CORREO`, Email Sending): enlaces de verificación del registro.
- Rutas: `/v1/*` (registro, cuenta, datos; requiere token), `/public/*` (indicadores y alertas, sin token), `/docs` y `/v1/openapi.json`, `/admin/*` (alta de tokens, revocación, suspensión y reemisión; `ADMIN_TOKEN`), rutas internas con scope `interno` (`/import`, `/beneficiarios`, `/entregas`, `/semaforo/:id`, `/alertas`, `/reportes`), `/webhook/whatsapp` (Meta) y `/health`.

## Desarrollo local

```sh
bun install
cp .dev.vars.example .dev.vars
bun run typecheck       # cf workers types && tsc; regenera .cloudflare/types (Env)
bun run test            # vitest
bun run test:http       # escenarios test/http/*.jsonl con `hono batch`
```

- `.dev.vars` debe tener **todas** las llaves de `.dev.vars.example`, incluida `WHATSAPP_APP_SECRET`: los escenarios firman el webhook de WhatsApp con el valor del ejemplo y los tokens de prueba usan su `TOKEN_PEPPER`. Si cambias un valor, las pruebas HTTP fallan.
- `bun run test:http` borra `.cloudflare/state`, migra y siembra el D1 local (`db:migrate:local`, `db:seed:local`) y corre los escenarios. **Necesita internet**: valida Turnstile contra Cloudflare con la clave de prueba.
- `db:migrate:local` usa Miniflare (`scripts/db-local.ts`) porque `cf d1 migrations apply --local` exige un ID de base (UUID) y no acepta el nombre del binding.
- **IP de prueba por archivo (R19):** `RL_IP` permite 100 peticiones por minuto e IP y su contador persiste entre archivos. Por eso cada `test/http/*.jsonl` manda en todos sus pasos su propio `cf-connecting-ip` del rango de documentación (`203.0.113.N`), y `scripts/test-http.ts` falla si un archivo mezcla IPs o repite la de otro. Un archivo nuevo toma la siguiente IP libre. Detalle y tokens sintéticos en [`test/http/README.md`](test/http/README.md).
- No levantes `bun run dev` para comprobar rutas; usa `bunx hono batch` o `test:http`.

## Despliegue (pasos manuales, en orden)

Los ejecuta una persona con acceso a la cuenta de Cloudflare. Nada de esto está automatizado ni se hace desde el repositorio. Si dudas de un comando, `npx cf cli search "<tarea>"` y luego `<comando> --help`.

### 1. Crear D1, KV y R2

```sh
npx cf d1 create --name veridia
npx cf kv namespaces create --title veridia-cache
npx cf r2 buckets create --name veridia-archivos
```

Cada comando imprime JSON con el recurso creado: `uuid` de la base D1 e `id` del namespace KV. Ponlos en `cloudflare.config.ts` (opciones según los tipos de `cf/config`):

```ts
DB: bindings.d1({ id: '<DATABASE_ID>' }),            // o { name: 'veridia' }
CACHE: bindings.kv({ id: '<KV_NAMESPACE_ID>' }),
ARCHIVOS: bindings.r2({ name: 'veridia-archivos' }),
```

`bindings.d1()` acepta `id`, `name` y `jurisdiction`; `bindings.kv()` solo `id`; `bindings.r2()` acepta `name` y `jurisdiction`. Sin opciones, `cf deploy --provision` puede aprovisionar los recursos por ti, pero fijar los IDs hace el despliegue reproducible. Después de editar el archivo corre `bun run typecheck`, y vuelve a correr `bun run test:http` para comprobar que el entorno local sigue funcionando (el seed local asume los IDs por defecto `DB-veridia` y `ARCHIVOS-veridia`; este cambio no se ha probado aquí).

### 2. Namespaces de rate limit

`RL_IP` (`1001`), `RL_TOKEN` (`1002`) y `RL_REGISTRO` (`1003`) usan un `namespace` que debe ser **único por cuenta**: si otro worker de la misma cuenta ya usa `1001`, compartirían contador. Cámbialos en `cloudflare.config.ts` si hace falta.

### 3. Migraciones remotas

```sh
DATABASE_ID=<DATABASE_ID> bun run migrate:remote
# equivale a: npx cf d1 migrations apply <DATABASE_ID> --dir migrations
```

El comando acepta solo el ID de la base (no nombre ni binding) y aplica en orden numérico lo que falte. Aplica `0000` (esquema), `0001` (vista de k-anonimato por personas distintas), `0002` (índices) y `0003` (k-anonimato solo por `id_protegido` distinto y `con_alertas` sin alertas de ayudas ni cerradas). **Ojo con la 0002:** crea el índice `UNIQUE ux_dup_par` sobre `posibles_duplicados (id_protegido_a, id_protegido_b)`; si ya hubiera filas repetidas en esa tabla, la migración falla. Revisa antes de aplicarla en una base con datos. Añade `--dry-run` para validar los argumentos sin ejecutar.

### 4. Secretos

Siete secretos: `HMAC_SECRET`, `TOKEN_PEPPER`, `TURNSTILE_SECRET`, `ADMIN_TOKEN`, `WHATSAPP_TOKEN`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET`. Genera valores fuertes:

```sh
openssl rand -base64 48
```

(`TURNSTILE_SECRET` lo entrega Cloudflare al crear el widget; `WHATSAPP_TOKEN` y `WHATSAPP_APP_SECRET` los entrega Meta; `WHATSAPP_VERIFY_TOKEN` lo inventas tú.)

La forma más simple en el primer despliegue es un archivo sin versionar (`.env.production` ya está en `.gitignore`) con una línea `NOMBRE=valor` por secreto, que se sube con el paso 9: `bun run deploy --secrets-file .env.production`. Para cambiar uno después, sin redesplegar código:

```sh
npx cf workers secrets update ADMIN_TOKEN --worker govtech-backend --type secret_text --text '<nuevo valor>'
```

> **`HMAC_SECRET` y `TOKEN_PEPPER` no deben cambiar nunca después de salir a producción.** Todo `id_protegido`, todo hash de teléfono y todo hash de token se derivan de ellos: cambiarlos deja huérfanos a los beneficiarios y invalida todos los tokens emitidos. Guarda ambos en un gestor de secretos con copia de respaldo segura, fuera del repositorio. Borra `.env.production` al terminar.

### 5. Variables de texto

Viven en `cloudflare.config.ts` (`bindings.text(...)`), no se cargan con comandos:

- `BASE_URL`: URL pública **https** del servicio (se usa en los enlaces del correo). Con un valor `localhost`/`127.0.0.1`/`::1`, los correos de verificación **no se envían**: se escriben en el log.
- `CORREO_REMITENTE`: remitente **verificado** en Email Sending (paso 7). Vacío o inválido, no se envía nada. `bun run deploy` no despliega si `BASE_URL` es local o no es https, ni si `CORREO_REMITENTE` está vacío (ver paso 9).
- `WHATSAPP_PHONE_ID`: `phone_number_id` de la Graph API. Vacío, no se envían mensajes de WhatsApp.
- `CUOTA_DIARIA_DEFAULT`: cuota diaria por defecto de un token nuevo (por defecto `10000`).

### 6. Widget de Turnstile

Crea el widget en el panel de Cloudflare (Turnstile) para el dominio del formulario de registro. La **site key** va en el cliente que muestra el formulario de registro; el campo `turnstile` del cuerpo de `POST /v1/registro` lleva el token que genera. La API solo necesita el secreto (`TURNSTILE_SECRET`).

### 7. Email Sending

Habilita Email Sending para el dominio del remitente y verifica `CORREO_REMITENTE` en el panel de Cloudflare (registros DNS incluidos) antes de abrir el registro.

### 8. Webhook de WhatsApp en Meta

En la app de Meta, configura el webhook de WhatsApp con:

- URL de callback: `<BASE_URL>/webhook/whatsapp`
- Token de verificación: el valor de `WHATSAPP_VERIFY_TOKEN`
- El **app secret** de la app es el valor de `WHATSAPP_APP_SECRET` (el worker verifica con él `X-Hub-Signature-256`; sin firma válida responde 401).

### 9. Desplegar

```sh
bun run deploy                       # predeploy (verificar-deploy) y luego cf deploy
# primer despliegue con secretos:
bun run deploy --secrets-file .env.production
```

`bun run deploy` corre antes `predeploy` (`bun scripts/verificar-deploy.ts`), que lee las variables de texto de `cloudflare.config.ts` y **cancela el deploy** con un mensaje en español si `BASE_URL` no es `https:` o apunta a `localhost`/`127.0.0.1`/`::1`, o si `CORREO_REMITENTE` está vacío. El valor por defecto (`http://localhost:5173`) no pasa: cambia `BASE_URL` (paso 5) antes del primer deploy. Llamar `npx cf deploy` directamente se salta este chequeo; puedes correrlo solo con `bun scripts/verificar-deploy.ts`.

Antes puedes validar con `bun run deploy --dry-run` (verifica, construye y revisa sin subir).

`predeploy` también revisa, con la cuenta de Cloudflare, que el worker tenga **cada secreto declarado** como `bindings.secret()` en `cloudflare.config.ts` (un secreto nuevo entra solo al chequeo) y que el D1 de producción no tenga **migraciones pendientes**. Sin acceso a la cuenta: `bun scripts/verificar-deploy.ts --sin-remoto`. Además, fuera de Workers Builds sólo deja desplegar `master` sin cambios sin commit y al día con `origin/master`: desplegar otra rama reemplazaría en producción lo que ya está en `master`. Para una emergencia: `--permitir-otra-rama`.

**Despliegue con bitácora y verificación (`bun run desplegar`).** Hace todo lo anterior y además deja una bitácora en `logs/despliegues/<fecha>.log` (sin valores de secretos):

```sh
bun run desplegar                                # chequeos, typecheck, pruebas, deploy y verificación
bun run desplegar -- --secretos .env.production  # además sube los secretos del archivo, validados antes
bun run desplegar -- --sin-pruebas               # se salta typecheck y vitest
```

1. Configuración (`BASE_URL`, `CORREO_REMITENTE`), secretos declarados frente a los del worker y migraciones de producción.
2. Con `--secretos`: cada secreto del archivo tiene que estar declarado y no vacío; los que tienen validador se prueban contra su servicio antes de subirlos (`TYPESAFE_API_KEY` le hace una pregunta real a Jev). Para validar uno nuevo, agrégalo a `VALIDADORES` en `scripts/desplegar.ts`. `HMAC_SECRET` y `TOKEN_PEPPER` no se reemplazan si el worker ya los tiene (cambiarlos invalida todos los `id_protegido` y tokens), salvo con `--forzar-secretos-fijos`.
3. `typecheck` y pruebas; luego `cf deploy` (con `--secrets-file` si hay archivo).
4. Después del deploy: la versión desplegada tiene todos los secretos declarados, responden `/health`, `/public/indicadores` y `/v1/openapi.json`, y las rutas internas piden token. Si algo falla aquí, la versión **ya quedó desplegada**: la bitácora dice qué revisar.

### 10. Primer token interno

`POST /admin/tokens` crea un consumidor activo y emite un token (se muestra una sola vez). Scopes válidos: `publico`, `interno`, `admin`. El scope `admin` está reservado: se acepta, pero hoy ninguna ruta lo exige (la administración usa `ADMIN_TOKEN`).

```sh
curl -X POST <BASE_URL>/admin/tokens \
  -H "Authorization: Bearer <ADMIN_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"nombre":"Equipo de datos","correo":"datos@ejemplo.gov.co","organizacion":"Entidad","scopes":["interno"]}'
```

### 11. Revocación y recuperación de cuentas

Todas con `Authorization: Bearer <ADMIN_TOKEN>` (detalle en [`docs/api.md`](docs/api.md#administración)):

- `GET /admin/consumidores?correo=<correo>`: id, estado y tokens del consumidor (sin hashes).
- `POST /admin/tokens/<token_id>/revocar`: revoca un token filtrado.
- `POST /admin/consumidores/<id>/suspender`: suspende la cuenta y revoca todos sus tokens.
- `POST /admin/consumidores/<id>/reactivar`: la vuelve a `activo` (sin tokens; usa `reemitir`).
- `POST /admin/consumidores/<id>/reemitir`: revoca sus tokens y emite uno nuevo con los mismos scopes. Es la recuperación para quien perdió su token o activó la cuenta sin recibirlo.

```sh
curl -X POST <BASE_URL>/admin/consumidores/<id>/reemitir -H "Authorization: Bearer <ADMIN_TOKEN>"
```

## Operador y panel: sesión y datos de ejemplo

El inicio de sesión de la app del operador (`/operador`) y el del panel (`/panel`, ver [`docs/api.md`](docs/api.md)) corren sobre tablas propias y se prueban con datos de ejemplo. Todas sus filas tienen id `demo_…`. La tabla de "Cómo autenticarse y usuarios de prueba" está al inicio de `docs/api.md` y en `/docs`.

| | Operador A | Operador B |
| --- | --- | --- |
| Id | `demo_op_a` | `demo_op_b` |
| Documento | CC `1000000001` | CC `1000000002` |
| Fecha de expedición | `2010-05-14` | `2012-08-20` |
| Celular | `***4521` | `***4521` |
| Dispositivo | `demo-dispositivo-00000000000001` (aprobado) | ninguno: sirve para probar la aprobación |

- El código de acceso de los operadores de ejemplo es siempre **`1234`** y no se envía nada por WhatsApp.
- Organización de ambos: la "Alcaldía de Cali" (NIT 890399011-3), porque el operador es del equipo del funcionario. Punto "Punto Centro", de la misma Alcaldía; "Gobierno nacional" aparece en el historial.
- Cuentas demo del panel (código **`123456`**, no se envía nada): `admin.demo@cali.gov.co` (funcionario, Alcaldía de Cali, celular `***9001`) y `veeduria.demo@veridia.example` (veeduría, sin entidad, celular `***9002`). `asegurarDemo` las crea y, cada día, las deja activas y sin bloqueo. Nunca se bloquean.
- Bitácora del panel: el `ingreso` y el `cierre` de los operadores quedan en la bitácora de accesos; el funcionario ve los de su entidad (los operadores demo son de la Alcaldía de Cali) y la veeduría ve todos.
- Cuentas reales del panel, de forma provisional: `POST /admin/panel/cuentas` (con `ADMIN_TOKEN`) crea un `funcionario` (con `entidad_id`) o una `veeduria` con `es_demo = 0`. Esas cuentas reciben el código por correo y WhatsApp, y se bloquean 15 minutos tras agotar los 3 intentos de una solicitud.
  - **Aviso:** en producción, una cuenta real creada con `/admin/panel/cuentas` todavía no recibe su código: el remitente de correo es un marcador de posición y WhatsApp necesita una plantilla aprobada por Meta. Las cuentas demo usan `123456`.
- La jornada de ejemplo (`demo_jor_AAAAMMDD`) reparte Mercado, 1 por persona, cupo 200 y tope de 3 amarillos, de 00:00 a 23:59 de hoy en hora de Colombia, para que funcione a cualquier hora.
- Flujo de aprobación: B verifica con un dispositivo nuevo y queda `pendiente`; el equipo lo ve con `GET /admin/dispositivos?estado=pendiente` y lo aprueba con `POST /admin/dispositivos/:id/aprobar`. Para dar de baja a un operador: `POST /admin/usuarios/:id/desactivar` (sus sesiones dejan de valer de inmediato).

**Puesta en producción, en este orden:**

1. Aplicar la migración 0009 (`0009_panel.sql`) en producción **antes** de hacer merge o desplegar. Solo agrega columnas, tablas e índices (no cambia ni borra nada), así que el código que ya está desplegado sigue funcionando igual sobre ella:

   ```sh
   DATABASE_ID=4d7624ce-b41c-4266-b70a-675b660af9c2 bun run migrate:remote
   ```

2. Hacer merge y desplegar (`bun run deploy`).
3. Sembrar la demo una vez (idempotente; se puede repetir). Esto pasa los operadores demo a la Alcaldía de Cali y crea las cuentas demo del panel:

   ```sh
   curl -X POST "$BASE_URL/admin/demo/sembrar" -H "Authorization: Bearer $ADMIN_TOKEN"
   ```

Después, un Cron Trigger diario (`5 5 * * *` UTC, las **00:05 hora de Colombia**) crea la jornada del día y borra los contadores de solicitud vencidos. Está declarado en `cloudflare.config.ts`.

**Qué toca la demo**

- **El login de la demo es público a propósito.** Cualquiera con los documentos y fechas de esta tabla entra y ve solo datos sintéticos. Para que una acción de admin no la deje rota, la siembra (el cron diario y cada `POST /admin/demo/sembrar`) restaura `demo_op_a` y `demo_op_b` (y las cuentas `demo_panel_*`) a `activo` y sin bloqueo, la entidad de los operadores a la Alcaldía y el dispositivo demo de A a `aprobado`. Solo toca esas filas `demo_…`; desactivar un operador de ejemplo dura, como mucho, hasta la siguiente siembra.
- **10 filas sintéticas en `beneficiarios`.** La lista de la jornada (`lista_jornada`) tiene una llave foránea a `beneficiarios`, así que la demo siembra ahí las 10 personas de ejemplo (documentos CC `2000000001` a `2000000010`). No aparecen en `/public`, que sale de `ayudas`, pero sí suman en cualquier conteo interno de `beneficiarios`.

**Advertencias**

- **WhatsApp.** Para operadores reales el código sale por WhatsApp, que no deja enviar texto libre a quien no escribió en las últimas 24 horas. Producción necesita una plantilla de tipo "authentication" aprobada por Meta antes de que los operadores reales reciban códigos; esa plantilla no está hecha todavía.
- **`es_demo`.** Esa marca es la que fija el código `1234` y evita el envío: cualquiera que conozca el documento y la fecha de un operador de ejemplo puede entrar. **Nunca** se debe poner `es_demo = 1` a un operador real.

## Protección en el borde (panel de Cloudflare, manual)

El worker limita por su cuenta, pero conviene una capa externa que pare el abuso antes de llegar al worker. Se configura en el panel, sobre la zona que sirve el dominio:

- **Reglas WAF personalizadas y rate limiting por zona** como capa exterior: más estricto que el del worker en rutas sensibles (`/v1/registro`, `/admin`, `/webhook/whatsapp`).
- **Managed challenge en `/v1/registro`** (y por tanto un cliente de registro que pueda resolverlo; Turnstile sigue siendo obligatorio en el cuerpo).
- **Bloqueo de ASN abusivos** (hosting o proxies de los que llegue tráfico automatizado).
- **Bot Fight Mode:** puede desafiar o bloquear clientes legítimos de la API (scripts, integraciones con `curl`) y no se puede excluir por ruta en todos los planes. Actívalo solo si pruebas que no rompe a los consumidores; prefiere reglas WAF por ruta.
- **`cf-connecting-ip` solo es confiable detrás de Cloudflare.** El limitador por IP usa únicamente ese header e ignora `X-Forwarded-For`. Si el worker se expone por otra vía que no pase por Cloudflare, el cliente podría falsearlo.

Límites dentro del worker:

| Capa | Límite |
| --- | --- |
| Por IP (`RL_IP`) | 100 por minuto; las IPv6 cuentan por su prefijo /64 |
| Por token (`RL_TOKEN`) | 300 por minuto |
| Registro (`RL_REGISTRO`) | 5 por minuto e IP en `POST /v1/registro` |
| Cuota diaria (`CuotaToken`) | `CUOTA_DIARIA_DEFAULT` por token; se reinicia a las 00:00 UTC |

El webhook de WhatsApp **comparte el límite por IP**; Meta reintenta cuando recibe 429, así que una regla de borde demasiado dura sobre `/webhook/whatsapp` provoca reintentos y pérdida de mensajes.

## Seguimiento de apoyos: pipeline histórico y workers diarios

Guía para quien pinta el dashboard (diagramas, endpoints y cómo leer cada campo):
[`docs/seguimiento-para-el-front.md`](docs/seguimiento-para-el-front.md).

- **Histórico (local, Python):** `pipeline/` es el pipeline del piloto de Cali (SECOP II y I, tablero de la Alcaldía,
  Hacienda, DNP, Jev). Corre todo lo acumulado desde el sismo y deja `pipeline/datos/piloto.db` (no se versiona).
  Documentación de fuentes, cruces y medidas: [`pipeline/DATOS.md`](pipeline/DATOS.md).
  ```sh
  python pipeline/pipeline.py --desde-cero      # ~20 min; necesita TYPESAFE_API_KEY en ../.env o en el entorno
  python pipeline/exportar_d1.py                # → datos/d1/reales/*.sql.gz y datos/d1/sinteticos/*.sql.gz
  ```
  `datos/d1/` sí se versiona (≈8 MB comprimido): contratos, documentos, cumplimiento, programas y su cadena (reales), y la
  demo de personas, negocios y ayudas (sintéticos, marcados `sintetico = 1`). No trae cédulas de personas naturales, ni
  el texto de gestión de los informes, ni rutas locales.
- **Cargar en D1:** `bun run db:migrate:local && bun run db:cargar:local` (sólo reales) o
  `bun run db:cargar:local:sinteticos` (reales + demo). En remoto, después de `migrate:remote`:
  `bun run db:cargar:remoto [--sinteticos] --confirmar` (ver el encabezado de `scripts/cargar-remoto.ts`).
  Los datos del pipeline tienen prioridad (upsert), pero no se borra nada.
- **Workers diarios:** `scheduled` en `src/index.ts`, cron `0 10 * * *` (5:00 a. m. de Colombia) en
  `cloudflare.config.ts`. Código en `src/workers/seguimiento.ts`:
  1. *contratos*: contratos nuevos de SECOP II con los mismos filtros del pipeline; los clasifica con reglas (prestación
     de servicios con persona natural, beneficios a funcionarios), luego por mismo programa (mismo proceso, o mismo
     contratista y entidad → `por_revisar`) y si no con Jev (alcance y programa; «ninguno» abre una línea nueva).
  2. *documentos*: documentos nuevos de cada contrato (dataset de archivos), clasificados por nombre con las reglas de p03.
  3. *facturas*: facturas nuevas de cada contrato.
  Luego recuenta los programas tocados en `programa_seguimiento` y deja la corrida en `sync_bitacora` (sólo conteos).
  Secreto nuevo: `TYPESAFE_API_KEY` (vacío = los contratos nuevos quedan `dudoso` y los clasifica el pipeline).
  Una corrida diaria hace ~100 subpeticiones (SECOP + Jev): requiere el plan Workers Paid (el gratuito permite 50).
  A mano: `POST /seguimiento/sincronizar?tarea=todo` y `GET /seguimiento/estado` (scope `interno`); en local,
  `bun run seguimiento:local [contratos|documentos|facturas|todo] [limite]`.
- **API:** `/v1/seguimiento/programas`, `/v1/seguimiento/programas/{id}`, `/v1/seguimiento/programas/pares`,
  `/v1/seguimiento/contratos/{id}/cumplimiento`, `/v1/seguimiento/beneficiarios-por-programa`.
- **Privacidad:** las vistas públicas (`v_publico_*`) excluyen lo sintético; la demo sale en `v_demo_*` y en
  `beneficiarios-por-programa?incluir_sinteticos=1`, siempre agregada con k ≥ 5.

## Privacidad y datos

- **k ≥ 5:** ninguna celda de ayudas se publica con menos de 5 **personas distintas** (la vista vigente, de la migración 0003, cuenta las ayudas individuales solo por `id_protegido` distinto y las agregadas por su `n_beneficiarios`).
- Ninguna PII de beneficiarios sale por `/v1` ni por `/public`: `nombre_normalizado`, `telefono_hash`, `documento` e `id_protegido` quedan internos.
- `/import` rechaza columnas con PII (p. ej. `documento`) y rechaza el archivo entero.
- `/import` de ayudas exige `id_protegido` en las individuales (`es_agregada=0`) y `n_beneficiarios ≥ 1` sin `id_protegido` en las agregadas; al actualizar nunca cambia `estado`, `id_protegido`, `es_agregada` ni `n_beneficiarios`.
- Los logs nunca contienen datos de filas importadas ni de beneficiarios.
- Los archivos crudos en R2 son privados: no hay dominio público ni URL firmada; los documentos salen solo por la API.
- Rotar `ADMIN_TOKEN` es seguro (solo afecta a `/admin`). Rotar `HMAC_SECRET` o `TOKEN_PEPPER` **no** lo es (ver paso 4).

## Pendientes conocidos

- El reintento de la alerta de WhatsApp no ocurre si falla después de guardar la confirmación.
- Los mensajes de WhatsApp no tienen chequeo de frescura del timestamp (un replay pasada la ventana de deduplicación de 7 días se aceptaría).
- Las alertas `confirmacion_nada` no se cierran solas cuando llega un "todo" posterior.
- Los nombres de municipio no se normalizan (`Cali` y `CALI` cuentan como celdas distintas).
- Los hashes de teléfono guardados antes de R16 (10 dígitos que empiezan en 3, ahora con prefijo 57) no coinciden con los nuevos.
- `/admin` no tiene throttle propio; conviene una regla de borde.
- La decisión de alcance de datos (Task 13) sigue pendiente.
