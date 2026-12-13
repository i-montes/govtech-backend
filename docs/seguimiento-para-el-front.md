# Seguimiento de apoyos: guía para el front (dashboard)

Qué datos hay, cómo se conectan, qué endpoint usar para cada pieza del dashboard y cómo leer cada campo. Todo sale de
`/v1/seguimiento/*` (token con scope `publico`, ver [`docs/api.md`](api.md)); la referencia interactiva está en `/docs`.

## 1. Jerarquía y orden de seguimiento

Un **programa de apoyo** se sigue en 11 eslabones, en este orden. Cada caja dice de qué tabla sale.

```mermaid
flowchart TB
  P["PROGRAMA DE APOYO<br/>foco: reactivación de negocios (núcleo) u hogares<br/>$ monto anunciado<br/>programas · programa_seguimiento · programa_atributos"]
  P --> E1["1. Anuncio<br/>dónde se anunció · $ monto anunciado<br/>programa_atributos.url_fuente, monto_programa"]
  E1 --> E2["2. Norma que crea el programa<br/>programas.norma"]
  E2 --> E2b["3. Asignación · acto que asigna la plata a beneficiarios o a un corte<br/>(resolución, circular, acta) · Jev<br/>actos_asignacion"]
  E2b --> E3["4. Presupuesto · proyecto de inversión (BPIN)<br/>$ valor total · $ ejecutado · avance físico y financiero (DNP)<br/>proyectos · contrato_proyecto"]
  E3 --> E4["5. Compromiso · Hacienda<br/>$ asignado · $ comprometido (RP) · $ pagado<br/>presupuesto_hacienda"]
  E4 --> E5["6. Giro de la Nación<br/>$ girado a la entidad<br/>flujos (etapa girado)"]
  E5 --> E6["7. Contratos que lo ejecutan<br/>$ valor del contrato · ¿entrega apoyos?<br/>contrato_programa · contratos · contrato_alcance"]
  E6 --> OB["7a. Obligaciones / actividades del contrato<br/>obligaciones_contrato"]
  E6 --> E7["8. Ejecución · informes, actas, cuentas<br/>documentos (SECOP)"]
  OB --> CU["8a. Cumplimiento por actividad<br/>con evidencia · sin evidencia · genérica · no reporta<br/>actividades_informe"]
  E7 --> CU
  E6 --> E8["9. Pagos · facturas del contrato<br/>$ facturado · $ a pagar · $ pagado en SECOP<br/>pagos · contratos.valor_pagado"]
  E8 --> E9["10. Entrega · ayudas a los usuarios<br/>$ dispersado · n.º de pagos · canal (MOVii, SuperGIROS…)<br/>ayudas"]
  E9 --> US["Usuarios<br/>persona / hogar · negocio (unidad productiva)<br/>municipio · comuna · $ recibido<br/>beneficiarios · unidades_productivas"]
  US --> E10["11. Confirmación del usuario<br/>recibió todo · menos ($ reportado) · nada<br/>confirmaciones"]
  FL["Flujos de la plata (todas las etapas)<br/>planeado → asignado → contratado → girado → pagado → recibido<br/>$ por tramo · evidencia · confianza · brechas sin soporte<br/>flujos"]
  MD["Medidas y alertas (M1–M18)<br/>sobre programas, contratos, giros y ayudas<br/>cumple · no cumple · sin info → alerta abierta<br/>verificaciones · alertas"]
  E4 -.-> FL
  E5 -.-> FL
  E8 -.-> FL
  E9 -.-> FL
  E6 -.-> MD
  E9 -.-> MD
  P -.-> MD
  P -.-> PA["Pares de programas<br/>¿una misma persona o negocio puede estar en los dos?<br/>programa_pares"]
  US -.-> DU["Posibles duplicados<br/>mismo teléfono o nombre<br/>posibles_duplicados"]
  classDef prog fill:#1f2937,color:#ffffff,stroke:#1f2937;
  classDef real fill:#e8f1fb,stroke:#1d4ed8;
  classDef cump fill:#ecfdf3,stroke:#15803d;
  classDef sint fill:#fff4e5,stroke:#b45309;
  classDef ctrl fill:#fdecec,stroke:#b91c1c;
  classDef ref fill:#f3f4f6,stroke:#6b7280,stroke-dasharray:4 3;
  class P prog;
  class E1,E2,E2b,E3,E4,E5,E6,E7,E8 real;
  class OB,CU cump;
  class E9,US,E10 sint;
  class FL,MD ctrl;
  class PA,DU ref;
```

