# Inicio de sesión del operador y preparación de la jornada — diseño

Fecha: 2026-12-12. Proyecto: worker `govtech-backend` (API Verídia).

## Intención

El operador es la persona que entrega las ayudas en un punto. En el artefacto "Recibí · Semáforo v2" (pestaña 1, figura 1) se le llama "funcionario", pero en este backend **operador** es un rol distinto de **funcionario** (admin de la entidad) y de **veeduría**. Esta API es la que consume la app del operador en las cinco pantallas que la usuaria compartió:

1. **Inicia tu jornada:** tipo de documento (Cédula, PPT, Pasaporte), número y fecha de expedición → "Enviar código". Sin contraseña.
2. **Ingresa el código:** "Lo enviamos al celular ***4521, por WhatsApp o SMS", cuatro casillas, "El código vence en 04:59", "Intento 1 de 3".
3. **Crea tu PIN:** PIN de 4 dígitos para abrir la app sin señal. "La sesión dura solo tu jornada."
4. **Preparando tu jornada:** lista del punto descargada y cifrada, tabla de compatibilidad (versión 3), punto y apoyo asignados por el admin ("Punto Centro · Alcaldía de Cali · Hoy entregas: Mercado · 1 por persona").
5. **Inicio:** "Hoy entregas: Mercado", "+ Nueva entrega", "Entregas hoy", "Por enviar", "Tope de amarillos: 3 al día · Usados 1 de 3", "Bloquear app", "Terminar jornada".

El **inicio de sesión es real**: códigos, intentos, bloqueo, celular registrado y sesión que vence con la jornada. Los **datos son de ejemplo**: operadores, puntos, jornadas, apoyos, tabla de compatibilidad y lista del punto se siembran con datos sintéticos, pero sobre **tablas reales** que después llenará el admin.

## Objetivos

- Que la app del operador pueda recorrer las pantallas 1 a 5 contra la API desplegada.
- Que un tercero con el documento y la fecha de expedición de un operador no pueda entrar sin el código que llega al celular registrado.
- Que la sesión quede atada al dispositivo, venza al final de la jornada y se pueda revocar con efecto inmediato.
- Que el esquema sirva después, sin rehacerse, para el inicio de sesión del funcionario (admin) y de la veeduría.

## No objetivos (fases siguientes)

- La pantalla de búsqueda y el cálculo del semáforo de entrega (verde, amarillo, rojo, sin historial) y el registro de entregas: figuras 1 (parte baja) y 2 del artefacto.
- El inicio de sesión y las pantallas del funcionario (admin) y de la veeduría. Mientras no existan, la aprobación de un dispositivo nuevo se hace con `ADMIN_TOKEN` (ver abajo).
- Envío por SMS: el worker no tiene proveedor de SMS. El código sale por WhatsApp.
- El PIN: vive solo en el celular (desbloquea la app y cifra la lista en reposo). El backend nunca lo recibe.
- "Por enviar" y "Bloquear app": son estado local de la app.

## Anti-objetivos

- Revelar si un documento pertenece a un operador (respuesta distinta, tiempo distinto o un celular enmascarado que solo existe para documentos reales).
- Decir cuál dato falló (documento, fecha o código).
- Guardar en claro el documento o la fecha de expedición, o escribir datos personales en los logs.
- Que el operador escriba o vea completo el celular al que llega el código.

## Enfoques considerados

1. **Token de sesión opaco, guardado como hash en D1 con caché en KV** (elegido). Mismo patrón que los tokens `vrd_…` que ya existen: HMAC con `TOKEN_PEPPER`, marca de revocación en KV y caché corta. Permite desactivar un operador o un dispositivo con efecto inmediato.
2. **Token firmado (tipo JWT) que vence con la jornada.** No consulta la base en cada petición, pero no se puede revocar de inmediato sin una lista negra, y el artefacto exige "desactiva con efecto inmediato".
3. **Cookie de sesión.** No encaja con una app móvil que trabaja sin señal y sincroniza después.

Decisión de Claude, anunciada a la usuaria: el enfoque 1.

## Modelo de datos (migración 0004)

