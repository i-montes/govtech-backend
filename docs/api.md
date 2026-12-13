# API pública de Verídia

Verídia publica datos sobre la contratación pública y sobre las ayudas entregadas tras una emergencia. Las ayudas solo se publican agregadas y nunca con datos de personas.

- Referencia interactiva (OpenAPI + Scalar): `GET /docs`
- Documento OpenAPI 3.1: `GET /v1/openapi.json`

En los ejemplos, `https://veridia.example` es la URL base del servicio y `$TOKEN` es tu token.

## Cómo autenticarse y usuarios de prueba

| Acceso | Token y header | Cómo obtenerlo | Datos de prueba |
| --- | --- | --- | --- |
| API pública `/v1` | `vrd_…` en `Authorization: Bearer` | Registrarse en `POST /v1/registro` y verificar el correo (ver "Registro y verificación") | Ninguno |
| App del operador `/operador` | `vso_…` en `Authorization: Bearer` | `POST /operador/sesion/codigo` y luego `/operador/sesion/verificar` | Operador A: CC `1000000001`, expedida `2010-05-14`. Operador B: CC `1000000002`, expedida `2012-08-20`. Código `1234`. Dispositivo `demo-dispositivo-00000000000001` (aprobado para A). Ambos pertenecen a la Alcaldía de Cali |
| Panel `/panel` | `vsp_…` en `Authorization: Bearer` | `POST /panel/sesion/codigo` con `{ correo }` y luego `/panel/sesion/verificar` con `{ solicitud, codigo }` | `admin.demo@cali.gov.co` (admin de entidad, Alcaldía de Cali) y `veeduria.demo@veridia.example` (veeduría). Código `123456` |
| Administración `/admin` | `ADMIN_TOKEN` en `Authorization: Bearer` | Se pide al equipo de Verídia | Ninguno: es la credencial real del servicio y no se publica |

Los datos de prueba se restauran todos los días a las 00:05 (hora de Colombia) y a demanda con `POST /admin/demo/sembrar`. Los tokens de un tipo no sirven en las rutas de otro: `vsp_` no autentica en `/operador` ni en `/v1`, y `vso_` o `vrd_` no autentican en `/panel`.

## Registro y verificación

1. **Solicita acceso** con `POST /v1/registro` y un cuerpo JSON:

   ```json
   {
     "nombre": "Ana Pérez",
     "correo": "ana@example.org",
     "organizacion": "Observatorio Ciudadano",
     "uso": "Seguimiento de contratos de atención a damnificados",
     "turnstile": "<token de Cloudflare Turnstile>"
   }
   ```

   `organizacion` es opcional. La respuesta es siempre `202` con el mismo mensaje, exista o no el correo: *"Si el correo es válido, recibirás un enlace de verificación."* Hay un límite de 5 solicitudes por minuto e IP (`limite_registro`).

   Si vuelves a registrar un correo que aún está pendiente de verificar, el código del correo anterior deja de valer: usa solo el enlace más reciente.

2. **Abre el enlace del correo.** Es un `GET /v1/registro/verificar?codigo=…` que solo muestra una página con un botón de confirmación. Abrir el enlace no consume el código, así que los escáneres de enlaces del correo no lo gastan.

3. **Confirma.** El botón envía `POST /v1/registro/verificar` con el código. Si el código es válido y no ha vencido (dura 30 minutos), la cuenta queda activa y recibes tu token **una sola vez**. Guárdalo: no se volverá a mostrar. Si el código no es válido, ya se usó o venció, la respuesta es `400 codigo_invalido`.

   También puedes confirmar sin navegador:

   ```sh
   curl -X POST https://veridia.example/v1/registro/verificar \
     -H 'content-type: application/json' \
     -d '{"codigo":"<código del enlace>"}'
   # {"token":"vrd_…","aviso":"Guárdalo: no se volverá a mostrar."}
   ```

## Uso del token

Envía el token en el header `Authorization` con el esquema `Bearer`:

```
Authorization: Bearer vrd_xxxxxxxxxxxxxxxx_yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy
```

Un token ausente, mal formado, desconocido o revocado recibe siempre `401 token_invalido` con el mismo mensaje. Las rutas de datos exigen el scope `publico`; un token sin ese scope recibe `403 scope_insuficiente`.

No pongas el token en la URL ni en código que se ejecute en el navegador de otras personas.

### Rutas

Todas las rutas de datos son `GET`, exigen token y responden JSON.

| Ruta | Contenido |
| --- | --- |
| `/v1/contratos` | Contratos. Filtros: `municipio`, `entidad_id`, `programa_id`, `estado`. |
| `/v1/contratos/{id}` | Un contrato con sus `pagos`, `verificaciones` y `alertas`. |
| `/v1/contratos/{id}/documentos` | Metadatos de los documentos del contrato. |
| `/v1/documentos/{id}/archivo` | Descarga del archivo (adjunto; PDF u octet-stream). |
| `/v1/contratos/agregados` | Contratos agregados por municipio, entidad y tipo. Filtro: `municipio`. |
| `/v1/ayudas/agregados` | Ayudas agregadas (k ≥ 5). Filtros: `municipio`, `mes` (`YYYY-MM`). |
| `/v1/programas`, `/v1/entidades`, `/v1/fuentes` | Catálogos. |
| `/v1/alertas` | Alertas sobre contratos. Filtros: `estado`, `severidad`, `tipo`. |
| `/v1/seguimiento/*` | Seguimiento de programas: cadena de 11 eslabones, contratos, cumplimiento por obligación, línea de tiempo y vistas recomendadas. Ver [seguimiento-para-el-front.md](seguimiento-para-el-front.md). |

Sin token, con límite por IP y caché de 5 minutos:

| Ruta | Contenido |
| --- | --- |
| `/public/indicadores` | `{ ayudas: { beneficiarios, monto }, contratos: { total, valor, pagado, con_alertas }, por_municipio: [...] }` |
| `/public/alertas` | `{ total, grupos: [{ tipo, severidad, total }] }`: alertas abiertas de contratos, solo conteos. |

`/public/indicadores` y `/public/alertas` no aceptan parámetros. Las demás rutas `/public` aceptan sólo los de su lista; cualquier otro parámetro responde `400 parametro_invalido`, y un valor fuera de formato `400 solicitud_invalida`.

### Portal: búsqueda específica y veeduría (sin token)

Las vistas del portal Verídia (diseño en [docs/superpowers/specs/2026-12-12-diseno-parte-1-vistas-y-endpoints.md](superpowers/specs/2026-12-12-diseno-parte-1-vistas-y-endpoints.md)). Todas son `GET`, sin token, con límite por IP y caché de 5 minutos.