Colores: gris oscuro = el programa; azul = datos reales (SECOP, tablero de Cali, DNP, Hacienda); verde = cumplimiento por
actividad leído con Jev; naranja = el lado del usuario (en el piloto es **sintético**, salvo los totales del tablero);
rojo = control: los flujos de la plata por etapa y las medidas M1–M18 con sus alertas; punteado = cruces.

La plata en cada eslabón: anunciado (1) → valor del proyecto BPIN y ejecutado (4) → asignado, comprometido (RP) y pagado por
Hacienda (5) → girado por la Nación (6) → contratado (7) → facturado y pagado en SECOP (9) → dispersado a los usuarios (10) →
lo que el usuario dice que recibió (11). Cada tramo queda en `flujos` con su evidencia; un tramo con `confianza = 0` es una
brecha: la plata tuvo que pasar y no hay soporte público.

## 2. La cadena de un apoyo (un eslabón = una tabla)

```mermaid
flowchart LR
  A["Anuncio<br/>programa_atributos.url_fuente"] --> N["Norma que lo crea<br/>programas.norma"]
  N --> AS["Acto de asignación<br/>actos_asignacion"]
  AS --> P["Presupuesto<br/>proyectos (BPIN, MapaInversiones)"]
  P --> K["Compromiso<br/>presupuesto_hacienda (RP)"]
  K --> G["Giro de la Nación<br/>flujos (giro_nacion)"]
  G --> C["Contrato<br/>contratos + contrato_programa"]
  C --> E["Ejecución<br/>documentos + actividades_informe"]
  E --> F["Pagos<br/>pagos (facturas SECOP)"]
  F --> T["Entrega<br/>ayudas (tablero / sintéticas)"]
  T --> Q["Confirmación<br/>confirmaciones (WhatsApp)"]
  classDef real fill:#e8f1fb,stroke:#1d4ed8;
  classDef sint fill:#fff4e5,stroke:#b45309;
  class A,N,AS,P,K,G,C,E,F real;
  class T,Q sint;
```

## 3. Modelo de datos

