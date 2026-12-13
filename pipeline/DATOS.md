# Datos: fuentes, cruces y estructura de la base

Reto: «Apoyos que se pueden seguir» (GovTech Hackathon 2026, track Transparencia). Piloto: **Cali**, sismo del 10 de agosto de 2026.

- Esquema (SQLite, compatible con Postgres): [`esquema.sql`](esquema.sql) y [`esquema_beneficiarios.sql`](esquema_beneficiarios.sql)
- Base: `datos/piloto.db`. Se reconstruye completa con un comando (sección 5).
- Para verla: `python piloto_cali/visor.py` y abrir http://127.0.0.1:8765 (sección 8).

```bash
python piloto_cali/pipeline.py --desde-cero   # borra la base y la rehace desde las fuentes (~20 min; lo descargado y lo ya juzgado por el modelo se reutilizan)
python piloto_cali/pipeline.py --desde p11b   # retoma desde un paso
python piloto_cali/pipeline.py --lista        # lista de pasos
python piloto_cali/visor.py                   # visor local, sólo lectura
```

Última corrida desde cero (12 de diciembre de 2026, 24 pasos, 20 minutos —15 de ellos en p09, que relee los PDF—, todos sin error): 1.109 contratos de SECOP II y SECOP I ($192.783 millones), 234 facturas, 18.198 documentos de SECOP (2.071 descargados), 36 programas públicos de apoyo (29 del catálogo y 7 líneas halladas por su contrato o BPIN; 14 aplican en Cali), 84 proyectos con BPIN, 2 ayudas agregadas del tablero (37.427 pagos, $49.047 millones), 11.155 verificaciones, 406 alertas y 1.153 tramos de flujo. Además, 51.498 beneficiarios y 59.964 ayudas **sintéticos** para probar el lado del beneficiario.

**El foco son los subsidios y apoyos a los afectados.** La mayoría de los contratos de la emergencia son obras, logística y personal y no entregan apoyos a nadie; la tabla `contrato_alcance` marca cuáles sí (sección 7) y la página «Subsidios» del visor parte de ahí.

---

## 1. Fuentes

### Públicas, ya conectadas

| # | Fuente | Qué trae | Acceso | Llave para cruzar | Tabla |
|---|---|---|---|---|---|
| F1 | **Tablero «Transparencia en la emergencia»**, Alcaldía de Cali | 18 recursos JSON. Los clave: `subsidios` (apoyos económicos por operador), `contratos` (584 contratos de urgencia), `demoliciones` (118 predios, algunos con contrato), `aliados-privados`, `pae` (113 actividades del Plan de Acción Específico) | `GET https://transparenciaenlaemergencia.ia.cali.gov.co/api/v1/<recurso>` | `contratos.numero` = referencia SECOP; `demoliciones.contratoId` = id SECOP | `ayudas`, `agregados_geo`, `programas`, `contratos.valor_tablero` |
| F2 | **SECOP II – Contratos** `jbjy-vk9h` | Contrato, entidad, contratista, valor, valor pagado, fechas, link | SODA `datos.gov.co/resource/jbjy-vk9h.json` | `id_contrato`, `referencia_del_contrato`, `proceso_de_compra`, `codigo_entidad` | `contratos`, `entidades` |
| F3 | **SECOP II – Facturas** `ibyt-yi2f` | Pagos por contrato: número, valor, estado, fecha estimada de pago | SODA | `id_contrato` | `pagos` |
| F4 | **SECOP II – Archivos 2026** `dmgg-8hin` (2022-2025: `kgcd-kt7i`, `3skv-9na7`, `nbae-kzan`, `h4m3-b4e2`) | Un registro por archivo: nombre, tamaño, fecha, link de descarga | SODA | `n_mero_de_contrato`, `proceso` | `documentos` |
| F5 | **Programas de apoyo de las tres ciudades** (prensa y sitios oficiales) | Fondo Solidario Cali ($5.000 M), Alcaldía + Cámara de Comercio de Cali + WWB ($10.300 M), Pereira ($500 M), empréstito de Manizales ($220.000 M), Cámara de Comercio de Manizales ($1.000 M), Plan MinCIT, Bavaria ($12.000 M) | [`semillas/programas.csv`](semillas/programas.csv), con la URL de cada uno | `programa_id` | `programas` |

