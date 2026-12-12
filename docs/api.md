# API pública de Verídia

Verídia publica datos sobre la contratación pública y sobre las ayudas entregadas tras una emergencia. Las ayudas solo se publican agregadas y nunca con datos de personas.

- Referencia interactiva (OpenAPI + Scalar): `GET /docs`
- Documento OpenAPI 3.1: `GET /v1/openapi.json`

En los ejemplos, `https://veridia.example` es la URL base del servicio y `$TOKEN` es tu token.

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

Sin token, con límite por IP y caché de 5 minutos:

| Ruta | Contenido |
| --- | --- |
| `/public/indicadores` | `{ ayudas: { beneficiarios, monto }, contratos: { total, valor, pagado, con_alertas }, por_municipio: [...] }` |
| `/public/alertas` | `{ total, grupos: [{ tipo, severidad, total }] }`: alertas abiertas de contratos, solo conteos. |

Las rutas `/public` no aceptan parámetros: cualquier parámetro de query responde `400 parametro_invalido`.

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

La API no ofrece revocar un token sin reemplazarlo. Si tu token se filtró, rótalo de inmediato: el token filtrado deja de funcionar.

## Límites

Hay tres capas. Cada una responde `429` con su propio código y el header `Retry-After` (segundos).

| Capa | Límite | Código |
| --- | --- | --- |
| Por IP | 100 solicitudes por minuto. Las IPv6 cuentan por su prefijo /64. | `limite_ip` |
| Por token | 300 solicitudes por minuto. | `limite_token` |
| Cuota diaria por token | 10000 solicitudes por día por defecto (puede ser otra para tu cuenta). | `cuota_agotada` |

La cuota diaria se reinicia a las **00:00 UTC**. El límite por IP se aplica a todo `/v1`, a `/public` y a `/v1/registro/verificar`. No se aplica a `POST /v1/registro`, que tiene el suyo (5 por minuto e IP, `limite_registro`), ni a `/v1/openapi.json`.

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
| 400 | `clave_invalida` | El identificador del documento no es válido para buscar su archivo. |
| 401 | `token_invalido` | Token ausente, mal formado, desconocido o revocado. |
| 403 | `scope_insuficiente` | El token no tiene permiso para la ruta. |
| 404 | `no_encontrado` | La ruta, el contrato, el documento o su archivo no existen. |
| 409 | `consumidor_suspendido` | Solo administración: el consumidor está suspendido. |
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

## Política de datos

- **Ayudas solo agregadas, con k ≥ 5.** Las ayudas se publican por celdas (municipio, programa, entidad, estado y mes). Una celda con menos de 5 beneficiarios no se publica: k ≥ 5 personas distintas por celda. Las ayudas individuales cuentan solo por `id_protegido` distinto (una individual sin él no cuenta como persona) y las agregadas cuentan su número declarado de beneficiarios. `con_alertas` cuenta los contratos con al menos una alerta publicable (sin ayuda asociada) que no esté resuelta ni descartada. Los totales de `/public/indicadores` se calculan solo con celdas publicadas, así que **excluyen las celdas suprimidas** y pueden ser menores que el total real.
- **Sin datos personales de beneficiarios.** Ninguna ruta devuelve nombres, teléfonos, documentos ni identificadores de beneficiarios, ni ayudas individuales. Las alertas sobre ayudas no se publican; `/v1/alertas` solo trae alertas sobre contratos.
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
```
