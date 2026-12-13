# Diseño parte 2 — Verídia Transparencia: pantallas, datos y endpoints

Fecha: 2026-12-13

## Intención

El equipo de diseño entregó «Verídia | Transparencia — Observatorio de recursos públicos» (Figma, 9 pantallas de
escritorio de 1440 px). Es la vista de veeduría del portal, ahora organizada por preguntas: qué programas hay, cuánta
plata llegó a usuarios frente a cuánta se contrató, dónde está, a quién llegó, qué contratos la ejecutan, por qué etapas
pasó, qué controles se le hicieron y de dónde salen los datos.

Este documento dice qué muestra cada pantalla, de qué tablas sale cada cifra, qué endpoint ya existe y cuáles faltan.
Mantiene la arquitectura de la parte 1 (`docs/superpowers/specs/2026-12-12-diseno-parte-1-vistas-y-endpoints.md`):
el portal lee `/public/*` sin token, con lista cerrada de parámetros, validación zod y caché KV de 5 minutos; nada
devuelve personas; todo conteo de personas es una celda con k ≥ 5.

Las cifras del diseño salen del visor de referencia del piloto (los totales coinciden con el export de D1 de `master`:
18.198 documentos, 1.109 contratos, 11.155 verificaciones, 14 líneas en Cali). El diseño marca con color tres
condiciones de lectura que la API respeta: **publicado** (dato real), **sintético** (violeta, sólo con `demo=1`) y
**sin información** (`null`, nunca cero).

## Las pantallas

Todas comparten la cabecera (selector **Territorio**, hoy «Cali», y **Corte · 12 dic 2026**), el menú lateral
(Panorama, Programas, Recursos, Territorio, Beneficiarios, Contratos, Ruta del dinero, Control, Datos y método) y el pie
«Información territorial agregada · Sin datos personales». Cada página abre con «Qué información estás viendo» y cada
tabla con «Cómo leer la tabla» (texto fijo del front).

### 01 · Panorama

![Panorama](img/parte2-01-panorama.png)

- Tarjeta «De los datos a la evidencia»: **18.198 documentos registrados** con una barra por etapa
  (precontractual · contractual · otras etapas) y la advertencia «la disponibilidad documental no equivale a una entrega
  confirmada».
- Tres cifras: **34 programas registrados**, **1.109 contratos registrados**, **11.155 verificaciones**.
- «Una pregunta, una ruta de exploración»: enlaces a Recursos, Programas, Territorio y Beneficiarios (estático).
- Leyenda Publicado / Sintético / Sin información (estático).

### 02 · Seguimiento de programas

![Programas](img/parte2-02-programas.png)

- «Seguimiento de 11 eslabones»: la cadena anuncio → norma → asignación → presupuesto → compromiso → giro → contrato →
  ejecución → pagos → entrega → confirmación. El diseño la pinta como orden metodológico y aclara que «los estados por
  programa requieren consulta de seguimiento».
- «¿A quiénes se dirigen los programas?»: dona por foco de las 14 líneas de Cali (Hogares 8 · 57,1 %, Negocios 5 ·
  35,7 %, Otro 1 · 7,1 %).
- «Catálogo de programas»: 14 filas con Programa, Foco, A usuarios · publicado y Contratado; filtro «Cali · todos los focos».
  Texto: «14 líneas … ; 34 programas en el inventario general».

### 03 · Subsidios frente a contratación (Recursos)

![Subsidios frente a contratación](img/parte2-03-subsidios-contratacion.png)

- Tarjeta «A usuarios · publicado» (Arriendo temporal, $49.047 M) y «En contratos» (los tres mayores valores).
- Barras «Contratos asociados por programa» (n.º de contratos por programa con contratación).
- Aviso: «El monto publicado de arriendo también aparece en la simulación: no debe sumarse dos veces».
- Tabla por programa: Usuarios publicado · Usuarios sintético (violeta) · Contratado · N.º; nota «Pagado en SECOP: sin
  dato en las 14 filas».