| F6 | **RUD – Registro Único de Damnificados** (UNGRD), agregado por municipio y fecha | Familias, personas y viviendas destruidas / no habitables. Cali: 45.215 familias, 879 viviendas destruidas, 21.313 no habitables | `GET https://rud.gestiondelriesgo.gov.co/home/json.php?temp=2026T` | DIVIPOLA | `rud_municipio` (p08) |
| F7 | **DANE CENU** (Censo Económico Nacional Urbano), base anonimizada | Unidades económicas por municipio y tipo de puesto: el denominador de cobertura | `datos/crudos/cenu/base_anonimizada_categoricas.csv` (los códigos se leen del diccionario oficial, no se infieren) | DIVIPOLA | `cenu_municipio` (p08) |
| F8 | **SECOP II – BPIN por proceso** `d9na-abhe` | Qué proyecto de inversión (BPIN) paga cada contrato. Una celda puede traer varios BPIN separados por `;` | SODA | `id_contracto`, `id_proceso` | `contrato_proyecto` (p10) |
| F9 | **MapaInversiones (DNP)** | Ficha de cada BPIN: nombre, valor total, valor pagado, estado, programa presupuestal | `GET https://mapainversiones.dnp.gov.co/ApiProxy/Get?FichasProyectosDG?bpin=<BPIN>` | `bpin` | `proyectos` (p10) |
| F10 | **Giros de la Nación** (resolución + prensa) | UNGRD/FNGRD → Alcaldía de Cali: $65.302 M (Res. UNGRD 0765 de 2026; $1.050.543 mensuales × 3 meses por hogar) | [`semillas/giros_nacion.csv`](semillas/giros_nacion.csv), con norma y URL por fila | `programas_destino` | `flujos` (tipo `giro_nacion`), medida M15 |
| F11 | **Programas y proyectos de subsidio** (normas, SECOP, prensa) | 100+ filas: programa, entidad, tipo de apoyo, población, monto, operador, norma, BPIN, contratos relacionados | [`semillas/proyectos_subsidios.csv`](semillas/proyectos_subsidios.csv), con fuente por fila | `bpin`, `contratos_relacionados` | `proyectos`, `programa_atributos` (p10, p11) |
| F12 | **SECOP I – Procesos de compra** `f789-7hwg` | Contratos firmados desde el 10-ago en entidades que no contratan por SECOP II (la Cámara de Comercio de Cali: convenios con WWB y Bancóldex). Una fila por rubro: se deduplica por `uid`. **No publica pagos ni facturas** | SODA | `uid` → `S1.<uid>`, `numero_de_constancia` | `contratos` (p02b) |
| F13 | **SECOP I – Archivos** `ps88-5e3v` | Documentos de esos contratos con URL de descarga directa | SODA | `numero_de_constancia` | `documentos` (`S1.<identificador>`, p02b; p04 los baja por URL) |
| F14 | **Ejecución de las rentas reorientadas** (tablero F1, recurso `rentas-reorientadas`, hoja de Hacienda de Cali, corte 30-nov) | Por proyecto del banco de Cali (BP): asignado, comprometido (RP) y pagado; cruce con la actividad del PAE. El propio tablero advierte que el cruce es temático y no certifica destinación, y que algunas filas traen RP y pagos agrupados | API del tablero | `BP-2600xxxx` → BPIN con las equivalencias de `proyectos` | `presupuesto_hacienda` (p10) |
| F15 | **Relación contrato–programa curada** | Contratos que ejecutan, constituyen o son marco de un programa, con la evidencia textual | [`semillas/contratos_programa.csv`](semillas/contratos_programa.csv) | `contrato_id`, `programa_id` | `contrato_programa` (p11b) |

**Privacidad en SECOP I:** algunos contratos de cámaras de comercio de otras ciudades nombran en el objeto a beneficiarios individuales. p02b los descarta sin guardarlos (`RX_NOMBRA_BENEFICIARIO`) y nunca selecciona los campos de representante legal ni `usuario_creacion`.

### Públicas, por conectar

| Fuente | Para qué | Nota |
|---|---|---|
| MinTIC encuesta a entidades (`v3tn-7h59`, 409 respuestas) | Capacidad digital de las entidades afectadas | Contexto, no apoyos |
| Comunas de Cali (`/geo/comunas.geojson` del tablero F1) | Pasar los puntos de `subsidios` (lat/lng) a comuna | Se cruza punto en polígono |