| Ruta | Parámetros | Contenido |
| --- | --- | --- |
| `/public/panorama` | `mes`, `demo` | Por ciudad: atendidos, `pct_del_total`, `reportado`, `confirmado`, `auditado`, `elegibles`, `por_atender`, `cobertura`; el `total` y los `meses` disponibles (pestañas). |
| `/public/panorama/ciudad/{municipio}` | `mes`, `demo` | El `resumen` de la ciudad, su `confirmacion`, `por_comuna`, `por_programa` y `celdas_suprimidas`. `404 no_encontrado` si la ciudad no tiene ayudas. |
| `/public/territorio` | `demo` | Atendidos por ciudad y `pct` del total. |
| `/public/impacto` | `ciudad`, `demo` | `resumen` (atendidos frente a elegibles), `confirmacion`, `entregas_incompatibles_evitadas`, `recursos` (`verificado` frente a `reportado`) y `avance_mensual`. |
| `/public/consulta` | `ciudad`, `comuna`, `mes`, `programa`, `demo` | «Resumen de tu consulta»: `filtros`, `fecha_corte` y el resumen de esa combinación. Si la celda está suprimida (menos de 5 personas), `fecha_corte` es `null`, igual que en una celda vacía, para no revelar que hay alguien ni cuándo recibió; lo mismo en `/public/panorama` y `/public/panorama/ciudad/{municipio}`. |
| `/public/catalogos/ciudades` | `demo` | Municipios con ayudas publicables, con `departamento` y `divipola` (código DANE de 5 dígitos). Ambos se guardan en cada ayuda, no se deducen del nombre: hay municipios homónimos, como Armenia (63001, Quindío) y Armenia (05059, Antioquia). |
| `/public/catalogos/comunas` | `ciudad` (obligatorio), `demo` | Comunas con ayudas publicables. |
| `/public/catalogos/programas` | `ciudad`, `demo` | Programas con ayudas publicables y su `foco`. |
| `/public/catalogos/periodos` | `demo` | Meses (`YYYY-MM`) con ayudas publicables. |
| `/public/alertas/buscar` | `referencia`, `ciudad`, `comuna`, `programa`, `mes`, `tipo`, `estado`, `pagina`, `por_pagina` (1 a 100, por defecto 20), `demo` | Alertas publicadas: `referencia` (`REC-0248`), `tipo`, `ciudad`, `comuna`, `programa`, `fecha`, `estado_entrega` (`autorizada`, `con_alerta`, `bloqueada`), `titulo`, `detalle_disponible`, `alertado_por` (`veridia` o null), `fuente_nombre`, `fuente_url`, `fuente_fecha`. Reales: las publicadas por la entidad y las del agente Verídia. `demo=1`: las de confirmaciones sintéticas (`confirmacion_nada`, `confirmacion_menos`). Paginado como `/v1`. |
| `/public/alertas/{referencia}` | `demo` | El recorrido: la alerta, `descripcion_publica`, `proximo_paso` y su `historial`. Descripción e historial sólo si `detalle_disponible = 1`. `404 no_encontrado` si no existe o no está publicada. |

Parámetros comunes:

- `mes` (`YYYY-MM`) es un **corte acumulado**: todo lo entregado hasta ese mes inclusive. En `/public/alertas/buscar` es el mes en que se creó la alerta.
- `demo=1` lee **sólo** los datos sintéticos de la demo; sin él, sólo los reales. Nunca se mezclan. Cada respuesta lo dice en `origen_datos` (`reales` o `sinteticos`).

Cada cifra que cuenta personas es una celda con k ≥ 5: si tiene menos de 5 beneficiarios distintos llega como `{ "suprimido": true }`, sin cifras. Cómo se calcula cada una:

| Campo | Cálculo |
| --- | --- |
| `atendidos` | Beneficiarios distintos con al menos una ayuda, más los `n_beneficiarios` de las ayudas agregadas. |
| `reportado` | Suma de los montos que reportan las entidades. |
| `confirmado` | Monto de las ayudas `confirmada` o `verificada`. |
| `auditado` | Monto de las ayudas `verificada` o con una auditoría `conforme`. |
| `elegibles` | Beneficiarios con elegibilidad `elegible`. Si la entidad aún no registró ninguna, los beneficiarios registrados; `elegibles_fuente` dice cuál (`elegibilidad` o `registrados`). |
| `por_atender`, `cobertura` | `elegibles − atendidos` y `atendidos / elegibles` (de 0 a 1). |
| `confirmacion` | Qué dicen los beneficiarios de lo reportado: `cuadra` (recibió todo), `recibio_menos`, `no_recibio` y `no_cuadra` con su `diferencia` (lo reportado menos lo que dicen haber recibido). Cada grupo es `null` si tiene menos de 5 personas. |
| `entregas_incompatibles_evitadas` | Verificaciones con la entrega bloqueada más duplicados confirmados (`null` si son menos de 5). |

### Observatorio de transparencia (sin token)

Las pantallas de «Verídia Transparencia» (diseño en [docs/superpowers/specs/2026-12-13-diseno-parte-2-transparencia.md](superpowers/specs/2026-12-13-diseno-parte-2-transparencia.md)). Todas son `GET`, sin token, con límite por IP y caché de 5 minutos; aceptan sólo los parámetros de su lista (`400 parametro_invalido` si no).