```mermaid
erDiagram
  ENTIDADES ||--o{ PROGRAMAS : "financia u opera"
  ENTIDADES ||--o{ CONTRATOS : "contrata"
  PROGRAMAS ||--|| PROGRAMA_SEGUIMIENTO : "cadena, plata y qué falta"
  PROGRAMAS ||--|| PROGRAMA_ATRIBUTOS : "unidad y condición frente a otros apoyos"
  PROGRAMAS ||--o{ PROGRAMA_PARES : "¿pueden coincidir?"
  PROGRAMAS ||--o{ CONTRATO_PROGRAMA : "lo ejecutan"
  CONTRATOS ||--o{ CONTRATO_PROGRAMA : "ejecuta"
  CONTRATOS ||--|| CONTRATO_ALCANCE : "¿entrega apoyos?"
  CONTRATOS ||--o{ DOCUMENTOS : "publica en SECOP"
  CONTRATOS ||--o{ PAGOS : "facturas"
  CONTRATOS ||--o{ OBLIGACIONES_CONTRATO : "obligaciones"
  DOCUMENTOS ||--o{ ACTIVIDADES_INFORME : "cumplimiento por obligación"
  CONTRATOS }o--o{ PROYECTOS : "se paga con (BPIN)"
  PROYECTOS ||--o{ PRESUPUESTO_HACIENDA : "asignado, RP, pagado"
  PROGRAMAS ||--o{ AYUDAS : "entrega"
  USUARIOS ||--o{ AYUDAS : "recibe"
  AYUDAS ||--o{ CONFIRMACIONES : "confirma por WhatsApp"
  USUARIOS ||--o{ POSIBLES_DUPLICADOS : "mismo teléfono o nombre"
  CONTRATOS ||--o{ VERIFICACIONES : "medidas M1-M18"
  PROGRAMAS ||--o{ VERIFICACIONES : "medidas"
  CONTRATOS ||--o{ ALERTAS : "alertas"
  AYUDAS ||--o{ ALERTAS : "alertas"
  ENTIDADES ||--o{ FLUJOS : "origen y destino de la plata"
  PROGRAMA_SEGUIMIENTO {
    text foco "reactivación de negocios u hogares"
    real monto_anunciado
    real girado_nacion
    real hacienda_asignado
    real hacienda_comprometido "RP"
    real hacienda_pagado
    real valor_contratos
    real pagado_secop
    real dispersado_reportado "tablero"
    real brecha_sin_soporte
    text que_se_puede_seguir "11 eslabones"
    text falta "por qué no hay evidencia"
  }
  CONTRATOS {
    text id_contrato "SECOP II o S1. SECOP I"
    text contratista
    real valor
    real valor_facturado
    real valor_pagado
    text fecha_firma
  }
  PAGOS {
    text id_pago
    real valor_total
    real valor_a_pagar
    int pago_confirmado
  }
  PROYECTOS {
    text bpin
    real mi_valor_total
    real mi_valor_ejecutado
    text mi_estado "avance físico y financiero"
  }
  PRESUPUESTO_HACIENDA {
    text bp
    real asignado
    real rp
    real pagos
  }
  AYUDAS {
    text programa_id
    real monto
    text estado "reportada, confirmada, en disputa"
    text canal "MOVII, SUPERGIROS…"
    int es_agregada "1 = total del tablero (real)"
    int sintetico
  }
  USUARIOS {
    text tipo_usuario "persona | negocio"
    text municipio
    text comuna
    int sintetico "1 = simulación"
  }
  CONFIRMACIONES {
    text respuesta "todo, menos, nada"
    real monto_reportado
  }
  FLUJOS {
    text etapa "planeado, asignado, contratado, girado, pagado, recibido"
    real monto
    text evidencia_tipo
    real confianza "0 = brecha sin soporte"
  }
  VERIFICACIONES {
    text regla "M1-M18"
    text resultado "cumple, no_cumple, sin_info"
    text esperado
    text observado
  }
  ALERTAS {
    text tipo "regla que la dispara"
    text severidad
    text estado "abierta, resuelta…"
  }
```

## 4. Arquitectura: histórico en local y workers diarios

```mermaid
flowchart LR
  subgraph Fuentes["Fuentes públicas"]
    S2["SECOP II<br/>contratos, archivos, facturas"]
    S1["SECOP I<br/>contratos y archivos"]
    TC["Tablero de Cali<br/>subsidios, Hacienda, PAE"]
    DNP["DNP MapaInversiones<br/>BPIN"]
  end
  subgraph Local["Pipeline histórico (local, Python)"]
    P["p01 … p15<br/>descarga, clasifica con Jev,<br/>mide cumplimiento, arma la cadena"]
    DB[("piloto.db")]
    X["exportar_d1.py<br/>reales + sintéticos"]
  end
  subgraph Nube["Verídia (Cloudflare)"]
    D1[("D1")]
    W["Workers diarios 5:00 a. m.<br/>contratos nuevos → programa (Jev)<br/>documentos y facturas nuevos"]
    API["API /v1/seguimiento<br/>/public · /docs"]
  end
  S2 & S1 & TC & DNP --> P --> DB --> X --> D1
  S2 --> W --> D1 --> API
```

- **Histórico:** `pipeline/` (Python) corre en local todo lo acumulado desde el sismo y exporta a D1
  (`python pipeline/exportar_d1.py` → `bun run db:cargar:local`, ver README).
- **Al día:** los workers corren **una vez al día a las 5:00 a. m. (hora de Colombia)**. Traen contratos nuevos de SECOP,
  deciden si entregan apoyos y a qué programa van (reglas → mismo programa → Jev), y suman documentos y facturas nuevos de
  cada contrato. La cadena completa de cada programa la recalcula el pipeline; los workers actualizan los conteos.