### No públicas (llegan por el canal del producto o con datos de muestra)

| Fuente | Qué trae | Cómo entra |
|---|---|---|
| Formulario Único de Afectación Económica / Tablero Unificado de Afectaciones (Cali) | Unidades productivas afectadas (7.263) | Datos de muestra anonimizados que entregue la entidad; nunca datos reales en el prototipo |
| Resoluciones de beneficiarios / CSV de los operadores (MOVI, SuperGIROS) | Ayuda individual: quién, cuánto, cuándo | `ayudas` con `fuente = 'resolucion'` o `'csv'` |
| **WhatsApp del comerciante** | Registro, consulta de estado, confirmación («me llegó todo / menos / nada») | `beneficiarios`, `unidades_productivas`, `confirmaciones` |

---

## 2. Cómo se cruzan

```mermaid
flowchart LR
  T["F1 Tablero Cali<br/>contratos.numero"] -- "= referencia_del_contrato<br/>+ entidad de Cali<br/>(582 de 584)" --> C["F2 SECOP contratos<br/>id_contrato"]
  D["F1 demoliciones<br/>contratoId"] -- "= id_contrato" --> C
  K["Palabras clave:<br/>sismo, terremoto, 10 de agosto,<br/>urgencia manifiesta, calamidad<br/>+ Cali / Valle"] -- "filtro SoQL" --> C
  C -- "id_contrato" --> P["F3 Facturas"]
  C -- "id_contrato = n_mero_de_contrato" --> A["F4 Archivos"]
  C -- "proceso_de_compra = proceso" --> A
  S["F1 subsidios<br/>operador + estado"] -- "programa_id" --> AY["ayudas"]
  PR["F5 Programas"] -- "programa_id" --> AY
  W["WhatsApp / resolución / CSV"] -- "id_protegido = HMAC(documento)" --> B["beneficiarios"]
  B --> AY
  AY -- "ayuda_id" --> CF["confirmaciones"]
  G["Comunas GeoJSON"] -. "punto en polígono" .-> S
  DANE["DANE"] -. "municipio (DIVIPOLA)" .-> AY
```

Llaves y reglas:

1. **Tablero de Cali → SECOP:** `contratos.numero` del tablero es igual a `referencia_del_contrato` de SECOP, siempre que la entidad sea de Cali. Cruzan 582 de 584; las 2 que faltan quedan en `datos/crudos/secop/tablero_sin_secop.json`. El valor del tablero se guarda en `contratos.valor_tablero` para compararlo con SECOP.
2. **Contratos del sismo que no están en el tablero:** se buscan en SECOP desde el 10 de agosto de 2026 por palabras clave. La columna `contratos.origen` dice por qué vía entró cada uno:
   - `tablero_cali` (582)
   - `entidad_cali` (348): entidad de Cali y objeto relacionado con el sismo
   - `menciona_cali` (17): cualquier entidad cuyo objeto nombra a Cali
   - `nacional_valle` (11): entidad nacional cuyo objeto nombra el Valle del Cauca
3. **Contrato → pagos y documentos:** `id_contrato` cruza con las facturas y con los archivos. Los documentos que solo traen el proceso (estudios previos, CDP) se asignan por `proceso_de_compra` cuando el proceso tiene un solo contrato.
4. **Entidades:** el id es `secop_<codigo_entidad>` para las que vienen de SECOP y un slug para las demás (`cali_alcaldia`, `op_movi`). El `tipo` sigue el esquema base y lo amplía: `alcaldia | gobernacion | nacion | privado | operador_pago | camara_comercio | otro_publico`.
5. **Personas, sin datos personales:**
   - `id_protegido = HMAC-SHA256(tipo_doc + numero_doc, SAL)` y `telefono_hash = HMAC(+57XXXXXXXXXX, SAL)`.
   - La sal vive fuera del repositorio. Con eso las tres ciudades detectan duplicados sin compartir cédulas.
   - `nombre_normalizado` + `municipio` sirve para el cruce aproximado (`posibles_duplicados`) y no se publica nunca.
