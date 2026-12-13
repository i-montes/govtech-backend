# WhatsApp con Twilio: aviso de pagos, confirmación, recordatorios y consulta de ayudas

Fecha: 2026-12-13

## Intención

Cuando una entidad registra un pago a un beneficiario, Verídia le avisa por WhatsApp y le pregunta si lo recibió.
Su respuesta (recibió todo, recibió menos, no recibió) queda guardada como confirmación. Si no responde, se le
recuerda cada 24 horas hasta un tope; al llegar al tope la ayuda queda marcada «sin respuesta». Aparte, cualquier
persona puede consultar sus ayudas por WhatsApp desde el botón «Continuar en WhatsApp» del portal; la consulta y el
mensaje que se le envía también se guardan.

Hoy el backend tiene un webhook de WhatsApp escrito para la Graph API de Meta que sólo recibe mensajes. Este diseño
lo reemplaza por **Twilio**, que ya tiene el número y la cuenta de WhatsApp Business configurados.

## Lo que hay en Twilio (revisado con la API)

| | Estado |
|---|---|
| Credencial | API Key maestra (`SK…`) de una cuenta completa (no de prueba) |
| Remitente WhatsApp | `whatsapp:+18555077533`, **ONLINE**, con cuenta de WhatsApp Business; nombre visible «Aleph co» |
| Límite del remitente | 250 personas distintas por 24 h (nivel inicial de Meta; sube con el uso y la calidad) |
| Webhook del remitente | **ninguno**: hay que configurarlo hacia Verídia |
| Plantillas (Content API) | `veridia_pago_registrado` y `veridia_recordatorio_confirmacion` enviadas a Meta (utility) el 2026-12-13; `veridia_tipo_documento` (lista, sin aprobación) |
| Auth Token | la API Key no lo puede leer, así que la firma `X-Twilio-Signature` no se puede verificar con lo que tenemos |

Dos consecuencias:

1. **Plantillas aprobadas por Meta.** WhatsApp sólo deja que el negocio *inicie* una conversación con una plantilla
   aprobada (categoría *utility*). El aviso de pago y los recordatorios las necesitan; dentro de las 24 h siguientes a
   un mensaje de la persona (la consulta, la respuesta) se puede escribir texto libre. Se crean por la Content API y
   Meta las revisa (de minutos a horas).
2. **Autenticación del webhook.** Sin el Auth Token, el webhook se protege con usuario y clave en la URL que se
   configura en Twilio (`https://twilio:<TWILIO_WEBHOOK_CLAVE>@…/webhook/twilio`), que Twilio envía como HTTP Basic.
   Si después se tiene el Auth Token, se agrega la verificación de `X-Twilio-Signature` sin cambiar nada más.

## Flujos

### A. Aviso de pago

1. Una ayuda individual entra por `POST /entregas` o por `POST /import?tipo=ayudas` (o el pipeline) con `id_protegido`.
2. Si el beneficiario tiene teléfono cifrado y no ha revocado el consentimiento, se encola el aviso
   (`notificaciones`, estado `en_cola`, con la hora permitida de envío) en `waitUntil`, sin demorar la respuesta.
3. El aviso sale **2 horas después** de registrada la entrega (`ESPERA_AVISO_MS`), cuando la persona ya no está
   frente al funcionario, corrido fuera de la franja nocturna. `POST /notificaciones/ayudas/{id}` lo envía ya.
4. Se envía la plantilla `pago_registrado` (v2): programa, monto y fecha, «Verídia nunca te envía enlaces ni te pide
   dinero» y tres botones: **Sí, completo** (`respuesta_si`), **No o incompleto** (`respuesta_no`) y **Me pidieron
   algo** (`respuesta_cobro`). La ayuda queda en `seguimiento_confirmacion` como `pendiente`.
5. Twilio informa el estado del mensaje (`sent`, `delivered`, `read`, `failed`) en el webhook de estado.

### B. Respuesta del beneficiario

