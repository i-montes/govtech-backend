# Cambios para los fronts: agente Verídia, contratos uno por uno y alertas con fuente

Fecha: 2026-12-13 · Backend: PR #8 «agente Verídia» · Para: front 1 (portal) y front 2 (transparencia)

**No se rehace nada.** Las pantallas y el diseño se quedan como están. Este documento solo trae:

- campos y rutas **nuevos**;
- **de qué fuente sale** cada dato nuevo y cómo se construye;
- qué **dejar de simular** en el front.

Lo que ya estaba (catálogos con `departamento` y `divipola`, panorama, consulta, programas, ruta del dinero, control) sigue igual y ya está en producción.

## Resumen

| # | Qué | Front | Tipo de cambio |
|---|-----|-------|----------------|
| 1 | El buscador de alertas ya devuelve resultados (demo y real) | 1 | Datos nuevos, misma ruta |
| 2 | Cada alerta trae `alertado_por` y su fuente | 1 y 2 | Campos nuevos |
| 3 | Contratos uno por uno: `/contratos/lista` y `/contratos/{id}` | 2 | Rutas nuevas |
| 4 | Cifras oficiales frente a las nuestras: `/cifras-oficiales` | 2 (y 1, si quieren) | Ruta nueva |
| 5 | Los conteos de alertas suman las de Verídia | 2 | Mismo campo, otro valor |
| 6 | Manizales con cifras agregadas reales | 1 | Datos nuevos, misma ruta |
| 7 | Pendientes de `docs/transparency-backend.md` (Sara): DIVIPOLA, corte y métricas del mapa, documentos por etapa | 2 | Campos nuevos, mismas rutas |

**Qué quitar:** los ejemplos locales que armaron para las alertas de Cali en demo y para los contratos individuales. Ya los devuelve el backend.

---

## 1. Alertas en `/public/alertas/buscar`: ya no salen vacías

**Antes:** devolvía `total: 0` en demo y en real. Las alertas solo se publicaban a mano y nadie había publicado ninguna.

**Ahora hay alertas publicadas de dos orígenes:**

| Modo | Origen | `tipo` | De dónde sale |
|------|--------|--------|---------------|
| `demo=1` | Confirmaciones sintéticas por WhatsApp | `confirmacion_nada`, `confirmacion_menos` | La última confirmación de cada ayuda sintética dice «nada», o «menos» por debajo del 90 % del monto. Se generan solas cada noche (cron de la demo, 00:05). Hay en las 4 ciudades, Cali incluida. |
| real | Agente Verídia | `discrepancia_beneficiarios`, `discrepancia_monto` | La cifra oficial publicada por la alcaldía no cuadra con la nuestra (ver § 4). Se revisa cada ciudad a lo sumo una vez por semana. |

Las confirmaciones reales de personas **nunca** generan alertas públicas (Ley 1581). Por eso en modo real solo salen las de Verídia.

No cambian la ruta ni los parámetros (`referencia`, `ciudad`, `comuna`, `programa`, `mes`, `tipo`, `estado`, `pagina`, `por_pagina`, `demo`).

## 2. Campos nuevos en cada alerta

En `/public/alertas/buscar` (cada elemento de `datos`), en `/public/alertas/{referencia}` y en las alertas de `/public/transparencia/contratos/{id}`:

| Campo | Tipo | Significado |
|-------|------|-------------|
| `alertado_por` | `"veridia"` \| `null` | `veridia` si la levantó el agente; `null` si es una regla o una confirmación. |
| `fuente_nombre` | string \| null | La entidad y el documento, p. ej. «Alcaldía de Manizales – Centro de Información». |
| `fuente_url` | string \| null | URL exacta donde aparece la cifra oficial. |
| `fuente_fecha` | `AAAA-MM-DD` \| null | Fecha de corte de la cifra oficial; si la fuente no la dice, la de publicación. |

**Cómo mostrarlo sin tocar el diseño:**