## 5. Endpoints para el dashboard

Hay una versión estática del visor del piloto, con todas estas vistas ya pintadas, para tomar ideas:
https://sitio-veridia-demo.vercel.app (personas sintéticas y cédulas de contratistas de mentira).


| Pieza del dashboard | Endpoint | Notas |
|---|---|---|
| Tarjetas por programa, «hasta dónde se puede seguir» | `GET /v1/seguimiento/programas?foco=reactivacion_negocios&departamento=Risaralda` | Todo el territorio afectado; `departamento` filtra (los nacionales salen en todos), `en_cali=1` sólo Cali. Ordenado: núcleo primero, luego por % de eslabones con evidencia |
| Ficha de un programa | `GET /v1/seguimiento/programas/{id}` | Trae sus contratos (con la relación y la evidencia) y sus proyectos BPIN |
| Cumplimiento de un contrato (matriz obligación × informe) | `GET /v1/seguimiento/contratos/{id}/cumplimiento` | Una fila por obligación y documento; el texto de gestión no se publica |
| Usuarios con ayuda por programa (persona/hogar o negocio) | `GET /v1/seguimiento/beneficiarios-por-programa?incluir_sinteticos=1` | Sin el parámetro sólo trae lo real |
| ¿Un usuario puede estar en dos programas? | `GET /v1/seguimiento/programas/pares?programa={id}` | Es un dato para revisar, no una decisión |
| Subsidios frente a contratación (real) | `GET /v1/seguimiento/vistas/subsidios-vs-contratacion` | Por programa en Cali: plata a usuarios vs plata en contratos |
| Subsidios por persona, anonimizado (demo) | `GET /v1/seguimiento/vistas/subsidios-por-persona?incluir_sinteticos=1` | Programas por persona × rango de plata, k ≥ 5 |
| Subsidios por comuna o barrio (demo) | `GET /v1/seguimiento/vistas/subsidios-por-comuna?incluir_sinteticos=1` | Personas, negocios y plata por comuna; para el mapa |
| Personas en dos programas a la vez (demo) | `GET /v1/seguimiento/vistas/combinaciones-programas?incluir_sinteticos=1` | Pares de programas con 5 o más personas en común |
| Línea de tiempo de un programa o contrato | `GET /v1/seguimiento/linea-de-tiempo?programa={id}` (o `contrato=`, `evento=`, `desde=`, `hasta=`) | Firma, inicio y fin, informes con su % de cumplimiento, facturas, giros, ayudas por mes y actos. Las fechas dudosas (antes del sismo o futuras) sólo con `incluir_dudosas=1` |
| Contratos, documentos, alertas, catálogos | `/v1/contratos`, `/v1/contratos/{id}/documentos`, `/v1/alertas`, `/v1/programas` | Ya existían |

### Cómo leer `que_se_puede_seguir`

Texto `eslabón: estado · eslabón: estado · …` con los 11 eslabones en orden
(`anuncio · norma · asignación · presupuesto · compromiso · giro · contrato · ejecución · pagos · entrega · confirmación`).

`asignación` es el acto (resolución, circular o acta ya expedida) que asigna la plata a beneficiarios o a un corte.
`parcial` = sólo se encontró el acto que aprueba la línea; la ficha (`actos_asignacion`) trae cada acto con su documento.

| Estado | Qué significa | Color sugerido |
|---|---|---|
| `sí` | Hay evidencia pública (el enlace está en la ficha) | verde |
| `parcial` | Hay algo, pero no alcanza (p. ej. informe que no reporta actividades, convenio marco sin contrato en Cali) | amarillo |
| `no` | Debería existir y no se encontró publicado | rojo |
| `pendiente` | Depende del canal con el usuario (confirmación por WhatsApp) | gris |
| `no aplica` | No corresponde a ese tipo de apoyo (p. ej. un alivio tributario no tiene contrato) | gris claro tachado |

`pasos_si / pasos_aplican` es el puntaje del programa. `falta` explica cada eslabón que no está en `sí`
(separado por ` | `, cada parte empieza por el nombre del eslabón).

### Territorio

