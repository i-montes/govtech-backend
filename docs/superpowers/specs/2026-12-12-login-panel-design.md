# Login del panel (admin de entidad y veeduría) — diseño

## Intención

Este es el inicio de sesión real del panel web de Verídia, para dos perfiles:

- **admin de entidad**: en el backend, rol `funcionario`. Ejemplo: la Alcaldía de Cali.
- **veeduría**: rol `veeduria`.

La pantalla es "Ingresa a tu panel". Las cuentas las crea el operador de Verídia: no hay registro abierto.

El login funciona en dos pasos:

1. La persona escribe su correo institucional y se le envía un código de 6 dígitos al correo y al celular registrado.
2. Confirma el código y obtiene una sesión.

Tiene 3 intentos y luego un bloqueo temporal. Cada ingreso queda en una bitácora.

Es para la hackatón: el login es real, los datos son de ejemplo. El código de las cuentas de ejemplo es siempre `123456`.

## Objetivos

- `POST /panel/sesion/codigo` y `POST /panel/sesion/verificar` en dos pasos, sin delatar si un correo tiene cuenta.
- Sesión `vsp_…` con revocación inmediata: `GET /panel/sesion` y `POST /panel/sesion/cerrar`.
- Bitácora de accesos, consultable desde el panel: `GET /panel/bitacora`.
- Cuentas de ejemplo sembradas por `asegurarDemo`: una de entidad (Alcaldía de Cali) y una de veeduría.
- Todo documentado en `/docs` (OpenAPI) y en `docs/api.md`.

## No objetivos

- Lo que hace el panel después de entrar: tableros, alertas, gestión de dispositivos. Esa es la fase siguiente; esta solo entrega identidad, rol y entidad.
- Crear cuentas del panel desde el propio panel. Mientras tanto, las crea la semilla, o un endpoint `/admin` provisional con `ADMIN_TOKEN` (ver la API).
- El envío real por correo y SMS en producción. El remitente de producción todavía es de ejemplo. Con el código fijo de la demo no hace falta.
- Un rol "super-admin de Verídia". Decisión mía: "admins" se entiende como admin de entidad (`funcionario`); el operador de Verídia sigue usando `ADMIN_TOKEN`.

## Anti-objetivos

- Que el formulario permita averiguar qué correos tienen cuenta.
- Que un token del panel sirva en `/operador` o en `/v1`, o al revés.
- Que la migración toque datos existentes.

## Enfoques considerados

1. **Reusar `codigos_acceso` y `sesiones` del operador.** Descartado: `sesiones.dispositivo_id` es NOT NULL, el panel no tiene dispositivo y SQLite no permite quitar NOT NULL sin reconstruir una tabla que ya tiene datos en producción.
2. **Tablas propias del panel, con `usuarios` compartida (elegido).** `usuarios` gana una columna `correo`; `codigos_panel`, `sesiones_panel` y `bitacora_accesos` son nuevas. La migración es solo aditiva, y el código reusa los ayudantes del operador (hash con pimienta, caché y lápida en KV, contador atómico).
3. **Una tabla de usuarios del panel aparte.** Descartado: los roles `funcionario` y `veeduria` ya viven en `usuarios`, y la entidad ya se modela con `usuarios.entidad_id`.

## Modelo de datos (migración 0005, solo aditiva)

- **`usuarios`**:
  - `ALTER TABLE ADD COLUMN correo text`, guardado normalizado (sin espacios y en minúsculas), con un índice UNIQUE parcial (`WHERE correo IS NOT NULL`).
  - Las cuentas del panel también llenan `documento_hash`, `tipo_documento`, `fecha_expedicion_hash` y `telefono`, que siguen siendo NOT NULL. El celular es real: el código también va ahí.
- **`codigos_panel`**: `id` (la solicitud), `usuario_id` → `usuarios`, `codigo_hash`, `expira_en` (10 minutos), `intentos` (0..3), `usado_en`, `creado_en`, `origen` (hash de la IP).
- **`sesiones_panel`**: `id`, `usuario_id` → `usuarios`, `hash`, `expira_en` (8 horas), `revocada_en`, `creado_en`.
- **`bitacora_accesos`**: `id`, `usuario_id` (nulo si el correo no tiene cuenta), `evento` (`codigo_solicitado` | `codigo_fallido` | `ingreso` | `bloqueo` | `cierre`), `origen` (hash de la IP), `creado_en`. Nunca guarda el correo en claro ni el código.
- El contador de solicitudes sin fila reusa `contadores_solicitud` de la 0004.

## API

Todas las respuestas de `/panel/*` llevan `Cache-Control: no-store`. Los errores siguen el formato de siempre, y `datos_invalidos` es el código para un cuerpo mal formado.

### `POST /panel/sesion/codigo` — paso 1

Cuerpo: `{ "correo": "nombre@cali.gov.co" }`.