6. **Geografía:**
   - El municipio va con su código DIVIPOLA: Cali 76001, Pereira 66001, Manizales 17001.
   - La comuna se saca por punto en polígono.
   - Lo que se publica es siempre agregado, con k ≥ 5 (vista `v_publico_ayudas`).

---

## 3. Estructura de la base

```mermaid
erDiagram
  fuentes ||--o{ programas : "documenta"
  fuentes ||--o{ ayudas : "origen"
  fuentes ||--o{ contratos : "origen"
  entidades ||--o{ programas : "financia"
  entidades ||--o{ programas : "opera (operador_id)"
  entidades ||--o{ ayudas : "entrega"
  entidades ||--o{ contratos : "contrata"
  programas ||--o{ ayudas : "agrupa"
  programas ||--o{ contratos : "se ejecuta con"
  beneficiarios ||--o{ unidades_productivas : "tiene"
  beneficiarios ||--o{ ayudas : "recibe"
  beneficiarios ||--o{ posibles_duplicados : "a / b"
  ayudas ||--o{ confirmaciones : "confirma el beneficiario"
  ayudas ||--o{ alertas : "genera"
  contratos ||--o{ pagos : "factura"
  contratos ||--o{ documentos : "soporta"
  contratos ||--o{ verificaciones : "reglas"
  contratos ||--o{ alertas : "genera"
  programas ||--o{ agregados_geo : "puntos"

  entidades { text id PK  text nombre  text tipo  text nit  text municipio  text orden }
  fuentes { text id PK  text nombre  text tipo  text url  text fecha_corte  text sha256 }
  programas { text id PK  text nombre  text entidad_id FK  text operador_id FK  text municipio  text tipo_apoyo  int incluye_informales  real monto_anunciado  text norma }
  beneficiarios { text id_protegido PK  text nombre_normalizado  text municipio  text comuna  text telefono_hash }
  unidades_productivas { text id PK  text id_protegido FK  text municipio  text sector  int es_informal  text tipo_puesto  text nivel_afectacion }
  ayudas { text id PK  text id_protegido FK  text entidad_id FK  text programa_id FK  real monto  text tipo  text fecha  text fuente  text estado  text estado_fuente  int es_agregada  int n_beneficiarios }
  confirmaciones { int id PK  text ayuda_id FK  text canal  text respuesta  real monto_reportado  text fecha }
  alertas { int id PK  text ayuda_id FK  text contrato_id FK  text tipo  text severidad  text estado  text detalle  text creada }
  posibles_duplicados { int id PK  text id_protegido_a FK  text id_protegido_b FK  text metodo  real score  text estado }
  contratos { text id_contrato PK  text referencia  text proceso  text entidad_id FK  text programa_id FK  text contratista  real valor  real valor_pagado  real valor_tablero  text fecha_inicio  text fecha_fin  text origen }
  pagos { text contrato_id PK  text id_pago PK  real valor_total  text estado  text fecha_factura }
  documentos { text id_documento PK  text contrato_id FK  text nombre_archivo  text url  text etapa  text categoria  text periodo  int cuota  text ruta_local }
  verificaciones { text contrato_id PK  text regla PK  text resultado  text esperado  text observado }
  agregados_geo { text programa_id FK  text estado_fuente  real lat  real lng  int n }
```

### Qué cambia frente al esquema base

| Base | Aquí | Por qué |
|---|---|---|
| `entidades.tipo`: alcaldía / nación / privado | + `gobernacion`, `operador_pago`, `camara_comercio`, `otro_publico` | MOVI y SuperGIROS entregan el dinero sin ser quienes lo financian, y las cámaras de comercio manejan recursos por el Decreto 1418 |
| `ayudas.entidad_id` | + `programa_id`, `fuente_id`, `estado_fuente`, `es_agregada`, `n_beneficiarios`, `municipio`, `comuna` | Las fuentes públicas solo traen totales por operador. Además, lo que la entidad llama «PAGADO» no es lo mismo que una ayuda verificada |
| `ayudas.fuente`: resolución / CSV | + `api`, `secop`, `agregado`, `whatsapp` | Hay más tipos de origen |
| `alertas (ayuda_id, …)` | + `contrato_id`, `severidad`, `detalle` | Las alertas también salen de la contratación, no solo de las ayudas |
| — | `fuentes`, `programas`, `unidades_productivas`, `posibles_duplicados`, `contratos`, `pagos`, `documentos`, `verificaciones`, `agregados_geo` | Procedencia, oferta de apoyos, el comerciante informal, deduplicación y contratación |