- Si `alertado_por === "veridia"`, poner una etiqueta «Alertado por Verídia» junto al título.
- En el detalle, un enlace «Ver fuente» a `fuente_url`, con `fuente_nombre` y `fuente_fecha`.
- `descripcion_publica` ya trae las dos cifras y la cita textual de la fuente. Las alertas de Verídia y las de la demo vienen con `detalle_disponible = 1`, así que el detalle siempre trae `descripcion_publica`, `proximo_paso` e `historial`.

Ejemplo de formato (valores ilustrativos):

```json
{
  "referencia": "REC-0123",
  "tipo": "discrepancia_beneficiarios",
  "ciudad": "Manizales",
  "comuna": null,
  "programa_id": null,
  "programa": "Subsidio de arrendamiento municipal de Manizales",
  "fecha": "2026-12-14",
  "estado_entrega": "con_alerta",
  "titulo": "Alertado por Verídia: los beneficiarios atendidos en Subsidio municipal de arrendamiento",
  "detalle_disponible": 1,
  "alertado_por": "veridia",
  "fuente_nombre": "Alcaldía de Manizales – Centro de Información",
  "fuente_url": "https://centrodeinformacion.manizales.gov.co/…",
  "fuente_fecha": "2026-11-09"
}
```

*(Hoy no hay alertas de Verídia en modo real: en Manizales la cifra oficial, 8.511, es mayor y más reciente que la suma de informes, 3.149, y eso no se marca porque las cifras acumuladas crecen; ver § 4.)*

## 3. Contratos uno por uno (front 2)

### `GET /public/transparencia/contratos/lista`

| Parámetro | Valores |
|-----------|---------|
| `departamento`, `ciudad` | Como en las demás rutas de transparencia. |
| `alcance` | `apoyo_afectados_sismo`, `subsidio_otro`, `dudoso`, `no_entrega_apoyos`, `sin_clasificar` |
| `programa` | id de programa |
| `con_alertas` | `1` = solo los que tienen alertas abiertas |
| `pagina` | ≥ 1, por defecto 1 |
| `por_pagina` | de 1 a 50, por defecto 20 |

**Orden:** primero los que no son `no_entrega_apoyos` y, dentro, los de mayor valor.

**Respuesta:** `{ territorio, pagina, por_pagina, total, datos: [Contrato] }`.

### `GET /public/transparencia/contratos/{id}`

Devuelve un `Contrato` más `alertas: [...]` (`tipo`, `severidad`, `estado`, `fecha`, `referencia`, `titulo`, `descripcion_publica`, `alertado_por`, `fuente_nombre`, `fuente_url`, `fuente_fecha`). Si no existe, responde `404 no_encontrado`.

El `detalle` interno de las alertas no sale. Título y descripción solo salen si la alerta está publicada.

### Campos de `Contrato` y de dónde salen

| Campo | Fuente | Cómo se construye |
|-------|--------|-------------------|
| `id_contrato`, `objeto`, `tipo_contrato`, `modalidad`, `valor`, `fecha_firma`, `fecha_inicio`, `fecha_fin`, `estado`, `municipio`, `departamento` | SECOP II (datos.gov.co `jbjy-vk9h`) y SECOP I (`f789-7hwg`) | Tal cual SECOP. Pipeline p02/p02b y worker diario (5:00 a. m.). |
| `url_secop` | SECOP | Enlace al proceso. |
| `entidad` | SECOP | Nombre de la entidad contratante. |
| `contratista` | SECOP | El nombre si es una empresa (NIT). «Persona natural» si es una cédula. `null` si SECOP no trae el documento. El documento nunca sale. |
| `valor_pagado` | Facturas de SECOP II | Suma de lo pagado. |
| `alcance` | Clasificación propia (reglas + Jev) | Si el contrato entrega apoyos a afectados del sismo (p11b y worker). |
| `programas` | Clasificación propia (reglas + Jev) | Ids de los programas que el contrato ejecuta o constituye (`contrato_programa`). |
| `alertas_abiertas` | Reglas M1–M18 y Verídia | Alertas del contrato que no están resueltas ni descartadas. |