| Ruta | Parámetros | Contenido |
| --- | --- | --- |
| `/public/transparencia/territorios` | — | Departamentos y sus municipios con contratos (para el selector de territorio), con su código DIVIPOLA del DANE: `divipola` (5 dígitos) y `cod_departamento` (2). Si el nombre de SECOP no coincide con un solo municipio de la lista oficial, `null`. |
| `/public/transparencia/resumen` | `departamento`, `ciudad`, `demo` | Panorama: `documentos` (`total`, `agrupado` en precontractual / contractual / otras y `por_etapa`), `programas` (`inventario`, `en_territorio`), `contratos`, `verificaciones`, `alertas_abiertas` por severidad y `fecha_corte` (hora de Colombia). |
| `/public/transparencia/programas` | `departamento`, `ciudad`, `foco` | `inventario`, `total`, `por_foco` (con `pct`), `cadena` (los 11 eslabones con cuántos programas están en `si`, `parcial`, `no`, `pendiente`, `no_aplica` o `sin_dato`) y una fila por programa: `a_usuarios_publicado`, `contratado`, `contratos`, `pagado_secop`, `eslabones_con_evidencia` / `eslabones_aplican`. |
| `/public/transparencia/programas/{id}` | — | Ficha: `cadena` con el `estado` y lo que `falta` en cada eslabón, `dinero` por etapa, `contratos` (entidad, objeto, valor, pagado, enlace SECOP, alcance, n.º de documentos, alertas abiertas, `medidas` y `cumplimiento` como conteo por resultado con su `pct`), `proyectos` BPIN y `actos_asignacion`. `404 no_encontrado` si no existe. |
| `/public/transparencia/subsidios-contratacion` | `departamento`, `ciudad`, `demo` | Por programa: lo publicado a usuarios frente a lo contratado, n.º de contratos y pagado en SECOP, con `totales`. Con `demo=1`, `a_usuarios_sintetico` (si 5 o más personas) y `coincide_con_simulacion`. |
| `/public/transparencia/territorio` | `ciudad`, `demo` | Por comuna (`fuera_de_comunas` cuando no tiene): `personas`, `negocios`, `ayudas`, `monto`, `promedio_por_persona`; `agrupaciones`, `celdas_suprimidas`, `mayor_grupo` y `agregados_publicados` (totales del tablero y de los informes, sin personas). `fecha_corte` propia (la fecha más reciente de esos datos), `municipios` (el total de cada municipio, k ≥ 5), `divipola` en cada fila y `metricas` (qué mide cada cifra y cómo se agrega: personas y negocios no se suman entre comunas). El mapa une el municipio por `divipola` y la comuna por `divipola` + `comuna`. |
| `/public/transparencia/beneficiarios` | `ciudad`, `demo` | `total_personas`, `por_numero_de_programas` (1, 2, 3 o más, con `pct`), `combinaciones` de dos programas (las 20 mayores) y `subsidios_por_persona` (programas × rango de dinero). |
| `/public/transparencia/contratos` | `departamento`, `ciudad` | `inventario` (contratos, valor, pagado, con alertas abiertas), `por_alcance`, `relaciones_con_programas`, `programas_con_contratos` y `por_programa`. |
| `/public/transparencia/contratos/lista` | `departamento`, `ciudad`, `alcance`, `programa`, `con_alertas`, `pagina`, `por_pagina` (1 a 50, por defecto 20) | Contratos uno por uno: entidad, `contratista` (nombre si es empresa, «Persona natural» si no), objeto, modalidad, valor, pagado, fechas, estado, `alcance`, `programas`, `alertas_abiertas`, `url_secop`. |
| `/public/transparencia/contratos/{id}` | — | El contrato con sus `alertas` (de reglas y de Verídia, con `alertado_por` y la fuente). `404` si no existe. |
| `/public/transparencia/cifras-oficiales` | `ciudad`, `demo` | Agente Verídia: `oficiales` (cifra, `indicador`, `fecha_dato`, `fuente_nombre`, `fuente_url`, `cita`, `revisada_en`) y `reportadas` (nuestra cifra, con `origen` y `unidad`). Regla fija: el agregado que reportó la entidad u operador y, si un programa no tiene, la suma de los registros individuales (personas distintas, k ≥ 5). Sin `demo`, sólo lo real; con `demo=1`, sólo los registros sintéticos. |
| `/public/transparencia/ruta-del-dinero` | `departamento`, `ciudad`, `programa` | Las seis `etapas` (planeado, asignado, contratado, girado, pagado, recibido) con su `evidencia_esperada` y `monto`; por programa, el estado de sus eslabones; sin programa, la suma del territorio y `programas_con_dato` (la asignación de Hacienda no se suma: se comparte entre líneas). `indicadores` y `flujos` (el modelo completo por etapa y tipo, con lo que no tiene soporte). `404` si el programa no existe. Por programa, cada etapa trae `evidencia_publicada`, `evidencias_total` y hasta 10 `evidencias` (documento o fuente con `url`, `fecha` y `fecha_tipo`); nunca de contratos de personas naturales ni documentos personales. |
| `/public/transparencia/control` | `departamento`, `ciudad`, `demo` | `verificaciones`, las 18 `medidas` (M1–M18) con nombre, grupo y `resultados` (`cumple`, `no_cumple`, `sin_info`, `no_aplica`) y `alertas_abiertas`. M16–M18 son de la simulación: `resultados: null` sin `demo=1`. Las alertas una a una están en `/public/alertas/buscar`. |
| `/public/transparencia/fuentes` | — | Cada fuente (`tipo`, `url`, `fecha_corte`, `descargada_en`, `sintetica`, `registros` que aporta) y la última carga (`actualizacion`). |

- **Territorio:** `ciudad` (municipio) y `departamento` filtran contratos, documentos y verificaciones por el lugar del contrato, y los programas por su `municipio` / `departamento` (los nacionales entran con `departamento`). `ciudad=Cali` también toma las líneas marcadas `en_cali`.
- **Real o sintético:** programas, contratos y plata son reales. `territorio` y `beneficiarios` cuentan personas: sin `demo` sólo lo real, con `demo=1` sólo lo sintético (`origen_datos`: `reales` o `sinteticos`). En `resumen`, `subsidios-contratacion` y `control`, `demo=1` **agrega** lo sintético en campos propios y `origen_datos` vale `reales_y_sinteticos`; nunca se suma a lo real.
- **Privacidad:** todo conteo de personas es una celda con k ≥ 5 (también el cero se suprime: `{ "suprimido": true }`). No salen personas, documentos de contratistas (el nombre sólo si es una empresa), textos de informes, `resumen_texto` ni tramos de `flujos` sueltos.
- **Sin dato:** `null` es «sin información», nunca cero.

### Paginación

Las listas aceptan `pagina` (entero ≥ 1, por defecto 1) y `por_pagina` (entero de 1 a 200, por defecto 50). Un valor fuera de rango responde `400 solicitud_invalida`. La respuesta tiene esta forma:

```json
{ "datos": [ ... ], "pagina": 1, "por_pagina": 50, "total": 132 }
```

`total` cuenta todas las filas que cumplen los filtros, no solo las de la página.

## Rotación y revocación

- `GET /v1/cuenta`: tus datos y los tokens activos (sin el secreto).
- `GET /v1/cuenta/uso`: solicitudes por día del token usado, hasta 7 días.
- `POST /v1/cuenta/tokens/rotar`: emite un token nuevo con los mismos scopes y **revoca** el token con el que hiciste la petición. Desde ese momento el token anterior recibe `401 token_invalido`.

Como consumidor no puedes revocar un token sin reemplazarlo. Si tu token se filtró, rótalo de inmediato: el token filtrado deja de funcionar. Si lo perdiste (o tu cuenta quedó activa sin recibir token), pide al administrador que lo reemita (ver "Administración").

## CORS (navegador)