Todas las tablas son nuevas, salvo que se indique otra cosa. Los nombres siguen el estilo del esquema actual (español, snake_case).

**`usuarios`**: personas que entran a la app o al panel. Un documento o un celular solo pueden tener un rol.
- `id` texto PK; `rol` en (`operador`, `funcionario`, `veeduria`), y en esta fase solo se usa `operador`; `nombre`.
- `entidad_id` → `entidades`: la organización con la que trabaja la persona. Para un operador es su empresa (nombre y NIT viven en `entidades`), no la entidad pública de la jornada, que sale de `puntos.entidad_id`. *(Pedido de la usuaria: no se agregan columnas de organización a `usuarios`.)*
- `documento_hash` = el mismo `idProtegido(tipo, número)` que usan los beneficiarios (HMAC con `HMAC_SECRET` sobre `"TIPO:número"`), UNIQUE.
- `tipo_documento` en (`CC`, `PPT`, `PA`). La pantalla dice Cédula, PPT y Pasaporte.
- `fecha_expedicion_hash` = HMAC(`HMAC_SECRET`, `"fexp:" + documento_hash + ":" + AAAA-MM-DD`).
- `telefono` en formato E.164 (+57…), UNIQUE. Se guarda en claro porque hay que enviarle el código. Es el celular de un servidor o contratista, no de un beneficiario.
- `estado` en (`activo`, `desactivado`); `bloqueado_hasta` (texto ISO, nulo); `es_demo` (0/1, ver "Datos de ejemplo"); `creado_en`.

**`dispositivos`**: instalaciones de la app atadas a un usuario.
- `id` PK; `usuario_id` → `usuarios`; `huella_hash`, que es el SHA-256 de un identificador aleatorio que la app genera al instalarse y guarda.
- `estado` en (`pendiente`, `aprobado`, `rechazado`, `desactivado`); `creado_en`; `aprobado_en`.
- UNIQUE (`usuario_id`, `huella_hash`). Al aprobar uno nuevo, los demás aprobados de ese usuario pasan a `desactivado`, porque el artefacto dice "el celular anterior queda desactivado".

**`codigos_acceso`**: códigos de un solo uso.
- `id` PK; `usuario_id`; `codigo_hash` = HMAC(`TOKEN_PEPPER`, `id + ":" + código`); `expira_en` (5 minutos); `intentos` (0 a 3); `usado_en`; `creado_en`.
- Pedir un código nuevo invalida los anteriores del mismo usuario.

**`contadores_solicitud`**: intentos de una solicitud sin fila vigente en `codigos_acceso` (falsa, pasada del límite, desconocida o real de 24 h o más). Ver `POST /operador/sesion/verificar`.
- `id` (el de la solicitud) PK; `intentos` (0 a 3, CHECK); `expira_en` (emisión + 24 h). Una fila vencida se reinicia en la siguiente falla; el cron diario borra las vencidas.

**`sesiones`**: sesiones de la app.
- `id` (16 caracteres [a-z0-9]) PK; `usuario_id`; `dispositivo_id`; `jornada_id` → `jornadas` (nulo si no hay jornada hoy); `hash`; `expira_en`; `revocada_en`; `creado_en`.
- El token tiene la forma `vso_<id>_<43 base64url>`, distinta de `vrd_…`, para que un token de sesión nunca sirva en `/v1` y viceversa.

**`puntos`**: `id`, `entidad_id`, `nombre` ("Punto Centro"), `municipio`, `comuna`.

**`tipos_apoyo`**: `id`, `nombre` ("Mercado", "Kit de reposición", "Transferencia"), `unidad`.

**`compatibilidad_versiones`** (`version` entero PK, `publicada_en`, `huella` SHA-256 del contenido) y **`compatibilidad_reglas`** (`version`, `ya_recibio` → `tipos_apoyo`, `va_a_recibir` → `tipos_apoyo`, `resultado` en (`compatible`, `incompatible`), PK de las tres primeras).
- Un par sin regla significa "amarillo, falta la regla".
- Las versiones no se editan: un cambio es una versión nueva.