1. Llega por `POST /webhook/twilio` (formulario de Twilio: `From`, `Body`, `ButtonPayload`, `MessageSid`).
2. Se identifica al beneficiario por el HMAC del teléfono (como hoy) y se busca su ayuda pendiente más reciente.
3. **Sí, completo** (o SÍ / TODO) → confirmación `todo`, la ayuda pasa a `confirmada`.
   **No o incompleto** (o NO) → «¿Recibiste algo?» con **Nada** (`respuesta_nada`) / **Una parte** (`respuesta_parte`)
   (`TWILIO_PLANTILLA_RECIBIO_ALGO`; en texto NADA / PARTE). Nada → confirmación `nada`, la ayuda pasa a
   `en_disputa`, alerta y un caso con número. Una parte → se pregunta cuánto; con el monto, alerta
   `confirmacion_menos` y un caso con número.
   **Me pidieron algo** (o COBRO) → un caso y una alerta alta `cobro_indebido` para la veeduría; no cuenta como
   confirmación ni cambia el estado de la ayuda, y cierra los recordatorios.
   En todos se reevalúan las alertas y se cierra `seguimiento_confirmacion`. Los botones de los avisos anteriores
   (Recibí todo / menos / No lo recibí) siguen valiendo.
   El número de caso es el año y el id del reporte con 4 dígitos: `2026-0417`.
4. Se le responde con un acuse corto. Lo que no sea una respuesta ni parte de una conversación abierta lleva al menú de
   inicio (sección E).

### C. Recordatorios cada 24 horas

Cada recordatorio sale **24 horas después del aviso anterior**, a la hora que caiga, salvo entre las **9:00 p. m. y
las 5:00 a. m. de Colombia**: un envío que caiga en esa franja se corre al borde más cercano (si toca a las 10:00 p. m.
sale a las 9:00 p. m.; si toca a las 4:00 a. m., a las 5:00 a. m.). La misma regla aplica al primer aviso: un pago
registrado a medianoche se avisa a las 5:00 a. m.

Un cron cada 15 minutos envía lo que ya tocó (`proximo_aviso_en <= ahora`):

- con menos de `MAX_RECORDATORIOS` (3, configurable) envía la plantilla `recordatorio_confirmacion` y suma uno;
- al llegar al tope la marca `sin_respuesta` y genera la alerta `sin_confirmar` (la regla ya existe en el modelo).

Todo queda contado en `seguimiento_confirmacion` (avisos, último aviso, estado) para el portal y el panel.

### D. Consulta de ayudas («Continuar en WhatsApp»)

1. El portal abre `https://wa.me/18555077533?text=Consultar%20mis%20ayudas` (lo da `GET /public/whatsapp`).
2. Al recibir «Consultar…», el bot pide tipo y número de documento. El documento sólo se usa para calcular el
   `id_protegido` (HMAC, como en el registro) y **no se guarda ni se registra**.
3. Sólo se responde con las ayudas si el teléfono que escribe es el registrado para ese beneficiario (mismo HMAC):
   programa, monto, fecha y estado de cada ayuda, y si hay alguna por confirmar. Si no coincide, un mensaje genérico
   que no dice si la persona existe. Única excepción: una persona de demostración (`beneficiarios.sintetico = 1`) con
   documento y fecha correctos responde desde cualquier número, antecedida por un aviso de que ese no es el número
   inscrito y que con una persona real la consulta se detendría ahí (para que el jurado pruebe sin inscribirse).
4. Se guarda la consulta (`consultas_whatsapp`: resultado y fecha, sin documento ni teléfono) y el mensaje enviado
   (`notificaciones`, tipo `respuesta_consulta`). El estado de la conversación vive en KV con 30 min de vida.
5. Después de la lista, si hay una ayuda por confirmar o en revisión, pregunta por la más reciente: «¿Recibiste
   {{1}}?» con los mismos tres botones del aviso (`TWILIO_PLANTILLA_CONFIRMAR`; sin ella, SÍ / NO / COBRO en texto). La respuesta queda sobre esa ayuda (no sobre la del último aviso). «No lo recibí» la deja en
   disputa, con alerta y número de caso, igual que «No recibí una ayuda» del menú.