### 04 · Distribución territorial

![Distribución territorial](img/parte2-04-territorio.png)

- Datos sintéticos agregados de Cali. Cifras: **16 agrupaciones territoriales** (incluye «fuera de comunas»), mayor grupo
  (personas y monto de la comuna 19).
- Barras de monto por comuna y de personas por comuna (las cuatro mayores).
- Tabla por comuna: Personas, Negocios (con «Suprimido»), Ayudas, Monto COP, Promedio por persona.

### 05 · Beneficiarios y combinaciones

![Beneficiarios y combinaciones](img/parte2-05-beneficiarios.png)

- Personas por número de programas: un programa (7.572), dos (15.662), tres o más (77); dona con el total (23.311).
- «Combinaciones de programas»: pares con su número de personas (alimentación + arriendo, 15.587; …), con la nota «la
  coincidencia de dos programas no implica por sí misma una duplicidad incompatible».
- «Subsidios por persona»: tabla programas × rango recibido (menos de $1 M, $1–3 M, $3–5 M, $5 M o más) con personas,
  monto y promedio; mínimo cinco personas por grupo.

### 06 · Contratos

![Contratos](img/parte2-06-contratos.png)

- Cifras: **1.109 contratos registrados** (inventario), **9 relaciones** en la vista de Cali (suma de N.º de las 14 filas),
  **8 programas con contratos**.
- Barras «Valores contratados en programas».
- Tabla «Contratos por programa»: N.º contratos, Valor contratado, Pagado en SECOP.
- Aviso «Detalle y cumplimiento»: la ficha contractual debe mostrar referencia SECOP, entidad, valor, documentos,
  obligaciones e informes cuando exista evidencia; el diseño no inventa identificadores.

### 07 · Ruta del dinero

![Ruta del dinero](img/parte2-07-ruta-del-dinero.png)

- «El recorrido financiero»: seis etapas del modelo de flujos (planeado → asignado → contratado → girado → pagado →
  recibido) con su descripción. «No representa montos ejecutados ni una distribución proporcional».
- Tres cifras: Arriendo publicado ($49.047 M), Pago SECOP (sin dato), Brecha cuantificada (sin dato, «requiere flujos y
  evidencia por programa»).
- «Evidencia por etapa»: tabla Etapa · Evidencia esperada · Monto en esta vista («consulta de un programa: los estados
  deben proceder del registro de seguimiento»).
- Aviso «Brechas documentales»: una etapa sin soporte público requiere revisión; no es pérdida ni irregularidad comprobada.

### 08 · Control y verificación

![Control y verificación](img/parte2-08-control.png)

- Cifras: **11.155 verificaciones registradas**, **18 medidas de control** (M1–M18), alertas abiertas («consultar conteo
  público vigente»).
- «Cómo se procesa una alerta»: detectar → revisar → publicar → actualizar (estático).
- «Alertas públicas»: tabla Referencia · Tipo · Ciudad · Fecha · Estado de entrega, con el estado vacío «Sin resultados
  cargados … se completan con /public/alertas y /public/alertas/buscar».
- «Resultados de las medidas»: cumple / no cumple / sin información («sin porcentajes inventados»).

### 09 · Datos y método

![Datos y método](img/parte2-09-datos-y-metodo.png)

- «De la fuente al observatorio»: fuentes públicas → procesamiento → integración → publicación (estático).
- «Fuentes y cobertura»: Fuente · Información disponible · Cobertura (SECOP I y II, DNP MapaInversiones, Hacienda,
  Tablero de Cali, UNGRD RUD, DANE CENU). «Las fechas de actualización deben provenir de los registros».
- «Tres condiciones de lectura» y «Privacidad y límites» (k ≥ 5, sin nombres, documentos ni teléfonos; sintético y real
  no se suman) (estático).