**`jornadas`**: `id`, `punto_id`, `tipo_apoyo_id`, `fecha` (AAAA-MM-DD, hora de Colombia), `hora_inicio`, `hora_fin` (HH:MM, hora de Colombia), `cantidad_por_persona`, `cupo`, `tope_amarillos` (3 por defecto), `compatibilidad_version`, `clave_lista` (32 bytes aleatorios en base64url; ver "Lista del punto"), `estado` en (`programada`, `abierta`, `cerrada`).
- **`jornada_operadores`** (`jornada_id`, `usuario_id`, PK de las dos).

**`lista_jornada`**: lista del punto para búsqueda sin señal.
- `jornada_id`; `clave` = HMAC(`clave_lista` de la jornada, `"TIPO:número"`); `id_protegido` → `beneficiarios`; `nombre_enmascarado` ("Mar** L***"); `documento_enmascarado` ("****4521"); `historial` (JSON con tipo de apoyo, entidad y fecha; sin montos).
- PK (`jornada_id`, `clave`).

**`entregas_jornada`**: mínima, solo para los contadores del inicio en esta fase. La llenará la fase de entregas.
- `id`, `jornada_id`, `usuario_id`, `id_protegido`, `color` en (`verde`, `amarillo`), `creado_en`.

## Lista del punto: cómo funciona la búsqueda sin señal

La app tiene que encontrar a una persona por su documento sin conexión. El backend solo guarda `id_protegido`, que depende de `HMAC_SECRET`, y ese secreto nunca puede salir del servidor. Por eso cada jornada tiene su propia `clave_lista`:

- Al armar la lista (el admin la sube con documentos en claro, figura 7; en esta fase lo hace la semilla), se calcula `clave = HMAC(clave_lista, "TIPO:número")` por persona.
- La app recibe la lista y la `clave_lista` de su jornada. Busca calculando el mismo HMAC sobre lo que digita.
- La app cifra la lista en reposo con una llave derivada del PIN.

**Riesgo aceptado (decisión de Claude, a confirmar con la usuaria):** quien tenga el celular desbloqueado y la `clave_lista` puede probar documentos contra la lista de ese punto. Ese riesgo es inherente a cualquier búsqueda sin señal. Se limita así:
- la clave es distinta por jornada y vence con ella;
- la lista solo trae lo que la pantalla muestra (nombre y documento enmascarados, historial sin montos);
- el admin desactiva el dispositivo.

**Riesgo conocido (pendiente antes de cargar listas reales):** con la `clave_lista` y los últimos 4 dígitos que trae `documento_enmascarado`, quien tenga una sesión puede averiguar fuera de línea el número completo de cada persona de la lista: solo le faltan los demás dígitos, unos 10^6 intentos de HMAC por entrada, que se calculan en segundos. Con datos sintéticos no importa, pero hay que resolverlo antes de cargar listas reales, por ejemplo no enviando los últimos 4 dígitos en la lista o derivando la `clave` con una función lenta (KDF) que haga caro cada intento.

## API

Rutas bajo `/operador`. Todas pasan por `rateLimitIp`. Errores en el formato actual `{ error: { codigo, mensaje } }`.

### `POST /operador/sesion/codigo`
Cuerpo: `{ tipo_documento: "CC"|"PPT"|"PA", numero: string (solo dígitos para CC; alfanumérico 3-20 para PPT y PA), fecha_expedicion: "AAAA-MM-DD" }`.

Responde siempre **202** `{ solicitud: "<id opaco>", celular: "***4521", canal: "whatsapp", expira_en: "<ISO>", intentos_max: 3 }`, existan o no los datos:
- **Usuario `operador` activo, no bloqueado y con fecha correcta:** crea el código, invalida los anteriores y lo envía. `solicitud` es el id del código.
- **Cualquier otro caso:** no envía nada. Devuelve un `solicitud` aleatorio y un `celular` falso pero estable, con los últimos 4 dígitos derivados de HMAC(`HMAC_SECRET`, `"mask:" + documento`). Así, pedir dos veces el mismo documento inexistente muestra lo mismo.