`/v1` y `/public` aceptan cualquier origen. `/panel` y `/operador` solo los orígenes de la variable `CORS_ORIGENES` (en `cloudflare.config.ts`, separados por comas; hoy `http://localhost:4321`, `https://govtech-frontend-users.i-montes.workers.dev` y `https://govtech-frontend-admin.i-montes.workers.dev`). Para ellos el preflight `OPTIONS` responde `204` con `Access-Control-Allow-Methods: GET,POST,OPTIONS` y `Access-Control-Allow-Headers: Content-Type, Authorization`, y todas las respuestas, también las de error, llevan `Access-Control-Allow-Origin` con el origen. Los tokens van en `Authorization: Bearer`; no hay cookies. Para publicar el frontend en otro dominio, agrégalo a `CORS_ORIGENES` y despliega.

## App del operador

Rutas bajo `/operador` para la app móvil de los operadores de entrega. Cuentan en el límite por IP; pedir y verificar el código tienen además `limite_sesion` (5 por minuto por IP). Todas las respuestas llevan `Cache-Control: no-store`. Los errores usan el formato de siempre: `{ "error": { "codigo", "mensaje" } }`.

**Flujo de las 5 pantallas**

1. **Pedir código.** El operador escribe tipo y número de documento y fecha de expedición: `POST /operador/sesion/codigo`.
2. **Verificar el código.** Escribe los 4 dígitos que le llegan por WhatsApp: `POST /operador/sesion/verificar`. Con un dispositivo aprobado recibe un token `vso_…`. Con uno nuevo la respuesta es `202 pendiente_aprobacion`: espera a que el equipo lo apruebe (`/admin/dispositivos`) y vuelve a pedir un código.
3. **Crear el PIN local.** Es solo de la app: el servidor no interviene.
4. **Preparar la jornada.** Con el token: `GET /operador/jornada`, `GET /operador/jornada/lista` y `GET /operador/compatibilidad` traen lo necesario para trabajar sin señal.
5. **Inicio.** Muestra la jornada, el punto, el apoyo y "Usados X de N". Al volver la señal, `GET /operador/sesion` comprueba que la sesión siga vigente. "Terminar jornada" llama a `POST /operador/sesion/cerrar`.

Las rutas con sesión exigen `Authorization: Bearer vso_…`. Un token `vso_` no sirve en `/v1` ni un token `vrd_` en `/operador`.

### `POST /operador/sesion/codigo`

```json
{ "tipo_documento": "CC", "numero": "1000000001", "fecha_expedicion": "2010-05-14" }
```

`tipo_documento` es `CC`, `PPT` o `PA`. En `CC` el número son solo dígitos; en los otros, 3 a 20 caracteres alfanuméricos. Responde siempre `202`, existan o no los datos (no se puede averiguar si un documento existe):

```json
{ "solicitud": "k3j9x0a8s7d6f5g4", "celular": "***4521", "canal": "whatsapp", "expira_en": "2026-12-12T15:05:00.000Z", "intentos_max": 3 }
```

El código es de 4 dígitos y vence a los 5 minutos. Si el usuario no existe, la fecha no coincide, está desactivado o superó los límites de códigos por hora, no se envía nada, pero la forma y los campos de la respuesta son los mismos (el celular falso es estable para un mismo documento). `400 datos_invalidos` si el cuerpo no tiene el formato esperado.

### `POST /operador/sesion/verificar`

```json
{ "solicitud": "k3j9x0a8s7d6f5g4", "codigo": "1234", "dispositivo": "demo-dispositivo-00000000000001" }
```

`dispositivo` es el id de instalación de la app (22 a 64 caracteres: letras, dígitos, `_` y `-`).

- **200**, dispositivo aprobado: `{ "token": "vso_…", "expira_en": "…", "usuario": { "nombre", "entidad" }, "jornada": { "id" } | null }`. El token se muestra una sola vez. La sesión vence al terminar la jornada elegida, o a las 23:59 (hora de Colombia) si no hay jornada.
- **202**, dispositivo nuevo o pendiente: `{ "estado": "pendiente_aprobacion" }`. No hay sesión.
- **401 `codigo_invalido`**, siempre igual sin importar el motivo (documento, fecha, código, vencimiento, uso previo o dispositivo rechazado):

```json
{ "error": { "codigo": "codigo_invalido", "mensaje": "Datos o código incorrectos." }, "intentos_restantes": 2 }
```

Cada solicitud tiene 3 intentos. Con 0 restantes el código muere y la app vuelve a la pantalla 1. `400 datos_invalidos` si el cuerpo no tiene el formato esperado.

### `GET /operador/sesion`

`200 { "usuario": { "nombre", "entidad" }, "expira_en", "jornada_id" }`. Una sesión vencida, revocada, de un usuario desactivado o de un dispositivo ya no aprobado da `401 sesion_invalida`, en la petición siguiente.

### `GET /operador/jornada`

```json
{
  "jornada": { "id", "fecha", "hora_inicio", "hora_fin", "estado" },
  "punto": { "nombre", "entidad", "municipio" },
  "apoyo": { "nombre", "cantidad_por_persona", "unidad" },
  "tope_amarillos": 3, "amarillos_usados": 1, "entregas_hoy": 1,
  "compatibilidad_version": 3
}
```

`404 sin_jornada` si la sesión no tiene jornada.

### `GET /operador/jornada/lista`

`200 { "jornada_id", "clave_lista", "version_compatibilidad", "entradas": [{ "clave", "nombre_enmascarado", "documento_enmascarado", "historial" }] }`. Solo datos enmascarados: sin documentos completos, teléfonos, montos ni `id_protegido`. `404 sin_jornada` si no hay jornada.

### `GET /operador/compatibilidad`

`200 { "version", "huella", "apoyos": [{ "id", "nombre" }], "reglas": [{ "ya_recibio", "va_a_recibir", "resultado" }] }`. `404 sin_jornada` si no hay jornada.

### `POST /operador/sesion/cerrar`

"Terminar jornada": revoca la sesión de inmediato. `204` sin cuerpo.

## Panel (admin de entidad y veeduría)

Rutas bajo `/panel` para el panel web. Lo usan dos roles: el **funcionario** (admin de una entidad) y la **veeduría**. Un usuario con otro rol (por ejemplo, un operador) se trata exactamente como un correo que no existe. Cuentan en el límite por IP; pedir y verificar el código tienen además `limite_sesion` (5 por minuto por IP). **Todas** las respuestas, también los errores, llevan `Cache-Control: no-store`, y un cuerpo con formato inválido da `400 datos_invalidos`.

**Flujo de dos pasos**

1. **Correo.** `POST /panel/sesion/codigo` con el correo. Llega un código de 6 dígitos por correo y WhatsApp. (En producción, una cuenta real creada con `/admin/panel/cuentas` aún no recibe su código: el remitente de correo es un marcador de posición y WhatsApp necesita una plantilla aprobada por Meta; las cuentas demo usan `123456`.)
2. **Código.** `POST /panel/sesion/verificar` con la solicitud y el código. Devuelve un token `vsp_…` de 8 horas.