Responde **siempre `202`** con la misma forma:

```json
{ "solicitud", "enviado_a": { "correo": "n*****@cali.gov.co", "celular": "***4521" }, "expira_en", "intentos_max": 3 }
```

- **Cuenta activa** (rol `funcionario` o `veeduria`, no bloqueada): se crea la fila en `codigos_panel` y el código se envía al correo y al celular.
- **Correo sin cuenta, desactivado, bloqueado o de rol `operador`**: no se envía nada. El correo enmascarado sale del correo escrito y el celular es falso pero estable, generado con `celularFalso`. Se ancla un contador en `contadores_solicitud`, igual que en el operador.

Cada solicitud escribe `codigo_solicitado` en la bitácora. Límites: 5 códigos por hora por cuenta y `RL_REGISTRO` por IP.

### `POST /panel/sesion/verificar` — paso 2

Cuerpo: `{ "solicitud", "codigo" }`, con 6 dígitos.

- **200**:

  ```json
  { "token": "vsp_…", "expira_en", "usuario": { "nombre", "rol": "funcionario" | "veeduria", "entidad": { "id", "nombre", "nit" } | null } }
  ```

  Escribe `ingreso` en la bitácora.
- **401 `codigo_invalido`** "Correo o código incorrectos.", con `intentos_restantes`. La respuesta es la misma sea cual sea el motivo, y escribe `codigo_fallido`.
- **Bloqueo**: al agotar los 3 intentos de una solicitud real, `usuarios.bloqueado_hasta` = ahora + 15 minutos, y se escribe `bloqueo`. Mientras dure, `/codigo` se comporta como si la cuenta no existiera. La respuesta de `verificar` no revela el bloqueo.

### `GET /panel/sesion`

Responde `200 { usuario, expira_en }`. Una sesión ausente, vencida o revocada, o de un usuario desactivado, responde `401 sesion_invalida`.

Se valida igual que en el operador:

- primero la lápida `rses:` en KV;
- luego la caché `ses:` (60 s);
- por último D1.

Los ids de sesión del panel llevan un prefijo propio en KV (`rsesp:` / `sesp:`).

### `POST /panel/sesion/cerrar`

Revoca la sesión de inmediato, escribe `cierre` y responde `204`.

### `GET /panel/bitacora?pagina=&por_pagina=`

Requiere sesión del panel. Qué ve cada uno:

- **`funcionario`**: los eventos de las cuentas de su entidad.
- **`veeduria`**: todos los eventos.

Cada evento es `{ evento, usuario: { nombre, rol } | null, creado_en }`, ordenado del más reciente al más antiguo. No muestra el origen.

### Provisional: `POST /admin/panel/cuentas`

Requiere `ADMIN_TOKEN`. Cuerpo: `{ correo, nombre, rol, entidad_id?, telefono, tipo_documento, numero, fecha_expedicion }`.

Crea una cuenta del panel y responde `201 { id }`; si el correo o el teléfono ya existen, `409`. Así "el operador de Verídia crea las cuentas" funciona antes de tener el panel de administración.

## Envío del código y demo

- Las cuentas con `es_demo = 1` usan siempre el código `123456` y no envían nada.
- Las cuentas reales generan un código aleatorio de 6 dígitos:
  - por correo, con `enviarCorreo`;
  - por WhatsApp o SMS, con el mismo servicio del operador.

  En local, el código se escribe en el log.
- **Cuentas de ejemplo**, sembradas por `asegurarDemo` y restauradas cada día igual que los operadores:
  - `demo_panel_cali`: "Admin Demo Cali", `admin.demo@cali.gov.co`, rol `funcionario`, entidad `demo_ent_cali`.
  - `demo_panel_veeduria`: "Veeduría Demo", `veeduria.demo@veridia.example`, rol `veeduria`, sin entidad.

  Los botones "Entrar como entidad" y "Entrar como veeduría" del prototipo usan estos correos con `123456`.

## Pruebas

Unitarias:

- código de 6 dígitos;
- enmascarado de correo;
- respuesta idéntica para un correo con cuenta y uno sin cuenta;
- bloqueo al tercer fallo;
- separación de tokens (`vsp_` no sirve en `/operador` ni `/v1`; `vso_` y `vrd_` no sirven en `/panel`);
- filtro de la bitácora por rol.

Flujo HTTP en `test/http/panel.jsonl`:

1. Entidad y veeduría entran con `123456`.
2. Un correo inexistente da la misma forma.
3. Tres fallos dan bloqueo.
4. Se consulta la bitácora.
5. Se cierra la sesión y la siguiente petición da 401.
6. `/docs` lista las rutas de `/panel`.

## Lo que queda al criterio de quien construye

- Cómo se enmascara el correo, siempre que no revele su largo exacto.
- Si se extrae a un módulo común lo que comparten operador y panel, o se reusa importando.
- Los índices de `bitacora_accesos`.