El detalle de este flujo (pasos y textos) se ajusta a la página que envía el equipo de diseño.

### E. Menú de inicio, reporte de una ayuda no recibida y sin bucles

1. Un saludo («hola», «buenas tardes»…) o MENÚ / INICIO / CANCELAR / VOLVER, en cualquier paso, cierra la conversación
   abierta y envía el menú (`TWILIO_PLANTILLA_MENU`, dos botones; sin ella, el menú numerado en texto):
   **Consultar mis ayudas** (`menu_consultar`, o 1) y **Reportar un problema** (`menu_reportar`, o 2). Un mensaje
   cualquiera sin conversación abierta también recibe el menú (ya no se guarda como reporte).
2. Reportar pide los mismos datos que la consulta (tipo, número y fecha de expedición, con el teléfono inscrito) y lista
   hasta 8 ayudas individuales (`reportada`, `confirmada`, `verificada` o `en_disputa`), más «Otra ayuda que no
   aparece aquí».
   - Elegida una, pregunta «¿Qué pasó?» (`TWILIO_PLANTILLA_QUE_PASO`, lista; o 1 a 4): **No llegó** (como Nada),
     **Llegó menos** (como Una parte), **Me cobraron** (como Me pidieron algo) u **Otro** (se describe en un mensaje y
     queda como reporte ligado a esa ayuda).
   - «Otra», sin ayudas registradas, o si los datos no coinciden: se pide describirla en un mensaje, que queda en
     `reportes_ciudadanos` (sin documento; el texto nunca se publica).
3. La lista de tipos de documento trae «Volver al menú» (`menu_volver`, o 7 en el menú en texto) y cada pregunta recuerda
   «Escribe MENÚ para volver al inicio».
4. Audios, fotos y archivos (`NumMedia` > 0 sin texto) no se procesan: se responde que por ahora sólo se leen mensajes de
   texto y la conversación sigue en el mismo paso, sin contar como intento.
5. En la consulta, si los datos no coinciden, el mensaje repite lo que la persona escribió en el chat (tipo y número de
   documento, fecha de expedición; del portal no se tienen) y trae tres botones (`TWILIO_PLANTILLA_NO_COINCIDE`):
   «Intentar de nuevo» (`reintentar_consulta`, o 1) vuelve a la lista de tipos; «Reportar un error» (`reportar_error`,
   o 2) pide describirlo y queda en `reportes_ciudadanos` con el prefijo «Error en la consulta por WhatsApp»; «Volver al
   menú» (`menu_volver`).
6. Cada paso admite 3 respuestas no entendidas seguidas: las dos primeras repiten la indicación con «Escribe MENÚ para
   volver al inicio»; la tercera cierra el paso y envía el menú.

### F. Bienvenida al inscribirse

1. `POST /beneficiarios` que crea a alguien con teléfono deja `beneficiarios.bienvenida_estado = 'pendiente'` (con
   `bienvenida_en` a la hora permitida más cercana) y la intenta enviar en `waitUntil`; el cron de avisos envía las
   pendientes que ya tocaron. Volver a inscribir a la misma persona no repite la bienvenida; los inscritos antes de este
   cambio no la reciben (`NULL`).
2. Plantilla `TWILIO_PLANTILLA_BIENVENIDA` (utility, requiere aprobación de Meta): «Hola. Quedaste inscrito en Verídia…
   Si no deberías estar inscrito o algún dato está mal, reporta un error. Escribe BAJA para no recibir mensajes.», con
   los botones «Reportar un error» (`reportar_inscripcion`: pide describirlo y queda en `reportes_ciudadanos` con el
   prefijo «Error en la inscripción») y «Ver opciones» (`menu_volver`).
3. Nunca entre las 9:00 p. m. y las 5:00 a. m.; respeta la revocación (BAJA); si el envío falla, reintenta cada hora
   hasta 5 veces y queda `omitida`. El estado queda en `beneficiarios.bienvenida_*` (no en `notificaciones`).