Las rutas con sesión exigen `Authorization: Bearer vsp_…`. Un token `vsp_` no sirve en `/operador` ni en `/v1`, y los `vso_` y `vrd_` no sirven en `/panel`.

### `POST /panel/sesion/codigo`

```json
{ "correo": "admin.demo@cali.gov.co" }
```

El correo se normaliza (sin espacios alrededor, en minúsculas). Responde siempre `202`, exista o no la cuenta:

```json
{ "solicitud": "k3j9x0a8s7d6f5g4", "enviado_a": { "correo": "a*****@cali.gov.co", "celular": "***9001" }, "expira_en": "2026-12-12T15:10:00.000Z", "intentos_max": 3 }
```

El correo enmascarado deja la primera letra y el dominio, con cinco asteriscos fijos (no revela el largo). El código vence a los 10 minutos y se pueden pedir hasta 5 por hora y cuenta. Si el correo no existe, es de un operador, o la cuenta está desactivada o superó los límites, no se envía nada, pero la forma de la respuesta es la misma (el celular falso es estable para un mismo correo). Una cuenta **bloqueada** muestra su celular real enmascarado y tampoco envía nada: así el bloqueo no se puede distinguir de una cuenta normal.

### `POST /panel/sesion/verificar`

```json
{ "solicitud": "k3j9x0a8s7d6f5g4", "codigo": "123456" }
```

- **200**: `{ "token": "vsp_…", "expira_en": "…", "usuario": { "nombre", "rol", "entidad": { "id", "nombre", "nit" } | null } }`. El token se muestra una sola vez. La veeduría no tiene entidad.
- **401 `codigo_invalido`**, siempre igual sin importar el motivo (correo, código, vencimiento, uso previo o cuenta no válida):

```json
{ "error": { "codigo": "codigo_invalido", "mensaje": "Correo o código incorrectos." }, "intentos_restantes": 2 }
```

Cada solicitud tiene 3 intentos. Con 0 restantes el código muere y hay que volver al paso 1. Cuando se agotan los intentos de una cuenta real, la cuenta queda **bloqueada 15 minutos**; las cuentas de prueba nunca se bloquean.

### `GET /panel/sesion`

`200 { "usuario": { "nombre", "rol", "entidad" }, "expira_en" }`. Una sesión vencida, revocada o de un usuario desactivado da `401 sesion_invalida` ("Sesión ausente o vencida.") en la petición siguiente.

### `POST /panel/sesion/cerrar`

Revoca la sesión de inmediato. `204` sin cuerpo.

### `GET /panel/bitacora?pagina=&por_pagina=`

Bitácora de accesos, del evento más reciente al más antiguo. `pagina` (≥ 1, por defecto 1) y `por_pagina` (1 a 200, por defecto 50); un valor fuera de rango da `400 datos_invalidos`.

```json
{ "eventos": [{ "evento": "ingreso", "usuario": { "nombre": "Operador Demo A", "rol": "operador" }, "creado_en": "2026-12-12T15:00:00.000Z" }], "pagina": 1, "por_pagina": 50 }
```

Esta respuesta no trae `total`, a diferencia de las listas de `/v1`.

- **Eventos:** `codigo_solicitado`, `codigo_fallido`, `ingreso`, `bloqueo` y `cierre`. Los accesos de los operadores también quedan: su `ingreso` y su `cierre`.
- **Atribución.** `usuario` es `null` cuando no hay cuenta del panel detrás del evento. `codigo_solicitado` y `codigo_fallido` se atribuyen al usuario cuando hay una cuenta de rol del panel. Si la cuenta está bloqueada o desactivada, `codigo_solicitado` se sigue atribuyendo, pero un `codigo_fallido` sobre esa solicitud queda con `usuario` `null`, para no revelar el estado de la cuenta.
- **Quién ve qué.** Un funcionario ve los eventos de las cuentas de su entidad, operadores incluidos. La veeduría ve todos. Un funcionario sin entidad recibe `401 sesion_invalida`.
- **Nunca** se expone el correo, el código ni el origen (la IP).

## Administración

Rutas para el equipo que opera el servicio. Todas exigen `Authorization: Bearer <ADMIN_TOKEN>` (si falta o no coincide: `401 token_invalido`) y cuentan en el límite por IP. Las respuestas que traen un token llevan `Cache-Control: no-store`.

| Ruta | Qué hace |
| --- | --- |
| `POST /admin/tokens` | Crea un consumidor `activo` (o usa el existente con ese correo) y emite un token con los `scopes` pedidos. `409 consumidor_suspendido` si está suspendido. |
| `GET /admin/consumidores?correo=` | `{ id, estado, tokens: [{ id, nombre, creado_en, revocado_en }] }`, con todos sus tokens (también los revocados) y sin hashes. El correo se normaliza como en el registro (sin espacios alrededor, en minúsculas). `404 consumidor_no_encontrado` si no existe. |
| `POST /admin/tokens/:id/revocar` | Revoca el token (deja de funcionar de inmediato, también desde la caché). `200 { "revocado": true }`, también si ya estaba revocado; `404 token_no_encontrado` si no existe. |
| `POST /admin/consumidores/:id/suspender` | Estado `suspendido`, revoca todos sus tokens e invalida su caché. `200 { id, estado, tokens_revocados }`. |
| `POST /admin/consumidores/:id/reactivar` | Estado `activo`. Sus tokens siguen revocados: para darle uno, `reemitir`. `200 { id, estado }`. |
| `POST /admin/consumidores/:id/reemitir` | Revoca todos sus tokens y emite uno nuevo con los scopes del más reciente (`["publico"]` si no tenía). Devuelve `{ token, token_id, consumidor_id, aviso }`: el token se muestra **una sola vez**. Sirve para quien perdió su token y para una cuenta activada sin token. Un consumidor `pendiente` queda `activo`; uno `suspendido` da `409 consumidor_suspendido` (primero `reactivar`). |
| `GET /admin/dispositivos?estado=` | Dispositivos de operadores por estado (`pendiente` por defecto; también `aprobado`, `rechazado`, `desactivado`): `[{ id, usuario: { id, nombre, entidad }, estado, creado_en }]`. Nunca trae la huella. |
| `POST /admin/dispositivos/:id/aprobar` | Aprueba un dispositivo `pendiente`, desactiva los demás aprobados del usuario y revoca sus sesiones. `200 { id, estado, sesiones_revocadas }`. `404 dispositivo_no_encontrado`; `409 dispositivo_no_pendiente`. |
| `POST /admin/dispositivos/:id/rechazar` | Pasa un dispositivo `pendiente` a `rechazado`. `200 { id, estado }`. Mismos 404 y 409. |
| `POST /admin/usuarios/:id/desactivar` | Desactiva al usuario (operador o cuenta del panel) y revoca todas sus sesiones vivas, `vso_…` y `vsp_…`; la siguiente petición con ese token da 401. `200 { id, estado, sesiones_revocadas }`, donde `sesiones_revocadas` suma las de ambos tipos. `404 usuario_no_encontrado`. |
| `POST /admin/panel/cuentas` | Alta provisional de una cuenta real (no demo) del panel. Cuerpo: `{ nombre, correo, rol, entidad_id?, telefono, tipo_documento, numero, fecha_expedicion }`, con `rol` `funcionario` (exige `entidad_id`) o `veeduria`, `telefono` en formato E.164 (`+573000009101`) y los documentos como en el login del operador. `201 { id }`. `404 entidad_no_encontrada`; `409 cuenta_existente` si el correo, el teléfono o el documento ya están en uso; `400 solicitud_invalida` si el cuerpo no es válido (por ejemplo, `rol: "operador"`). Respuesta con `Cache-Control: no-store`. |
| `POST /admin/demo/sembrar` | Crea (idempotente) los datos de ejemplo del operador, las cuentas demo del panel y la jornada de hoy, y deja las cuentas demo activas y sin bloqueo. `200 { jornada_id, creadas }`. |