Para que el tiempo de respuesta no delate el caso, ambos caminos hacen el mismo trabajo antes de responder:
- generan el id de `solicitud` por adelantado;
- calculan los mismos HMAC;
- hacen una sola lectura de `usuarios`.

Todo lo demás corre en `waitUntil` después de responder: invalidar códigos anteriores, insertar el código, contar el límite y enviar por WhatsApp. *(Decisión de Claude.)*

Límites *(decisión de Claude)*:
- `RL_REGISTRO` (5 por 60 s) por IP.
- Máximo 5 códigos por hora por usuario desde una misma IP, y 15 por hora por usuario en total. Pasado el límite, responde lo mismo y no envía. Así, un tercero que conoce el documento y la fecha no deja al operador sin códigos desde una sola conexión.

### `POST /operador/sesion/verificar`
Cuerpo: `{ solicitud, codigo: "4 dígitos", dispositivo: "<id de instalación, 22-64 caracteres base64url>" }`.

**Si falla:** responde 401 `{ error: { codigo: "codigo_invalido", mensaje: "Datos o código incorrectos." }, intentos_restantes }`, siempre igual, sin importar si falló el documento, la fecha, el código, el vencimiento o el uso previo. *(Decisiones de Claude.)*
- Cada `solicitud`, real o falsa, empieza con 3 intentos y cada fallo resta uno.
  - En una real, el contador vive en `codigos_acceso.intentos`.
  - En una falsa, pasada del límite, desconocida o real de 24 h o más, vive en D1, en `contadores_solicitud` (R7', R10): se ancla al emitirse y vence a las 24 h de la emisión. Cada falla es un solo upsert atómico (`INSERT … ON CONFLICT DO UPDATE … RETURNING`), así que una ráfaga simultánea da 2, 1, 0 igual que una real; un contador en KV (leer y luego escribir) daba 2, 2, 2 y delataba que la solicitud era falsa.
- Con 0 restantes, ese código muere. La app vuelve a la pantalla 1 ("Pedir otro código").
- No hay bloqueo por usuario: el "bloqueo temporal" del artefacto lo cumplen el código muerto más los límites de códigos por hora. Un bloqueo por usuario dejaría que cualquiera con el documento y la fecha de un operador le impida trabajar. La columna `usuarios.bloqueado_hasta` queda para que el admin bloquee a mano; mientras esté vigente, el usuario se trata como inexistente.

**Si acierta:** el código se marca usado de forma atómica (UPDATE … WHERE usado_en IS NULL … RETURNING) y luego:
- **Dispositivo aprobado:** crea la sesión y responde **200** `{ token: "vso_…", expira_en, usuario: { nombre, entidad }, jornada: { id } | null }`.
- **Dispositivo nuevo o pendiente:** lo registra como `pendiente` y responde **202** `{ estado: "pendiente_aprobacion" }`. Si ya estaba pendiente, reutiliza la misma fila. No se crea sesión. La app muestra "Espera aprobación del admin" y el operador vuelve a pedir código cuando lo aprueben. Cada reintento gasta un código del límite por hora.
- **Dispositivo rechazado o desactivado:** responde lo mismo que un código incorrecto.

**Jornada de la sesión y vencimiento** *(decisiones de Claude)*:
- Entre las jornadas del operador con fecha de hoy (hora de Colombia) y estado distinto de `cerrada`, se elige la que está en curso. Si no hay ninguna en curso, la próxima de hoy; si hay varias, la de `hora_inicio` más temprana.
- La sesión vence en la `hora_fin` de esa jornada.
- Si no hay ninguna (no tiene jornada hoy, o ya pasó la `hora_fin` de todas), la sesión se crea sin jornada y vence a las 23:59 de hoy, hora de Colombia. `/operador/jornada` responde `sin_jornada`.

### `GET /operador/sesion` (con `Authorization: Bearer vso_…`)
200 `{ usuario: { nombre, entidad }, expira_en, jornada_id }`. Sirve para que la app compruebe la sesión al volver la señal. Una sesión vencida, revocada o de un dispositivo desactivado responde 401 `sesion_invalida`.

### `GET /operador/jornada` (con sesión)
Datos de las pantallas 4 y 5. Responde 200:

```
{ jornada: { id, fecha, hora_inicio, hora_fin, estado },
  punto: { nombre, entidad, municipio },
  apoyo: { nombre, cantidad_por_persona, unidad },
  tope_amarillos, amarillos_usados, entregas_hoy,
  compatibilidad_version }
```

`amarillos_usados` y `entregas_hoy` cuentan las `entregas_jornada` de este operador hoy. Si no hay jornada asignada, responde 404 `sin_jornada`.

### `GET /operador/jornada/lista` (con sesión)
200 `{ jornada_id, clave_lista, version_compatibilidad, entradas: [{ clave, nombre_enmascarado, documento_enmascarado, historial }] }`. Con `Cache-Control: no-store`.

### `GET /operador/compatibilidad` (con sesión)
200 `{ version, huella, apoyos: [{ id, nombre }], reglas: [{ ya_recibio, va_a_recibir, resultado }] }` para la versión de la jornada.

### `POST /operador/sesion/cerrar` (con sesión)
"Terminar jornada": revoca la sesión (`revocada_en`, más la marca de revocación en KV) y responde 204.

### Aprobación provisional de dispositivos, bajo `/admin`, con `ADMIN_TOKEN`
- `GET /admin/dispositivos?estado=pendiente` lista id, usuario (nombre, entidad), creado_en.
- `POST /admin/dispositivos/:id/aprobar` desactiva los demás aprobados del usuario y revoca sus sesiones.
- `POST /admin/dispositivos/:id/rechazar`.
- `POST /admin/usuarios/:id/desactivar` revoca todas sus sesiones con efecto inmediato.

Estas rutas las reemplazará el panel del funcionario.

### Límites en las demás rutas *(decisión de Claude)*
- `POST /operador/sesion/verificar` usa `RL_REGISTRO` por IP, igual que pedir código.
- Las rutas con sesión y las de `/admin` usan `rateLimitIp`, como hoy. No hacen falta bindings nuevos.

### Validación de la sesión
- Middleware `requireSesionOperador`. Hace lo mismo que `requireToken`, pero con el prefijo `vso_`.
- Consulta primero la marca de revocación en KV (`rses:<id>`), luego una caché corta en KV (`ses:<id>`, 60 s) y luego D1.
- Exige que la sesión no esté vencida ni revocada, que el usuario esté activo y que el dispositivo esté aprobado.
- Desactivar un usuario o un dispositivo escribe la marca de revocación de todas sus sesiones vivas.

## Envío del código

Mensaje: "Verídia: tu código para iniciar la jornada es 4821. Vence en 5 minutos. No lo compartas con nadie."

Hay tres modos, según el entorno:
- **Local** (`BASE_URL` local, como en `correo.ts`): el código se escribe en el log, solo en local.
- **Operadores de ejemplo** (`es_demo = 1`): el código es siempre `1234` y no se envía nada. Cualquiera que conozca el documento y la fecha de un operador de ejemplo puede entrar. Es aceptable porque solo ve datos sintéticos, pero `es_demo` no se debe poner nunca a un operador real.
- **Real:** `enviarTexto` por WhatsApp. Si falla, se registra con `resumenError` y la respuesta sigue siendo 202.
  - *Advertencia:* WhatsApp no deja enviar texto libre a quien no escribió en las últimas 24 horas. En producción hace falta una plantilla aprobada de tipo "authentication" en Meta, y eso queda fuera de esta fase.

## Datos de ejemplo (semilla)

- Entidades propias de la demo: `demo_ent_cali` "Alcaldía de Cali" (NIT 890399011-3), dueña del punto "Punto Centro"; `demo_ent_operador` "Operador Logístico del Valle S.A.S." (NIT 900123456-7, tipo privado), organización de los operadores; `demo_ent_nacion` "Gobierno nacional", para el historial.
- Tipos de apoyo: Mercado, Kit de reposición y Transferencia.
- Compatibilidad, versión 3, con la tabla del artefacto:
  - Mercado→Mercado incompatible, Mercado→Kit compatible, Mercado→Transferencia compatible.
  - Kit→Mercado compatible, Kit→Kit incompatible, Kit→Transferencia sin regla.
  - Transferencia→Mercado compatible, Transferencia→Kit sin regla, Transferencia→Transferencia incompatible.
- Una jornada de Mercado, 1 por persona, tope de 3 amarillos, de 07:00 a 18:00. La fecha **se calcula al sembrar** (hoy en hora de Colombia), para que la demo funcione cualquier día.
- Dos operadores de ejemplo con `es_demo = 1`, asignados a esa jornada, con celular ***4521. Uno de ellos tiene aprobado el dispositivo de pruebas `demo-dispositivo-00000000000001`: la app de demo envía ese mismo id. El otro no tiene dispositivo, para probar el flujo de aprobación. Sus documentos y fechas sintéticos se documentan en el README.
- Una lista de unas 10 personas sintéticas, con historial que permite probar los cuatro colores cuando llegue el semáforo.
- Una entrega amarilla del operador hoy, para que el inicio muestre "Usados 1 de 3".

**Cómo se mantiene la demo al día** *(decisión de Claude)*:
- Una función `asegurarJornadaDemo(env, fecha)` crea, si faltan, la jornada del día, su lista y su entrega amarilla para los operadores con `es_demo = 1`. Es idempotente y solo toca filas de ejemplo, que tienen ids con prefijo `demo_`.
- En cada corrida también restaura (R11), con UPDATE limitados a esos ids, lo que el login de la demo necesita: `estado = 'activo'` y `bloqueado_hasta = NULL` en `demo_op_a` y `demo_op_b`, y el dispositivo demo de A como `aprobado`. El login de la demo es público a propósito, así que una acción de admin sobre esas filas no puede dejarlo roto para siempre. Esas restauraciones no cuentan en `creadas`.
- Siembra 10 filas sintéticas en `beneficiarios` (las exige la FK de `lista_jornada`) (R9). No salen en `/public`, que se arma desde `ayudas`, pero sí cuentan en los conteos internos de `beneficiarios`.
- La llama un **Cron Trigger** diario a las 00:05 hora de Colombia (05:05 UTC), declarado en `cloudflare.config.ts`.
- La llaman también los dos caminos de semilla:
  - En local, `bun scripts/semilla-operador.ts`, que corre después de `seed/synthetic.sql` dentro de `db:seed:local` y de `test:http`. Usa el mismo enfoque de Miniflare que `scripts/db-local.ts`.
  - En producción, la primera vez, ese mismo script con `--remote` y `--dry-run` primero.
- Las partes estáticas (punto, tipos de apoyo, compatibilidad, operadores y personas sintéticas) van en el script, no en `synthetic.sql`, porque dependen de `HMAC_SECRET`.

## Pruebas

- **Unitarias:** generación y validación del token `vso_`; el celular falso estable; el vencimiento con la jornada en hora de Colombia (incluido el caso sin jornada); la clave de lista; el conteo de intentos y el bloqueo.
- **HTTP** (`test/http/operador.jsonl`):
  1. Pedir código para un documento real y uno inexistente da la misma forma de respuesta.
  2. Fecha incorrecta → 202 y el verificar falla igual que un código malo.
  3. Tres códigos malos → bloqueo, y el código correcto ya no sirve.
  4. Dispositivo nuevo → `pendiente_aprobacion`; aprobarlo con `ADMIN_TOKEN` y volver a entrar → token.
  5. `GET /operador/jornada` devuelve Punto Centro, Mercado y Usados 1 de 3.
  6. `GET /operador/jornada/lista` no trae `id_protegido`, documentos completos ni montos.
  7. `vso_` en `/v1` → 401, y `vrd_` en `/operador` → 401.
  8. Cerrar la sesión → 401. Desactivar al usuario → 401 inmediato.
- Ningún log contiene documento, fecha, código ni teléfono.

## Lo que queda al criterio de quien construye

- Los nombres de funciones y archivos (`src/routes/operador.ts`, `src/services/sesiones.ts`, `src/middleware/sesion.ts`).
- Cómo se reutilizan las piezas de `tokens.ts` sin duplicarlas.
- La documentación de las rutas nuevas en `docs/api.md` y en OpenAPI.