## Datos

| Tabla / columna | Para qué |
|---|---|
| `beneficiarios.telefono_cifrado` | El número cifrado con AES-GCM y la clave `TELEFONO_CLAVE`; sólo se descifra para enviar. El `telefono_hash` sigue sirviendo para reconocer a quien escribe. |
| `notificaciones` | Cada mensaje enviado: `ayuda_id`, `id_protegido`, `tipo` (`pago_registrado`, `recordatorio`, `acuse`, `respuesta_consulta`), `plantilla`, `twilio_sid`, `estado` (`en_cola`, `enviado`, `entregado`, `leido`, `fallido`), `error`, fechas. Sin teléfono ni texto. |
| `seguimiento_confirmacion` | Una fila por ayuda avisada: `estado` (`pendiente`, `confirmada`, `sin_respuesta`), `avisos`, `ultimo_aviso_en`, `cerrada_en`. |
| `consultas_whatsapp` | Cada consulta: `telefono_hash`, `id_protegido` si se identificó, `resultado` (`respondida`, `no_coincide`, `datos_invalidos`), fecha. |
| `confirmaciones` | Ya existe: la respuesta `todo` / `menos` / `nada` y el monto que dice haber recibido. |

## Rutas

| Ruta | Acceso | Qué hace |
|---|---|---|
| `POST /webhook/twilio` | Basic (`TWILIO_WEBHOOK_CLAVE`) | Mensajes entrantes: respuestas, consulta y reportes. Responde 200 de inmediato; el trabajo sigue en `waitUntil`. Idempotente por `MessageSid`. |
| `POST /webhook/twilio/estado` | Basic | Estado de cada mensaje enviado → `notificaciones.estado`. |
| `GET /public/whatsapp` | público | Número y enlace `wa.me` del botón «Continuar en WhatsApp» (sin datos de personas). |
| `POST /notificaciones/ayudas/{id}` | interno | Envía (o reenvía) el aviso de una ayuda. |
| `GET /notificaciones` | interno | Mensajes por ayuda, tipo o estado; paginado. |
| `GET /confirmaciones/seguimiento` | interno | Ayudas avisadas por estado (`pendiente`, `confirmada`, `sin_respuesta`) con sus avisos. |
| `POST /beneficiarios` | interno | Ya existe; además guarda el teléfono cifrado. |

El portal ya muestra lo confirmado en `/public/panorama` y en la `confirmacion` del panel por ciudad; con esto se
suma cuántos avisos se enviaron y cuántos siguen sin respuesta (agregado, k ≥ 5).

## Configuración

| Binding | Tipo | Valor |
|---|---|---|
| `TWILIO_ACCOUNT_SID` | texto | `AC…` de la cuenta (no es secreto) |
| `TWILIO_API_KEY_SID` | secreto | el `SK…` |
| `TWILIO_API_KEY_SECRET` | secreto | el secreto de la API Key |
| `TWILIO_WHATSAPP_FROM` | texto | `whatsapp:+18555077533` |
| `TWILIO_WEBHOOK_CLAVE` | secreto | clave del Basic del webhook (aleatoria) |
| `TELEFONO_CLAVE` | secreto | clave AES-256 del teléfono (aleatoria, 32 bytes en base64) |
| `TWILIO_PLANTILLA_PAGO`, `TWILIO_PLANTILLA_RECORDATORIO` | texto | `HX…` de las plantillas aprobadas |
| `TWILIO_PLANTILLA_TIPO_DOC` | texto | `HX…` de la lista de tipos de documento (sin ella va un menú numerado en texto) |
| `TWILIO_PLANTILLA_MENU` | texto | `HX…` del menú de inicio con dos botones (sin él va un menú numerado en texto) |
| `TWILIO_PLANTILLA_BIENVENIDA` | texto | `HX…` de la bienvenida al inscribirse (aprobación de Meta) |
| `TWILIO_PLANTILLA_NO_COINCIDE` | texto | `HX…` de «no encontramos registros {{1}}» con «Intentar de nuevo» / «Reportar un error» / «Volver al menú» |
| `TWILIO_PLANTILLA_CONFIRMAR` | texto | `HX…` de «¿Recibiste {{1}}?» con «Sí, completo» / «No o incompleto» / «Me pidieron algo» |
| `TWILIO_PLANTILLA_RECIBIO_ALGO` | texto | `HX…` de «¿Recibiste algo?» con «Nada» / «Una parte» |
| `TWILIO_PLANTILLA_QUE_PASO` | texto | `HX…` de la lista «¿Qué pasó con {{1}}?»: No llegó / Llegó menos / Me cobraron / Otro |