Las rutas con `:id` de consumidor responden `404 consumidor_no_encontrado` si no existe. Las de dispositivos, usuarios y cuentas del panel son **provisionales**: las reemplazará el panel del funcionario.

**Scopes.** `publico` (datos de `/v1`), `interno` (rutas internas: `/import`, `/beneficiarios`, `/entregas`, `/semaforo`, `/alertas`, `/reportes`, `/seguimiento` y las de registro del portal, abajo) y `admin`. El scope `admin` está **reservado**: se acepta al emitir un token, pero hoy ninguna ruta lo exige; la administración usa `ADMIN_TOKEN`.

## Registro del portal (scope `interno`)

La vista de administración del portal: lo que registran los funcionarios. Exigen un token con scope `interno` (`403 scope_insuficiente` si no lo tiene). Ninguna recibe ni devuelve documento, nombre o teléfono: el beneficiario va siempre por su `id_protegido` (el que devuelve `POST /beneficiarios`). Si el beneficiario, el programa o la ayuda no existen: `400 referencia_invalida`, sin repetir el valor.

| Ruta | Qué hace |
| --- | --- |
| `POST /negocios` | Registra el negocio de un beneficiario: `{ id_protegido, municipio, comuna?, sector?, es_informal?, tipo_puesto?, nivel_afectacion?, estado? }`. `201 { id }`. |
| `POST /elegibilidad` | `{ id_protegido, programa_id, estado: elegible \| no_elegible \| pendiente, motivo?, fecha_evaluacion? }`. Una por beneficiario y programa: `201` la primera vez, `200` al actualizar. |
| `GET /elegibilidad` | Evaluaciones; filtros `programa`, `estado`, `municipio`; paginado (`por_pagina` hasta 200). |
| `POST /verificaciones` | Cruce antes de entregar: `{ id_protegido, programa_id, resultado: compatible \| incompatible \| duplicado \| sin_info, motivo?, bloqueo_validado? }`. El resultado lo decide la entidad. La respuesta trae el contexto que ya existe: `otros_programas` del beneficiario (con en qué coinciden con éste) y `condicion_otros_apoyos` del programa. |
| `POST /auditorias` | `{ ayuda_id, monto_auditado, resultado: conforme \| con_diferencias \| no_conforme, auditor?, fecha_auditoria? }`. `201 { id }`. |
| `POST /consentimientos` | `{ id_protegido, autorizado, finalidad, version_politica }` (Ley 1581 de 2012). Cada cambio es una fila nueva. |
| `PATCH /alertas/{id}` | Revisa una alerta: `estado`, `titulo`, `descripcion_publica`, `estado_entrega`, `proximo_paso`, `detalle_disponible`, `municipio`, `comuna`, `programa_id`. `publicar: true` le asigna la referencia `REC-` + id y la publica en `/public/alertas/buscar`; `publicar: false` la retira. `404 no_encontrado` si no existe. |
| `POST /alertas/{id}/historial` | Agrega un evento al recorrido: `{ titulo, descripcion_publica?, fecha_evento }`. |

Los campos públicos de una alerta (`titulo`, `descripcion_publica`, `proximo_paso` y el historial) los lee cualquiera: no deben llevar nombres, documentos ni teléfonos.

## WhatsApp (Twilio)

Avisos de pago, confirmación y consulta de ayudas por WhatsApp. Diseño: [docs/superpowers/specs/2026-12-13-whatsapp-twilio-design.md](superpowers/specs/2026-12-13-whatsapp-twilio-design.md).

- **Aviso de pago.** Cuando entra una ayuda individual (`POST /entregas`, import o pipeline) de un beneficiario registrado con teléfono, dos horas después se le envía la plantilla de pago con tres botones: *Sí, completo*, *No o incompleto* (luego *Nada* / *Una parte*) y *Me pidieron algo* (caso y alerta `cobro_indebido` para la veeduría). `POST /notificaciones/ayudas/{id}` lo envía ya.
- **Recordatorios.** Si no responde, uno cada 24 h desde el aviso anterior, hasta 3 (`MAX_RECORDATORIOS`). Después la ayuda queda `sin_respuesta` con la alerta `sin_confirmacion`.
- **Horario.** Nunca se envía entre las 9:00 p. m. y las 5:00 a. m. de Colombia: lo que caiga ahí se corre al borde más cercano (10 p. m. → 9 p. m.; 4 a. m. → 5 a. m.).
- **Respuesta.** Botón o texto TODO / MENOS [monto] / NADA → confirmación; la ayuda pasa a `confirmada` o `en_disputa`. «Recibí menos» sin monto: se le pregunta cuánto.
- **Consulta.** Desde el botón «Continuar en WhatsApp» del portal (`GET /public/whatsapp`): la persona escribe CONSULTAR y su documento. Sólo se le responde con sus ayudas si escribe desde el teléfono registrado. El documento sólo se usa para el HMAC y no se guarda.
- **BAJA.** Revoca el consentimiento: no se le envía nada más.