## De dónde sale cada cifra

| Pantalla · cifra | Tabla o vista en D1 | Cálculo |
|---|---|---|
| 01 · documentos y su barra | `documentos.etapa` | `precontractual`, `contractual` y el resto (`ejecucion`, `modificacion`, `cierre`, `otro`) como «otras etapas». Con territorio: por `contratos.municipio`/`departamento` del contrato |
| 01 · programas registrados | `programa_seguimiento` | inventario (todas las filas) y las del territorio |
| 01 · contratos registrados | `contratos` | conteo, por territorio del contrato |
| 01 · verificaciones | `verificaciones` + `verificaciones_objeto` | conteo; las medidas de simulación (M16–M18) sólo con `demo=1` |
| 01 · corte | `sync_estado.actualizado_en`, `programa_seguimiento.calculado_en` / `actualizado_por_worker_en`, `verificaciones.calculado_en` | la fecha más reciente (YYYY-MM-DD) |
| 02 · cadena de 11 eslabones | `programa_seguimiento.que_se_puede_seguir` | se parte el texto `eslabón: estado · …` y se cuentan programas por estado en cada eslabón |
| 02 · foco | `programa_seguimiento.foco` | `apoyo_hogares` (Hogares), `reactivacion_negocios` (Negocios), `otro` |
| 02/03/06 · a usuarios publicado | `programa_seguimiento.dispersado_reportado` | real (tablero de la Alcaldía) |
| 02/03/06 · contratado, N.º, pagado en SECOP | `programa_seguimiento.valor_contratos`, `n_contratos`, `pagado_secop` | real (SECOP) |
| 03 · usuarios sintético | `ayudas` con `sintetico = 1` | suma por programa si hay al menos 5 personas distintas; sólo con `demo=1` |
| 04 · comunas | `ayudas` individuales (+ `programa_atributos.unidad_beneficiaria` para negocios) | igual que `v_demo_subsidios_por_comuna`, pero cada conteo de personas (personas y negocios) con k ≥ 5 y `comuna` nula o `fuera_de_comunas` = «fuera de comunas». Las ayudas agregadas (totales del tablero) van aparte, sin personas |
| 05 · personas por n.º de programas | `ayudas` (`sintetico = 1`) | personas distintas agrupadas por programas distintos (1, 2, 3 o más), k ≥ 5 |
| 05 · combinaciones | `ayudas` | igual que `v_demo_combinaciones_programas` (pares con k ≥ 5) con el nombre de cada programa |
| 05 · subsidios por persona | `ayudas` | igual que `v_demo_subsidios_por_persona` (programas × rango, k ≥ 5) |
| 06 · inventario y alcance | `contratos`, `contrato_alcance` | conteo, valor y pagado; por alcance (`apoyo_afectados_sismo`, `no_entrega_apoyos`, …) |
| 07 · etapas | `programa_seguimiento` (por programa) y `flujos` (modelo completo) | ver «Ruta del dinero» abajo |
| 08 · resultados de las medidas | `verificaciones`, `verificaciones_objeto` | conteo por regla y resultado (`cumple`, `no_cumple`, `sin_info`, `no_aplica`) |
| 08 · alertas abiertas | `alertas` | sólo las publicables (de contrato, sin `ayuda_id`) y abiertas, por severidad; como `/public/alertas` |
| 09 · fuentes | `fuentes` (+ conteos de `contratos`, `ayudas`, `programas`, `presupuesto_hacienda` por `fuente_id`) | `fecha_corte` y `descargada_en` de cada fuente; `sync_estado` para la última carga del histórico y de los workers |

### Territorio

El selector de la cabecera filtra todas las páginas. Se modela con dos parámetros opcionales, `departamento` y
`ciudad` (municipio, como en la parte 1):

- contratos, documentos y verificaciones de contratos: `contratos.departamento` / `contratos.municipio` (sin distinguir
  mayúsculas);