## 4. Cifras oficiales frente a las nuestras: `GET /public/transparencia/cifras-oficiales`

**Parámetros:** `ciudad` (opcional) y `demo` (`0` o `1`).

**Respuesta** (formato; los valores son los de Manizales en la revisión de prueba):

```json
{
  "origen_datos": "reales",
  "ciudad": "Manizales",
  "oficiales": [
    {
      "municipio": "Manizales", "divipola": "17001", "programa_id": null,
      "programa": "Subsidio municipal de arrendamiento", "indicador": "beneficiarios", "valor": 8511,
      "fecha_dato": "2026-11-09", "fuente_nombre": "Alcaldía de Manizales – Centro de Información",
      "fuente_url": "https://centrodeinformacion.manizales.gov.co/tres-meses-despues-del-sismo-…",
      "cita": "La Alcaldía de Manizales ha entregado 8.511 subsidios municipales de arrendamiento…",
      "revisada_en": "2026-12-13T13:20:00Z"
    }
  ],
  "reportadas": [
    {
      "municipio": "Manizales", "divipola": "17001", "programa_id": null,
      "descripcion": "OTORGAMIENTO Y ADMINISTRACIÓN DE SUBSIDIOS DE ARRENDAMIENTO…",
      "origen": "agregado", "unidad": "beneficiarios", "beneficiarios": 1230, "monto": 439110000,
      "fecha": "2026-10-07", "fuente": "Informes de ejecución de operadores en SECOP II", "fuente_url": "…"
    }
  ]
}
```

### `oficiales`: lo que encontró el agente Verídia

- Busca **solo** en dominios oficiales:
  - la alcaldía y la gobernación de la ciudad;
  - la UNGRD, Presidencia, Prosperidad Social y MinVivienda.
- De cada programa e indicador escoge la cifra **más clara**, con estas reglas en orden:
  1. fuente oficial;
  2. cifra de ejecución (entregado, pagado, atendido), nunca lo anunciado ni lo inscrito;
  3. con fecha (la de corte, o si no la de publicación), la más reciente;
  4. acumulada para toda la ciudad;
  5. con cita textual y URL.
- El backend descarta toda cifra cuyo dominio no esté en la lista o cuya URL el agente no haya abierto.
- `indicador` es `beneficiarios` o `monto` (pesos).

### `reportadas`: nuestra cifra, con esta regla fija

1. **`origen: "agregado"`:** lo que reportó la entidad o el operador. Puede ser el tablero de Cali o los informes de ejecución en SECOP (pipeline p16). Solo en modo real.
2. **`origen: "registros_individuales"`:** si un programa no tiene agregado, la suma de nuestros registros individuales: personas distintas, plata y última fecha, con k ≥ 5.
   - Sin `demo`, solo registros reales (hoy no hay; se llenará cuando se recojan).
   - Con `demo=1`, solo los sintéticos. Así Armenia, que no tiene agregados reales, sí tiene cifra en la demo.

**`unidad`** dice qué cuenta `beneficiarios`, y no se deben comparar unidades distintas:

- `beneficiarios`: personas u hogares (informes);
- `registros_de_pago`: tablero de Cali, donde un hogar recibe varios giros;
- `personas`: registros individuales.

**Cuándo hay alerta.** El contraste es código, no modelo, y hay dos reglas:

- **misma medida:** difieren más del 20 % (alta si pasa del 50 %). No cuenta si la oficial es mayor y más reciente, porque las cifras acumuladas crecen.
- **partes contra todo:** informes de operadores que suman más que el total oficial del mismo corte.

**Sugerencia de pantalla, sin diseño nuevo.** En la ficha de ciudad o de programa, dos columnas: «Según la alcaldía» (`oficiales`, con «Ver fuente») y «Según lo reportado» (`reportadas`, con su `origen`).