### Estados de una ayuda

```mermaid
stateDiagram-v2
  [*] --> reportada: la entidad / operador la publica
  reportada --> confirmada: el comerciante responde "todo" por WhatsApp
  reportada --> en_disputa: responde "menos" o "nada"
  confirmada --> verificada: cruce con pago del operador o resolución
  en_disputa --> verificada: se aclara
  en_disputa --> [*]: alerta abierta
```

- Una ayuda reportada por la entidad entra como `reportada`, aunque la fuente diga «PAGADO».
- Solo pasa a `confirmada` cuando el beneficiario lo confirma.
- Lo que dice la fuente se guarda en `estado_fuente`.

---

## 4. Reparto sugerido para el equipo

| Quién | Tablas que alimenta | Tablas que lee |
|---|---|---|
| Datos (este repo) | `fuentes`, `entidades`, `programas`, `contratos`, `pagos`, `documentos`, `verificaciones`, `agregados_geo` | — |
| Bot de WhatsApp | `beneficiarios`, `unidades_productivas`, `confirmaciones` | `ayudas` (para responder «¿en qué va lo mío?») |
| Cruce y deduplicación | `posibles_duplicados`, `alertas` | `beneficiarios`, `ayudas` |
| Tablero público | — | Solo las vistas `v_publico_ayudas` y `v_publico_contratos`, más `agregados_geo` |

Reglas para todos:
- Ningún dato personal real.
- Al tablero público solo llegan agregados con k ≥ 5.
- La sal del HMAC no va en el repositorio.

---

## 5. Pipeline

Un paso = un script. `pipeline.py` los corre en orden, se detiene si alguno falla y deja el registro en `datos/salidas/corrida.json` (pasos, segundos, código de salida y conteo de filas por tabla).

| Paso | Script | Qué hace |
|---|---|---|
| p01 | `p01_fuentes_cali.py` | Tablero de Cali y programas semilla; los de plata privada entran como sector privado (referencia, fuera de la cadena) |
| p02 | `p02_secop.py` | SECOP II: contratos, facturas, lista de documentos, otros contratos de los contratistas |
| p02b | `p02b_secop1.py` | SECOP I: contratos y archivos (Cámara de Comercio de Cali y entidades de Cali) |
| p10 | `p10_proyectos.py` | Proyectos con BPIN: semilla + `d9na-abhe` + fichas de MapaInversiones + ejecución de Hacienda (F14) |
| p11 | `p11_programas.py` | Catálogo de programas (`programa_atributos`) y pares de programas |
| p11b | `p11b_alcance.py` | **Alcance:** qué contratos entregan apoyos (`contrato_alcance`) y de qué programa (`contrato_programa`, `programa_derivado`) |
| p03, p03b, p03c | `p03_clasificar.py` | Clasifica cada documento por nombre y, si está descargado, por texto (reglas) |
| p04, p04b | `p04_descargar.py` | Descarga los documentos que sirven para medir y todos los de los contratos de apoyos (SECOP I por URL); la segunda pasada baja los que siguen sin categoría confiable |
| p05, p05c | `p05_extraer.py` | Extrae campos con expresiones regulares (valor a pagar, periodo, IBC, operador, monto girado) |
| p05b, p05d | `p05b_modelo.py --backend jev` | Jev clasifica los dudosos y elige el valor correcto entre los candidatos (umbral 0,7) |
| p08 | `p08_rud_cenu.py` | RUD oficial por municipio y fecha + censo económico |
| p09 | `p09_cumplimiento_actividades.py` | Lee cada informe y juzga, obligación por obligación, si la reporta con evidencia (Jev) |
| p09b | `p09b_cumplimiento_apoyos.py` | Contratos de los programas, y cualquier informe que p09 no pudo partir: saca las obligaciones del contrato (código + Jev) y juzga cada informe o acta contra ellas (no lee facturas ni cuentas de cobro) |
| p12, p13 | `p12_sinteticos.py`, `p13_confirmaciones.py` | Beneficiarios, ayudas y confirmaciones por WhatsApp **sintéticos**, para probar las medidas del lado del beneficiario |
| p06 | `p06_evaluar.py` | Medidas M1–M18 → `verificaciones` y `alertas` |
| p14 | `p14_concentracion.py` | Concentración y combinaciones de apoyos (sobre los sintéticos) |
| p07 | `p07_flujos.py` | Flujo de la plata por tramos → `flujos` |
| p15 | `p15_subsidios.py` | **Una fila por programa público:** la cadena completa, eslabón por eslabón, y qué falta en cada uno (`subsidio_resumen`) |
| ver | `verificar.py` | Compara la corrida con las 10 metas → `datos/salidas/verificacion.json` |