- programas: `programa_seguimiento.municipio` / `departamento` (texto que puede listar varios, separados por `; `). Como el
  export actual sólo marca Cali con `en_cali = 1` (las columnas de territorio aún vienen vacías), `ciudad=Cali` también
  toma `en_cali = 1` y `departamento=Valle del Cauca` también; con `departamento` se incluyen los programas `nacional`,
  igual que `/v1/seguimiento/programas`.
- `GET /public/transparencia/territorios` da la lista para el selector: departamentos y municipios con contratos
  (sin «No Definido»).

### Ruta del dinero

Las etapas del diseño son las de `flujos.etapa`: `planeado`, `asignado`, `contratado`, `girado`, `pagado`, `recibido`.

- **Con `programa`**: cada etapa toma la columna de `programa_seguimiento` que le corresponde — planeado =
  `programas.monto_anunciado`; asignado = `hacienda_asignado` (y comprometido = `hacienda_comprometido`); contratado =
  `valor_contratos`; girado = `girado_nacion`; pagado = `pagado_secop` (y `hacienda_pagado` aparte); recibido =
  `dispersado_reportado`. Cada etapa trae además el estado del eslabón equivalente de la cadena (`que_se_puede_seguir`) y
  su explicación (`falta`).
- **Sin `programa`** (la vista del territorio): se suman los programas del territorio en las etapas que no comparten
  plata entre líneas (planeado, contratado, girado, pagado, recibido) y se dice cuántos programas tienen dato. La
  asignación de Hacienda **no se suma**: varias líneas apuntan al mismo rubro (p. ej. tres líneas de Cali comparten los
  $35.640 M de Gestión del Riesgo), así que sumarla lo contaría varias veces; va `null` con la nota.
- Aparte, `flujos` agregado por etapa y tipo (tramos, monto y brechas: tramos con `confianza = 0`). Es el modelo
  completo, no se filtra por territorio (la tabla no tiene municipio). Nunca se devuelven tramos sueltos: `destino_id`
  de un `contrato_ps` es el documento de una persona natural.
- Indicadores: a usuarios publicado (Σ `dispersado_reportado`), pagado en SECOP (Σ `pagado_secop`) y brecha sin soporte
  (Σ `brecha_sin_soporte`), `null` cuando ningún programa tiene el dato.

## Endpoints

Regla: el portal llama `/public/transparencia/*`, sin token, con `soloParametros(...)`, zod y `kvCache(300)`, montado
antes de `/public` en `index.ts` (hereda CORS y el límite por IP de `/public/*`). Las rutas de programas, contratos y
plata sirven **datos reales**; las que cuentan personas (territorio y beneficiarios) siguen la parte 1: `demo=1` lee sólo
lo sintético y la respuesta dice `origen_datos`.