El seguimiento cubre **todo el territorio afectado**: los 16 departamentos con damnificados en el RUD (Valle del Cauca,
Risaralda, Caldas, Antioquia, Quindío, Chocó, Cauca…), no sólo Cali. Cada programa trae `departamento` (uno o varios,
separados por `; `, o `nacional`) y `municipio` cuando se sabe. Para el mapa por municipio: `rud_municipio` (damnificados)
y `cenu_municipio` (unidades productivas). El tablero de la Alcaldía, Hacienda y los puntos de calor sólo existen para Cali.

### Campos que confunden

- `foco`: `reactivacion_negocios` es el núcleo del reto (comerciantes, unidades productivas); `apoyo_hogares` (vivienda,
  arriendo, alimentos) se muestra como contexto y sirve para cruzar duplicidades.
- `origen_datos`: `real_agregado` son los totales de la Alcaldía por canal de pago (MOVii, SuperGIROS); `sintetico` es la
  simulación de la demo. **No se suman.**
- En `real_agregado`, `pagos` cuenta **registros de pago**, no hogares (el apoyo de arriendo se paga en varios giros):
  los 37.427 pagos del tablero corresponden a 16.685 jefes de hogar según el boletín de la Alcaldía del 14 de noviembre.
  `beneficiarios` va vacío porque el tablero no publica personas.
- `relacion` de un contrato con un programa: `ejecuta` (lo ejecuta), `constituye` (crea el vehículo),
  `marco_nacional` y `otro_territorio` (referencias que no suman en Cali), `por_revisar` (el worker lo amarró por
  contratista y entidad; falta confirmarlo).
- Cumplimiento (`resultado`): `realizada_con_evidencia`, `realizada_sin_evidencia`, `generica`, `no_requerida`,
  `no_reporta`, `dudoso`. «% de cumplimiento» = (con evidencia + sin evidencia) / (todas menos `no_requerida`).
- Fondo Milagro: es un patrimonio autónomo de derecho privado; sus contratos y pagos no pasan por SECOP. Por eso sus
  programas se cortan en el eslabón «contrato» y la ficha lo explica.

### Datos de contexto para el dashboard

| Tabla | Para qué | Real o demo |
|---|---|---|
| `rud_municipio` | Damnificados (familias, personas, viviendas destruidas o no habitables) por municipio y fecha: comparar afectados con apoyos | Real (UNGRD) |
| `cenu_municipio` | Unidades productivas por municipio (tipo de puesto, RUT, Cámara, sexo, etnia, sector): el universo de comerciantes | Real (DANE) |
| `agregados_geo` | Puntos de calor de la dispersión del tablero por canal (n ≥ 5): mapa | Real (Alcaldía) |
| `extracciones` | Valor a pagar, periodo u operador leídos de cada documento | Real |
| `sint_beneficiarios`, `sint_unidades`, `sint_ayudas` | Jefe de hogar, vivienda, tamaño del hogar, sexo, etnia; tipo de puesto, RUT, Cámara; operador y giro | Demo |
| `confirmaciones_msg` | Mensajes de WhatsApp de confirmación y cómo los leyó Jev (recibió todo, menos, nada) | Demo |
| `concentracion`, `combinaciones` | Concentración de las ayudas (Gini, top 1 %) y combinaciones de programas | Demo |

Por ahora se consultan en D1 (aún no tienen ruta en `/v1`).

### Qué es real y qué es sintético

| Real | Sintético (sólo demo) |
|---|---|
| Programas, contratos (SECOP II y I), documentos, facturas, cumplimiento, BPIN, Hacienda, giros, totales del tablero | Personas (`beneficiarios`), negocios (`unidades_productivas`), ayudas individuales, confirmaciones por WhatsApp, posibles duplicados |

Lo sintético va marcado con `sintetico = 1` y la fuente `sintetico_p12`. Las vistas públicas (`v_publico_ayudas`,
`/public/*`) nunca lo cuentan; sólo sale en `beneficiarios-por-programa?incluir_sinteticos=1` y en las vistas `v_demo_*`.
Ninguna ruta publica datos de una persona: todo usuario sale agregado con al menos 5 personas por celda.