| Ruta | Acceso | Qué hace |
| --- | --- | --- |
| `POST /webhook/twilio` | Basic `twilio:<TWILIO_WEBHOOK_CLAVE>` | Mensajes entrantes (los configura Twilio). TwiML vacío; idempotente por `MessageSid`. |
| `POST /webhook/twilio/estado` | Basic | Estado de cada mensaje enviado (enviado, entregado, leído, fallido). |
| `GET /public/whatsapp` | público | `{ numero, enlace, texto_inicial }` del botón «Continuar en WhatsApp». |
| `POST /notificaciones/ayudas/{id}` | `interno` | Envía ya el aviso o el recordatorio que le toque a una ayuda (respeta el horario). |
| `GET /notificaciones` | `interno` | Mensajes enviados por ayuda, tipo o estado. Sin teléfono ni texto. |
| `GET /confirmaciones/seguimiento` | `interno` | Ayudas avisadas por estado (`pendiente`, `confirmada`, `sin_respuesta`, `sin_telefono`, `revocado`), con avisos y próximo envío. |

En el remitente de WhatsApp de Twilio, la URL de mensajes entrantes es `https://twilio:<TWILIO_WEBHOOK_CLAVE>@<host>/webhook/twilio` (POST); el estado de cada mensaje lo pide cada envío (`StatusCallback`), así que el remitente no necesita URL de estado. Twilio primero llama sin credenciales y sólo las manda después de un `401` con `WWW-Authenticate: Basic`, que es lo que responden estas rutas. La clave sólo lleva `A-Z a-z 0-9 _ -` (va en la URL).

Sin `TWILIO_API_KEY_SID` (local, pruebas) no sale ningún mensaje: los envíos quedan `simulado`. El teléfono del beneficiario se guarda cifrado (`TELEFONO_CLAVE`) y nunca sale por la API; las tablas y los logs no guardan teléfonos, documentos ni el texto de los mensajes.

## Límites

Hay tres capas. Cada una responde `429` con su propio código y el header `Retry-After` (segundos).

| Capa | Límite | Código |
| --- | --- | --- |
| Por IP | 100 solicitudes por minuto. Las IPv6 cuentan por su prefijo /64. | `limite_ip` |
| Por token | 300 solicitudes por minuto. | `limite_token` |
| Cuota diaria por token | 10000 solicitudes por día por defecto (puede ser otra para tu cuenta). | `cuota_agotada` |

Las direcciones IPv6 se agrupan por su prefijo /64: todas las de una misma red /64 comparten el límite por IP.

Los límites por IP y por token son **aproximados**: el limitador de Cloudflare cuenta en cada instancia y se sincroniza después, así que una ráfaga puede pasarse del número. Las rutas sensibles tienen además un límite **exacto** por IP:

| Rutas | Límite exacto | Código |
| --- | --- | --- |
| Pedir y verificar el código de login (`/panel/sesion/*` y `/operador/sesion/*`, contador compartido) | 5 por minuto | `limite_sesion` |
| `POST /v1/registro` | 5 por minuto | `limite_registro` |
| `/admin/*` (se cuenta antes de revisar el token) | 30 por minuto | `limite_admin` |

La ventana empieza con la primera solicitud y dura 60 s; `Retry-After` dice los segundos que faltan.

La cuota diaria se reinicia a las **00:00 UTC**. El límite por IP se aplica a todo `/v1`, a `/public`, a las rutas internas y a `/v1/registro/verificar`. No se aplica a `POST /v1/registro`, que tiene el suyo (5 por minuto e IP, `limite_registro`), ni a `/v1/openapi.json`.

Las respuestas con token incluyen la cuota del día:

| Header | Significado |
| --- | --- |
| `X-RateLimit-Limit` | Cuota diaria del token. |
| `X-RateLimit-Remaining` | Solicitudes que quedan hoy. |
| `X-RateLimit-Reset` | Momento del reinicio (00:00 UTC siguiente), en segundos Unix. |
| `Retry-After` | Solo en los `429`: segundos hasta poder reintentar (60 para los límites por minuto; hasta la medianoche UTC para la cuota). |

Estos headers están expuestos por CORS, así que también se leen desde el navegador.

## Códigos de error

Todos los errores tienen la forma:

```json
{ "error": { "codigo": "token_invalido", "mensaje": "Token ausente o inválido." } }
```

| HTTP | `codigo` | Cuándo |
| --- | --- | --- |
| 400 | `solicitud_invalida` | Parámetros o cuerpo inválidos (p. ej. `por_pagina=500`). |
| 400 | `parametro_invalido` | Parámetro de query no admitido en `/public`. |
| 400 | `turnstile_invalido` | Falta la verificación anti-bots del registro o no es válida. |
| 400 | `codigo_invalido` | Código de verificación inválido, usado o vencido. |
| 400 | `datos_invalidos` | Solo `/operador/sesion/codigo` y `/verificar`, y `/panel`: el cuerpo (o la consulta de la bitácora) no tiene el formato esperado. No dice qué dato falló. |
| 401 | `codigo_invalido` | Solo `POST /operador/sesion/verificar` y `POST /panel/sesion/verificar`: datos o código incorrectos, vencidos o ya usados. Siempre el mismo mensaje y trae `intentos_restantes`. |
| 401 | `sesion_invalida` | Solo `/operador` y `/panel` con sesión: token `vso_…` (operador) o `vsp_…` (panel) ausente, mal formado, vencido, revocado, o de un usuario (o dispositivo) ya no activo. En `/panel`, también un funcionario sin entidad en la bitácora. |
| 404 | `sin_jornada` | Solo `/operador`: la sesión no tiene jornada asignada. |
| 404 | `dispositivo_no_encontrado` | Solo administración: no existe el dispositivo. |
| 404 | `usuario_no_encontrado` | Solo administración: no existe el usuario. |
| 404 | `entidad_no_encontrada` | Solo administración (`POST /admin/panel/cuentas`): no existe la entidad. |
| 409 | `cuenta_existente` | Solo administración (`POST /admin/panel/cuentas`): el correo, el teléfono o el documento ya están en uso. |
| 409 | `dispositivo_no_pendiente` | Solo administración: aprobar o rechazar un dispositivo que ya no está `pendiente`. |
| 429 | `limite_sesion` | Solo `/operador/sesion/codigo` y `/verificar`, y los de `/panel`: más de 5 solicitudes por minuto desde la IP (límite exacto). `Retry-After` trae los segundos que faltan. |
| 429 | `limite_admin` | Solo `/admin/*`: más de 30 solicitudes por minuto desde la IP (límite exacto, se cuenta antes de revisar el token). |
| 400 | `clave_invalida` | El identificador del documento no es válido para buscar su archivo. |
| 401 | `token_invalido` | Token ausente, mal formado, desconocido o revocado. |
| 403 | `scope_insuficiente` | El token no tiene permiso para la ruta. |
| 404 | `no_encontrado` | La ruta, el contrato, el documento o su archivo no existen. |
| 404 | `consumidor_no_encontrado` | Solo administración: no existe el consumidor (por id o por correo). |
| 404 | `token_no_encontrado` | Solo administración: no existe el token a revocar. |
| 409 | `consumidor_suspendido` | Solo administración: el consumidor está suspendido. |
| 400 | `referencia_invalida` | Solo rutas internas (`POST /entregas`, `POST /reportes`): la entidad, el programa, la ayuda o el beneficiario indicado no existe. |
| 401 | `firma_invalida` | Solo `POST /webhook/whatsapp`: falta la firma `X-Hub-Signature-256` o no es válida. |
| 403 | `prohibido` | Solo `GET /webhook/whatsapp`: la verificación del webhook no coincide. |
| 400 | `fuente_desconocida` | Solo rutas internas (`POST /import`): la `fuente_id` no existe. |
| 400 | `columnas_prohibidas` | Solo `POST /import`: el archivo trae columnas con datos personales (`documento`, `cedula`, `nombre` fuera de entidades y programas, `telefono`, `nombre_normalizado`, `telefono_hash`; sin importar mayúsculas ni acentos). No se guarda ni se importa nada. |
| 400 | `columnas_desconocidas` | Solo `POST /import`: el archivo trae columnas que no son de la tabla (o el CSV no tiene encabezado). No se guarda ni se importa nada. |
| 400 | `formato_invalido` | Solo `POST /import`: un objeto del JSON tiene valores anidados (objetos o arreglos). No se guarda ni se importa nada. |
| 413 | `cuerpo_demasiado_grande` | Solo `POST /import`: el cuerpo supera 5 MB. |
| 413 | `demasiadas_filas` | Solo `POST /import`: más de 500 filas de datos; divide el archivo. |
| 415 | `tipo_de_contenido_no_soportado` | Solo `POST /import`: el cuerpo no es `text/csv` ni `application/json`. |
| 429 | `limite_ip` | Más de 100 solicitudes por minuto desde la IP (o el /64). |
| 429 | `limite_token` | Más de 300 solicitudes por minuto con el token. |
| 429 | `cuota_agotada` | Se agotó la cuota diaria; se reinicia a las 00:00 UTC. |
| 429 | `limite_registro` | Más de 5 solicitudes de registro por minuto desde la IP. |
| 500 | `error_interno` | Error del servidor. |
| 503 | `turnstile_no_disponible` | Registro: no se pudo contactar el servicio anti-bots (Turnstile). Intenta más tarde. |