| Pantalla | Endpoint | Estado | Responde |
|---|---|---|---|
| Cabecera · selector de territorio | `GET /public/transparencia/territorios` | **nuevo** | Departamentos con sus municipios y n.º de contratos |
| 01 · Panorama | `GET /public/transparencia/resumen?departamento=&ciudad=&demo=` | **nuevo** | Documentos (total, por etapa y agrupados en precontractual / contractual / otras), programas (inventario y del territorio), contratos, verificaciones (contratos y objetos), alertas abiertas y fecha de corte |
| 02 · Programas | `GET /public/transparencia/programas?departamento=&ciudad=&foco=` | **nuevo** | Inventario y total del territorio, conteo por foco con %, la cadena de 11 eslabones con cuántos programas están en cada estado, y una fila por programa (foco, a usuarios publicado, contratado, n.º de contratos, pagado en SECOP, eslabones con evidencia) |
| 02 · ficha · 07 · evidencia por etapa | `GET /public/transparencia/programas/{id}` | **nuevo** | La cadena del programa (estado y por qué falta cada eslabón), la plata por etapa, sus contratos (entidad, objeto, valor, pagado, enlace SECOP, alcance, documentos y resumen de cumplimiento por obligación), las medidas y alertas abiertas de cada contrato, proyectos BPIN y actos de asignación |
| 03 · Subsidios frente a contratación | `GET /public/transparencia/subsidios-contratacion?departamento=&ciudad=&demo=` | **nuevo** (versión pública de `/v1/seguimiento/vistas/subsidios-vs-contratacion`) | Por programa: a usuarios publicado, contratado, n.º de contratos, pagado en SECOP; con `demo=1` además `a_usuarios_sintetico` (k ≥ 5) y `coincide_con_simulacion`; totales |
| 04 · Distribución territorial | `GET /public/transparencia/territorio?ciudad=&demo=` | **nuevo** | Por comuna (o «fuera de comunas»): personas, negocios, ayudas, monto y promedio por persona; n.º de agrupaciones, celdas suprimidas, el mayor grupo y los totales agregados publicados (sin personas) |
| 05 · Beneficiarios y combinaciones | `GET /public/transparencia/beneficiarios?ciudad=&demo=` | **nuevo** | Personas por n.º de programas (con %), combinaciones de programas y subsidios por persona (programas × rango) |
| 06 · Contratos | `GET /public/transparencia/contratos?departamento=&ciudad=` | **nuevo** | Inventario del territorio (contratos, valor, pagado, con alertas), por alcance, relaciones con programas, programas con contratos y una fila por programa |
| 07 · Ruta del dinero | `GET /public/transparencia/ruta-del-dinero?departamento=&ciudad=&programa=` | **nuevo** | Las seis etapas con evidencia esperada, monto y programas con dato; indicadores; `flujos` agregado |
| 08 · Control y verificación | `GET /public/transparencia/control?departamento=&ciudad=&demo=` | **nuevo** | Verificaciones, catálogo de las 18 medidas con sus resultados (cumple, no cumple, sin información, no aplica), alertas abiertas por severidad |
| 08 · alertas públicas | `GET /public/alertas` · `GET /public/alertas/buscar` · `GET /public/alertas/{referencia}` | existe | Conteo por tipo y severidad; buscador y recorrido (parte 1) |
| 09 · Datos y método | `GET /public/transparencia/fuentes` | **nuevo** | Fuentes con tipo, URL, fecha de corte, descarga, si es sintética y cuántos registros aportan; última carga del histórico y de los workers |
| Detalle con token (terceros) | `/v1/seguimiento/*`, `/v1/contratos/{id}`, `/v1/contratos/{id}/documentos` | existe | Ficha completa de contratos, cumplimiento por obligación y línea de tiempo |

No hace falta una ruta `/v1` nueva: el detalle para terceros ya está en `/v1/seguimiento/*` y `/v1/contratos/*`.

## Decisiones

- **Prefijo propio `/public/transparencia/*`.** No toca las rutas de la parte 1; el portal de la parte 1 y el
  observatorio pueden convivir. Router aparte (`src/routes/transparencia.ts`), servicio aparte
  (`src/services/transparencia.ts`) y documentación OpenAPI con la etiqueta `Transparencia`.
- **Programas, contratos y plata son reales** (sin `demo`). Las pantallas de personas (04, 05) leen `ayudas`: sin `demo`
  sólo lo real (hoy dos filas agregadas de Cali sin comuna ni persona, así que salen casi vacías) y con `demo=1` sólo lo
  sintético. Nunca se mezclan.
- **Personas sólo de ayudas individuales.** En territorio y beneficiarios una persona es un `id_protegido` distinto. Las
  ayudas agregadas del tablero (`es_agregada = 1`) no dicen cuántas personas son: su `n_beneficiarios` cuenta registros de
  pago (37.427 pagos para 16.685 jefes de hogar, según la Alcaldía), así que van en `agregados_publicados` con su monto y
  sin personas. La parte 1 (`atendidos`) sí los suma como beneficiarios; queda anotado para alinearlo.