## 5. Conteos de alertas (front 2)

`resumen.alertas_abiertas`, `control.alertas_abiertas`, `contratos.inventario.con_alertas_abiertas` y `alertas_abiertas` de cada contrato (también en la ficha de programa) ahora **suman las de Verídia** cuando están ligadas a un contrato.

No cambian los nombres de los campos.

## 6. Manizales en modo real (front 1)

Con este PR entran tres cifras agregadas reales de Manizales: beneficiarios y plata que reportan los informes de ejecución de tres contratos de operador en SECOP.

- **Total:** 3.149 beneficiarios y $1.124 M.
- **Dónde salen:** `panorama`, `panorama/ciudad/Manizales` y `consulta` sin `demo`.
- **Qué hay que hacer:** nada; es la misma ruta.

## 7. Lo que pidió `docs/transparency-backend.md` (front 2)

| Pedido | Estado |
|--------|--------|
| Alertas sintéticas publicables en `/public/alertas/buscar?demo=1&ciudad=Cali` | Hecho: § 1. Traen `referencia`, `tipo`, `fecha`, `estado_entrega` y `detalle_disponible`. |
| Enlaces y fechas de los documentos de cada etapa en `ruta-del-dinero` | Hecho: § 7.1. |
| DIVIPOLA en `territorios` | Hecho: § 7.2. |
| Fecha de corte y contrato de métricas en `territorio` | Hecho: § 7.3. |
| Comunas de Pereira y Manizales | Pendiente de geometrías (§ 7.4). |

### 7.1 `GET /public/transparencia/ruta-del-dinero?programa={id}`: documentos que acreditan cada etapa

Cada elemento de `etapas` suma tres campos. `evidencia_esperada` se queda igual: describe lo que *debería* existir.

| Campo | Significado |
|-------|-------------|
| `evidencia_publicada` | `true` si hay al menos un documento o fuente publicada para la etapa; `false` si no. |
| `evidencias_total` | Cuántas hay en total. |
| `evidencias` | Las 10 más recientes: `{ tipo, titulo, url, fecha, fecha_tipo, contrato_id, nota? }`. |

- `tipo`: `documento_secop`, `proceso_secop`, `acto`, `proyecto` o `fuente`.
- `fecha_tipo` dice qué es la fecha, porque no siempre es la misma: `carga` (subida a SECOP), `firma` (del contrato), `acto` (fecha del acto), `factura`, `corte` (de la fuente) o `dato` (fecha del dato reportado). `null` si no hay fecha.
- `nota`: el corte de la fuente cuando viene en texto libre (p. ej. «PAE 05/11/2026; Hacienda 30/11/2026»).

**De dónde sale cada etapa**

| Etapa | Evidencias |
|-------|------------|
| planeado | Ficha o anuncio del programa (`programas.url_referencia`). |
| asignado | CDP, registro presupuestal y ficha del proyecto en SECOP; actos que aprueban la línea o asignan a beneficiarios (p11c); proyecto BPIN en MapaInversiones; fuente de Hacienda. |
| contratado | Proceso en SECOP (fecha de firma), contrato y acta de inicio. |
| girado | Fuente del giro de la Nación, si el programa lo tiene. |
| pagado | Facturas del contrato en SECOP (fecha de la última), cuentas de cobro y órdenes de pago. |
| recibido | Informes de supervisión, técnicos y del contratista, actas de cierre, la fuente de las entregas agregadas (p. ej. el tablero de Cali) y el informe del operador del que salen (p16). |

Nunca se enlazan contratos de personas naturales ni documentos personales del contratista (cédula, idoneidad, ARL, seguridad social). Las evidencias solo vienen con `?programa=`; la vista sin programa no cambia.

### 7.2 `GET /public/transparencia/territorios`: DIVIPOLA