- Los juicios de Jev se guardan en `datos/cache_modelo.db`, aparte de la base: reconstruir desde cero no vuelve a pagar llamadas. La llave (`TYPESAFE_API_KEY`) va en el `.env` de la raíz.
- La sal del HMAC se lee de la variable `PILOTO_SAL` o de `~/.piloto_cali/sal`, fuera del repositorio.

## 6. Medidas

Cada medida deja una fila por objeto en `verificaciones` (`cumple`, `no_cumple`, `sin_info`, `no_aplica`) y, si no cumple, una alerta.

| Medida | Qué revisa | Sobre |
|---|---|---|
| M1 | Informes cargados frente a meses transcurridos | contrato |
| M2 | Cada factura con un soporte de ejecución cargado alrededor del día en que se radicó (±5 días) | contrato |
| M3 | Cuadre de lo pagado: SECOP vs facturas vs documentos | contrato |
| M4 | Pagado por encima del valor del contrato | contrato |
| M5 | IBC de la planilla ≥ 40% de la cuota mensual | contrato |
| M6 | Informes clonados (mismo texto entre meses o entre contratistas) | contrato |
| M7 | Soportes reciclados (el mismo archivo en contratos distintos) | contrato |
| M8 | Contrato vencido sin pagos o sin informes | contrato |
| M9 | Contratos simultáneos del mismo contratista (señal, no es ilegal por sí mismo) | contrato |
| M14 | Obligaciones del contrato que ningún informe reporta en concreto | contrato |
| **M10** | ¿Algún contrato público **de ese programa** nombra al operador (canal) que dispersa? | contrato y ayuda agregada por canal |
| **M11** | Lo girado según los documentos de ejecución del intermediario vs el valor y lo pagado del contrato | contrato |
| **M12** | Monto y beneficiarios en documentos del operador vs lo que publica el tablero | ayuda agregada por canal |
| **M13** | Apoyos que el tablero da por pagados sin contrato público ni confirmación de beneficiarios | ayuda agregada |
| **M15** | Giro de la Nación vs lo esperado según el RUD y la resolución, y vs lo que el tablero reporta dispersado | giro |
| M16–M18 | Monto vs anunciado, tope de mensualidades y confirmaciones «menos / nada». **Simulación** con datos sintéticos: prueban que la medida funciona, no son hallazgos y no generan alertas | programa |

En negrilla, las que hablan directamente de subsidios. Limitaciones conocidas: M5 no alcanza a evaluar (casi ninguna planilla trae el IBC legible), M3 sólo da resultado en 3 contratos porque SECOP casi no registra pagos de estos contratos, y la mayoría de las alertas de M8 son «SECOP no registra pagos».

## 7. Alcance: los contratos que sí son de subsidios

`contrato_alcance` (p11b) tiene una fila por contrato:

| `alcance` | Qué es | Cómo se decide |
|---|---|---|
| `apoyo_afectados_sismo` | Entrega, canaliza u opera apoyos directos a personas, hogares o negocios afectados | Jev lee el objeto (p ≥ 0,7), o la semilla lo relaciona con un programa del catálogo |
| `dudoso` | Jev no llegó a 0,7 | Se muestra junto a los anteriores, marcado |
| `subsidio_otro` | Entrega subsidios, pero no por el sismo (p. ej. servicios públicos) | Jev |
| `no_entrega_apoyos` | Compra bienes, obras, servicios o personal | Regla (prestación de servicios con persona natural) o Jev |

### Qué es un programa

Un programa es **lo que recibe el beneficiario, para quién y quién lo paga**. No son programas:

- **los canales de pago** (MOVii, SuperGIROS, Efecty): el apoyo de arriendo de la UNGRD (Res. 0765) es un programa que en Cali se paga por dos canales; `ayudas.canal` guarda el canal de cada pago;
- **las bolsas de plata** (rentas reorientadas, Acuerdo 0648): financian muchas cosas; su ejecución por proyecto es el eslabón «compromiso» de cada programa que financian;
- **los vehículos** (Fondo Milagro, patrimonio autónomo): sus contratos aparecen como marco de los programas que financian;
- **los programas de plata privada** (donaciones de empresas y los «aliados privados» del tablero): se cargan como sector privado (`privado_*`), se muestran aparte en Subsidios y sirven para cruzar duplicidades, pero no se siguen por la cadena ni suman en las cifras públicas.

Dos anuncios del mismo apoyo son un programa (Fondo Solidario $5.000 M y Alcaldía + CCC + WWB $10.300 M → `cali_capital_semilla`: el contrato con WWB es «la línea de Capital Semilla del Programa Fondo Solidario»). Un anuncio que junta dos apoyos se parte en dos (`ps_milagro_cali_vivienda`, `ps_milagro_cali_negocios`). Un contrato de apoyos sin programa anunciado crea su línea (`programa_derivado`) por la semilla, por un BPIN propio o por lo que entrega el contrato; nunca por un BPIN amplio que ya es de otro programa.

### La cadena de cada programa (`subsidio_resumen`, p15)

| Eslabón | «sí» cuando hay | Fuente |
|---|---|---|
| anuncio | anuncio público con monto y fuente | F5, F11, tablero |
| norma | el acto que lo crea | semillas, verificadas en fuente oficial |
| presupuesto | proyecto de inversión (BPIN) que lo financia | F8, F9 |
| compromiso | registro presupuestal (RP) del proyecto según Hacienda | F14 |
| giro | transferencia de la Nación (no aplica con recursos propios o de cámara de comercio) | F10 |
| contrato | contrato que lo ejecuta, en SECOP II o I | F2, F12, F15 |
| ejecución | informes o soportes de ejecución publicados | F4, F13 |
| pagos | facturas o pagos en SECOP II (no aplica si sólo hay contratos de SECOP I) | F3 |
| entrega | monto y beneficiarios entregados según la entidad | tablero, documentos de ejecución |
| confirmación | el beneficiario confirma (canal de WhatsApp; hoy «pendiente») | producto |

Cada eslabón queda en `sí`, `parcial`, `no`, `no aplica` o `pendiente`; `falta` explica cada vacío. También salen `datos/salidas/subsidios.csv` y `subsidios_contratos.csv` (incluye los dudosos por revisar).

Otras tablas nuevas: `contrato_programa`, `programa_derivado` (p11b), `presupuesto_hacienda` (p10), `actividades_informe` (p09 y p09b), `obligaciones_contrato` (p09b), `proyectos` y `contrato_proyecto` (p10), `programa_atributos` y `programa_pares` (p11), `flujos` (p07; etapas `planeado → asignado → contratado → pagado → girado → recibido`, con tramos `brecha_*` de confianza 0 donde la plata tuvo que pasar pero no hay soporte público), y las `sint_*`, `confirmaciones_msg`, `concentracion*` de los datos sintéticos.

## 8. Visor

`python piloto_cali/visor.py` abre un servidor local de sólo lectura en http://127.0.0.1:8765 (`--puerto`, `--db` para otra base). No es el front: es para revisar los datos.

| Página | Qué muestra |
|---|---|
| **Subsidios** | Programas públicos, la cadena de cada uno con lo que falta y por qué, sus contratos de SECOP II y I, los dudosos por revisar, los tramos de plata y las medidas. Cada programa tiene su ficha (`/subsidio?id=`) con la cadena eslabón por eslabón |
| Inicio | Estado de la base, la última corrida y las 10 metas |
| Medidas, Verificaciones, Alertas | Resultados de M1–M18 con filtros |
| Contratos | Arranca filtrado en los contratos de apoyos; «todos los contratos» muestra la contratación general. Cada contrato abre su ficha con documentos, facturas, obligaciones y verificaciones |
| Flujos | La plata por etapas y tramos |
| Territorio | RUD y censo económico por municipio |
| Beneficiarios | Agregados de los datos sintéticos (nunca filas individuales) |
| Tablas, Consulta | Explorador de cualquier tabla y caja de SQL de sólo lectura |