- **Subsidios frente a contratación** es la única pantalla que pone real y sintético lado a lado (el diseño lo pide en
  columnas separadas). Sin `demo` no sale la columna sintética; con `demo=1` sale en `a_usuarios_sintetico` y
  `origen_datos` vale `reales_y_sinteticos`. Los totales nunca suman las dos. `coincide_con_simulacion` marca la fila en
  la que el sintético repite el monto publicado (el arriendo), para el aviso «no debe sumarse dos veces».
- **k ≥ 5 en todo conteo de personas**, también en las sub-celdas: si una comuna tiene 25 personas pero 3 negocios,
  `negocios` llega `{ "suprimido": true }`. El cero también se suprime (es un conteo menor que 5); el diseño mostraba
  «0» en una comuna. Las sumas de dinero sintético por programa sólo salen con 5 o más personas distintas.
- **Cadena de 11 eslabones:** se parte `que_se_puede_seguir` con una función pura (`partirCadena`) y `falta` con
  `partirFalta`; estados `si`, `parcial`, `no`, `pendiente`, `no_aplica` y `sin_dato` si el texto no trae el eslabón.
- **Contratistas en la ficha pública:** el nombre del contratista sólo sale si su documento es un NIT (no una cédula, con
  la misma regla `esCedula` de los workers). El documento nunca sale. No se publican textos de informes (obligaciones,
  gestión, evidencia), `documentos.resumen_texto` ni `extracciones.contexto`: el cumplimiento va como conteo por resultado.
- **Medidas M1–M18:** catálogo fijo con nombre y grupo (cumplimiento de contratos, cadena de la plata, lado de los
  beneficiarios) tomado de `pipeline/p06_evaluar.py`. M16–M18 se calculan sobre la simulación: sólo con `demo=1`.
  Los resultados son conteos, sin porcentajes inventados.
- **Alertas:** el conteo de abiertas es el mismo criterio de `/public/alertas` (de contrato, sin ayuda); el buscador y el
  recorrido son los de la parte 1.
- **Sin tablas ni migraciones nuevas.** Todo sale de tablas existentes.

## Pendiente (decisión del usuario)

- **Nombres cortos de programa.** El diseño usa «Arriendo temporal», «Capital semilla», «Comedores»; `programas.nombre`
  trae el nombre largo de la fuente. ¿Agregar `programas.nombre_corto` (migración aditiva + carga) o que el front acorte?
- **Programas por territorio fuera de Cali.** Depende de que el pipeline llene `programa_seguimiento.departamento` y
  `municipio` (en el export de `master` vienen vacías). Mientras tanto sólo Cali filtra bien.
- **`pagado_secop = 0` frente a `null`.** El diseño dice «sin dato» en las 14 filas; los datos tienen `0` (SECOP reporta
  cero pagado) en unas y `null` (sin contrato) en otras. La API devuelve el valor tal cual; ¿el front muestra 0 como
  «$0» o como «sin dato»?
- **Cero en conteos de personas.** Se suprime (regla literal k ≥ 5). Si se prefiere mostrar «0», es un cambio de una
  línea.
- **Ficha pública de un contrato.** El diseño la anuncia («debe mostrar referencia SECOP, entidad, valor, documentos,
  obligaciones e informes»). Hoy la ficha del programa trae sus contratos con lo publicable; la ficha completa sigue en
  `/v1/contratos/{id}` con token. ¿Se abre una ruta pública de contrato (sólo contratos de programas)?
- **Flujos por territorio.** `flujos` no tiene municipio; si se quiere filtrar, el pipeline debe exportar el territorio
  del tramo.
- **Personas en los totales agregados.** La parte 1 cuenta `n_beneficiarios` de las ayudas agregadas como atendidos; aquí no
  (son registros de pago). ¿Se corrige la parte 1 para que diga «pagos» o se deja como está?