- `fuente_divipola`: «DANE, DIVIPOLA (datos.gov.co gdxc-w37w)».
- Cada departamento suma `cod_departamento` (2 dígitos) y cada municipio `divipola` (5 dígitos).
- **Cómo se construye:** SECOP trae nombres, no códigos. El backend los compara con la lista oficial del DANE (1.122 municipios) sin tildes, mayúsculas ni espacios.
  - Seis nombres distintos tienen un alias verificado, entre ellos Cali = SANTIAGO DE CALI (76001), Cúcuta = SAN JOSÉ DE CÚCUTA (54001) y Bogotá = 11001.
  - Si un nombre no coincide, sale `null`: nunca se adivina.
  - Con los datos de hoy, los 166 pares departamento-municipio tienen código; Armenia sale 63001 (Quindío).

### 7.3 `GET /public/transparencia/territorio`: corte propio y métricas del mapa

| Campo nuevo | Significado |
|-------------|-------------|
| `fecha_corte` | La fecha más reciente de los datos de esta respuesta (ayudas individuales y agregadas). No es el corte del observatorio: con esto el mapa y la tabla pueden usar el mismo. |
| `municipios` | Una fila por municipio: `municipio`, `departamento`, `divipola`, `fecha_corte` y las mismas métricas que las comunas (o `suprimido`). Es el total del municipio. |
| `comunas[].divipola` | Código del municipio de la comuna. |
| `agregados_publicados[]` | Ahora con `departamento`, `divipola` y `fecha_corte`. |
| `metricas` | Contrato de métricas: `{ id, etiqueta, tipo, unidad, agregacion, nota }` para `personas`, `negocios`, `ayudas`, `monto` y `promedio_por_persona`. |

**Cómo usar `agregacion`**

| Valor | Métricas | Regla |
|-------|----------|-------|
| `distintas` | `personas`, `negocios` | No se suman comunas; el total es la fila de `municipios`. |
| `suma` | `ayudas`, `monto` | La suma de las comunas publicadas puede quedar por debajo del total del municipio, porque las celdas suprimidas no se publican. |
| `ninguna` | `promedio_por_persona` | No se promedia entre filas. |

**Unión con la cartografía:** el municipio va por `divipola` y la comuna por `divipola` + `comuna`. El código de comuna es numérico y sin ceros a la izquierda, como el `code` de `communes/76001.geojson`.

**Cómo se construye:** todo sale de la misma tabla `ayudas`. En modo real solo hay agregados (Cali y Manizales, en `agregados_publicados`); con `demo=1`, las personas sintéticas por comuna.

### 7.4 Comunas de Pereira y Manizales

En el backend, los códigos de comuna ya son compatibles con el formato del mapa: Pereira 1–19, Manizales 1–11, Armenia 1–10. Faltan las geometrías públicas verificadas, que no vienen del backend. Mientras tanto, el nivel municipal está bien.

## Fuentes de los datos nuevos (para la pantalla de «Fuentes»)

`/public/transparencia/fuentes` ya lista cada fuente con su corte. Las nuevas son:

| Fuente | Qué aporta | Frecuencia |
|--------|------------|------------|
| Sitios oficiales `.gov.co` (vía agente Verídia) | `cifras_oficiales` y alertas «Alertado por Verídia» | Cada ciudad, a lo sumo semanal (cron 5:00 a. m.) |
| Informes de ejecución de operadores en SECOP II (p16) | Ayudas agregadas reales de Manizales | Con el pipeline |
| Confirmaciones sintéticas (demo) | Alertas `confirmacion_nada` / `confirmacion_menos` | Cada noche (00:05) |
| DIVIPOLA del DANE (datos.gov.co `gdxc-w37w`) | Código de cada municipio en `territorios` | Fija (migración 0013) |

## Reglas que no cambian

- `demo` solo acepta `1` o `0`. Con `demo=1` todo lo de personas es sintético; sin `demo`, solo real. Nunca se mezclan.
- Toda cifra de personas menor que 5 sale `{ "suprimido": true }`.
- `null` es «sin dato», nunca cero.

Referencia completa: `docs/api.md` y `/v1/openapi.json`.