## Política de datos

- **Ayudas solo agregadas, con k ≥ 5.** Las ayudas se publican por celdas (municipio, programa, entidad, estado y mes). Una celda con menos de 5 beneficiarios no se publica: k ≥ 5 personas distintas por celda. Las ayudas individuales cuentan solo por `id_protegido` distinto (una individual sin él no cuenta como persona) y las agregadas cuentan su número declarado de beneficiarios. `con_alertas` cuenta los contratos con al menos una alerta publicable (sin ayuda asociada) que no esté resuelta ni descartada. Los totales de `/public/indicadores` se calculan solo con celdas publicadas, así que **excluyen las celdas suprimidas** y pueden ser menores que el total real.
- **Sin datos personales de beneficiarios.** Ninguna ruta pública devuelve nombres, teléfonos, documentos ni identificadores de beneficiarios, ni ayudas individuales. `/v1/alertas` solo trae alertas sobre contratos. Una alerta sobre una ayuda sale por `/public/alertas/*` sólo si la entidad la publica (`PATCH /alertas/{id}` con `publicar: true`), y sólo con sus campos públicos: nunca el detalle interno, la ayuda ni la persona.
- **Datos sintéticos aparte.** Las personas, negocios y ayudas de la demo están marcados como sintéticos: las vistas públicas no los cuentan, y las rutas del portal sólo los devuelven con `demo=1`, marcados `origen_datos: "sinteticos"`.
- **Datos de contratistas.** `contratista` y `documento_contratista` son datos públicos de SECOP sobre quien contrata con el Estado, no datos de beneficiarios, y se publican tal como aparecen allí.
- Los documentos de los contratos son los publicados en SECOP; se sirven como adjuntos.

## Ejemplos con curl

```sh
# Contratos de Cali, 20 por página
curl -H "Authorization: Bearer $TOKEN" \
  'https://veridia.example/v1/contratos?municipio=Cali&por_pagina=20'

# Un contrato con pagos, verificaciones y alertas
curl -H "Authorization: Bearer $TOKEN" \
  https://veridia.example/v1/contratos/CO1.PCCNTR.9000001

# Descargar el archivo de un documento
curl -OJ -H "Authorization: Bearer $TOKEN" \
  https://veridia.example/v1/documentos/doc_sintetico_1/archivo

# Ayudas agregadas de un mes
curl -H "Authorization: Bearer $TOKEN" \
  'https://veridia.example/v1/ayudas/agregados?mes=2026-09'

# Ver la cuota restante (headers)
curl -sD - -o /dev/null -H "Authorization: Bearer $TOKEN" \
  https://veridia.example/v1/programas | grep -i '^x-ratelimit'

# Rotar el token
curl -X POST -H "Authorization: Bearer $TOKEN" \
  https://veridia.example/v1/cuenta/tokens/rotar

# Indicadores públicos, sin token
curl https://veridia.example/public/indicadores

# Portal: panorama hasta octubre y el panel de Pereira con la confirmación (datos de la demo)
curl 'https://veridia.example/public/panorama?mes=2026-10&demo=1'
curl 'https://veridia.example/public/panorama/ciudad/Pereira?demo=1'

# Consulta específica: Cali, comuna 15, arriendo UNGRD
curl 'https://veridia.example/public/consulta?ciudad=Cali&comuna=15&programa=ps_ungrd_arriendo'

# Una alerta publicada y su recorrido
curl https://veridia.example/public/alertas/REC-0248

# Observatorio: programas de Cali, la ficha de uno y su ruta del dinero
curl 'https://veridia.example/public/transparencia/programas?ciudad=Cali'
curl https://veridia.example/public/transparencia/programas/cali_capital_semilla
curl 'https://veridia.example/public/transparencia/ruta-del-dinero?programa=cali_capital_semilla'

# Observatorio: comunas y combinaciones de programas (datos de la demo)
curl 'https://veridia.example/public/transparencia/territorio?ciudad=Cali&demo=1'
curl 'https://veridia.example/public/transparencia/beneficiarios?ciudad=Cali&demo=1'

# Funcionario: publicar una alerta (scope interno)
curl -X PATCH -H "Authorization: Bearer $TOKEN_INTERNO" -H 'Content-Type: application/json' \
  -d '{"publicar":true,"titulo":"Pago no recibido","estado_entrega":"con_alerta"}' \
  https://veridia.example/alertas/248
```

La especificación completa (parámetros, respuestas y errores de cada ruta) está en `GET /v1/openapi.json` y se navega en `/docs`.