`bun run desplegar` ya exige que el worker tenga cada `bindings.secret()`: los nuevos entran solos al chequeo, y
`--secretos` los sube validados (se agrega un validador que pida la cuenta a Twilio con la API Key).
`TELEFONO_CLAVE` se trata como `HMAC_SECRET`: cambiarla deja ilegibles los teléfonos guardados.

Los bindings `WHATSAPP_*` de Meta se retiran cuando Twilio quede andando.

## Privacidad (Ley 1581 de 2012)

- El consentimiento se da al inscribirse al subsidio: registrar al beneficiario con su teléfono es la autorización
  para avisarle. Si la revoca (un `POST /consentimientos` con `autorizado: false`, o escribiendo **BAJA** por
  WhatsApp), no se le envía nada más. El teléfono se guarda cifrado y nunca sale por la API.
- Ningún log, tabla ni bitácora guarda teléfonos, documentos ni el texto de los mensajes; sólo ids, tipos y estados.
- La consulta sólo devuelve ayudas al teléfono registrado del beneficiario.
- Los datos sintéticos no reciben mensajes: la demo usa números de prueba del equipo, registrados a propósito.

## Pruebas

- Unitarias: interpretar respuestas y botones, cifrado del teléfono, armado de la petición a Twilio (con `fetch`
  simulado), cálculo de recordatorios y tope, autenticación del webhook.
- HTTP (`hono batch`): webhook con y sin clave, respuesta que crea la confirmación, consulta que coincide y que no,
  estados de mensaje, rutas internas con y sin scope.
- Manual en producción: un número de prueba del equipo registrado con consentimiento recibe el aviso, responde y
  aparece la confirmación.

## Plantillas (para validar con el equipo antes de enviarlas a Meta)

Categoría *utility*, idioma español. Las variables van entre llaves dobles.

**`pago_registrado`**
> Hola. {{1}} registró un pago de {{2}} a tu nombre el {{3}}, del programa {{4}}. ¿Lo recibiste completo?
>
> Botones: **Recibí todo** · **Recibí menos** · **No lo recibí**

**`recordatorio_confirmacion`**
> Te recordamos que tienes por confirmar un pago de {{1}} del {{2}}. ¿Lo recibiste completo?
>
> Botones: **Recibí todo** · **Recibí menos** · **No lo recibí**

Las respuestas del bot (acuses, pregunta del monto, consulta de ayudas) son texto libre: van dentro de las 24 h
después de que la persona escribe y no necesitan plantilla.

## Decisiones

1. Recordatorios cada 24 h desde el aviso anterior, nunca entre 9:00 p. m. y 5:00 a. m. (se corren al borde más
   cercano); tope de 3, configurable.
2. Consentimiento: el de la inscripción al subsidio; se respeta la revocación.
3. Plantillas: se envían a Meta sólo después de que el equipo valide los textos.

## Pendiente

- ~~**Flujo de consulta**~~: CONSULTAR → lista de tipos de documento (CC, CE, TI, PEP, PPT, PA; o el número 1–6 del
  menú en texto) → número del documento → ayudas, sólo si el documento está inscrito con ese WhatsApp. «CC 123…» en un
  solo mensaje sigue sirviendo.
