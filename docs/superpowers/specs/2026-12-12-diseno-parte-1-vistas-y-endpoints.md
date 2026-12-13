# Diseño parte 1 — vistas del portal Verídia, modelo de datos y endpoints

Fecha: 2026-12-12

## Intención

El equipo de diseño entregó el portal Verídia (Figma) y un modelo de datos propuesto. Este documento dice qué necesita cada
vista, a qué tablas ya existentes corresponde cada entidad del modelo propuesto, qué falta en D1 y **qué endpoints** sirven a
cada pantalla, reusando los que ya hay y agregando los que faltan **sin romper la arquitectura**: `/public/*` sin token y
con caché para el portal, `/v1/*` con token para terceros, rutas con scope `interno` para funcionarios.

## Las tres vistas

| Vista | Quién la usa | Pantallas del diseño |
|---|---|---|
| **1. Administración** | Funcionarios de alcaldías y entidades (scope `interno`) | Registro de beneficiarios y negocios, entregas, elegibilidad, consentimiento, reportes de entidad, confirmaciones, auditoría, revisión de alertas |
| **2. Búsqueda específica** | Ciudadanía, comerciante | «Consultar por lugar o programa» (ciudad, comuna, periodo, programa → resumen), consulta ciudadana por WhatsApp (tipo y número de documento, fecha de expedición), buscador de alertas por referencia pública |
| **3. Datos transparentes (veeduría)** | Ciudadanía, periodistas, entes de control | «Ver panorama general»: pestañas por mes, mapa por ciudad, por ciudad reportado / confirmado / auditado, cobertura y por atender, ayudas por comuna y por programa; alertas públicas y su recorrido; impacto (atendidos vs elegibles, duplicidades evitadas, avance mensual); y el **seguimiento de programas** (cadena de 11 eslabones, contratos, cumplimiento, línea de tiempo) |

![Pantallas de escritorio](img/portal-escritorio.jpg)
![Ayudas: consulta específica y panorama general](img/portal-ayudas-panorama.jpg)
![Búsqueda de alertas](img/portal-alertas-busqueda.jpg)

La vista 3 es la que más datos usa y la que no tenía endpoints: hoy `/public` sólo da dos totales.

## El modelo propuesto y sus equivalentes en D1

![Modelo propuesto](img/modelo-propuesto-relaciones.jpg)

| Propuesto | Equivalente en D1 | Qué falta |
|---|---|---|
| CIUDAD | `rud_municipio` (municipio, departamento, DIVIPOLA) y `cenu_municipio` | Nada: la ciudad es el municipio con su código DANE (`divipola`). Se expone como catálogo |
| COMUNA | `beneficiarios.comuna`, `ayudas.comuna`, `unidades_productivas.comuna` (texto) | Catálogo `comunas (ciudad_id, comuna_id, nombre)`: hoy la comuna es un texto libre |
| BENEFICIARIO | `beneficiarios` (`id_protegido` = HMAC del documento; nunca el número en claro) | `tipo_beneficiario` (persona / negocio). `fecha_expedicion` **no se guarda**: sólo se usa para derivar el `id_protegido` al consultar |
| NEGOCIO | `unidades_productivas` (dueño `id_protegido`, comuna, sector, informal, puesto, afectación) | `estado` del negocio |
| ENTIDAD | `entidades` | Nada |
| PROGRAMA | `programas` + `programa_atributos` + `programa_seguimiento` | `descripcion`, `estado` (fechas ya existen) |
| ELEGIBILIDAD | — | Tabla nueva `elegibilidad (id, id_protegido, programa_id, estado, fecha_evaluacion, motivo)`. Hoy el universo sale del RUD (hogares) y del CENU (negocios) |
| AYUDA | `ayudas` (beneficiario, programa, comuna, monto, fecha, estado, fuente, canal, agregada, sintético) | `negocio_id` (opcional), `referencia_origen`. `estado_entrega` = `estado`; `origen_datos` = `fuente` |
| REPORTE (de entidad) | La ayuda misma con `estado = reportada` y `fuente` | `monto_reportado` y `fecha_reporte` cuando la entidad corrige; se modela como `ayudas_movimientos (tipo = reporte)` |
| CONFIRMACIÓN | `confirmaciones` (respuesta todo / menos / nada, monto reportado por el usuario) | Nada (estado = `respuesta`) |
| AUDITORÍA | — | Tabla nueva `auditorias (id, ayuda_id, monto_auditado, fecha_auditoria, resultado, auditor)` |
| COMPATIBILIDAD | `programa_pares` (en qué coinciden) + `programa_atributos.condicion_otros_apoyos` | `resultado_compatibilidad`, `justificacion`, `vigencia`: hoy es un dato, no una decisión. Se agrega como columnas en `programa_pares` cuando la entidad lo decida |
| VERIFICACIÓN | `verificaciones` (contratos) + `verificaciones_objeto` (programas, ayudas, giros) + `posibles_duplicados` | `verificaciones_beneficiario (id, id_protegido, programa_id, resultado, motivo, fecha, bloqueo_validado)` para el cruce antes de entregar |
| ALERTA | `alertas` (contrato o ayuda, tipo, severidad, estado, detalle) | `referencia_publica` (REC-0248), `comuna`, `titulo`, `descripcion_publica`, `estado_entrega` (autorizada / con alerta / bloqueada), `proximo_paso`, `detalle_disponible`, `actualizada` |
| HISTORIAL_ALERTA | — | Tabla nueva `alertas_historial (id, alerta_id, titulo, descripcion_publica, fecha_evento, orden)` |
| CONSENTIMIENTO | — | Tabla nueva `consentimientos (id, id_protegido, autorizado, finalidad, version_politica, fecha)` |

Las cifras del diseño salen así:

| Cifra del diseño | Cálculo |
|---|---|
| Recursos reportados | `sum(ayudas.monto)` de lo que reportan las entidades |
| Recursos confirmados | ayudas con `estado IN ('confirmada','verificada')` |
| Recursos auditados | ayudas con auditoría `resultado = conforme` (hoy: `estado = 'verificada'`) |
| Comerciantes atendidos | beneficiarios distintos con al menos una ayuda (k ≥ 5 por celda) |
| Comerciantes elegibles / que necesitan apoyo | `elegibilidad` con estado elegible; mientras no exista, unidades productivas afectadas (CENU / censo de Cali) |
| Por atender | elegibles − atendidos |
| Cobertura | atendidos / elegibles |
| Duplicidades evitadas / entregas incompatibles | verificaciones con `bloqueo_validado = 1` (hoy: `posibles_duplicados` confirmados y alertas de duplicidad con entrega bloqueada) |

## Endpoints

Regla: el **portal** usa `/public/*` (sin token, sólo agregados con k ≥ 5, lista cerrada de parámetros, caché KV de 5 min);
lo mismo existe en `/v1/*` con token para terceros; lo de funcionarios va con `conTokenInterno()`. Nada devuelve personas.

### Vista 3 — Datos transparentes (veeduría)

| Endpoint | Estado | Pantalla | Responde |
|---|---|---|---|
| `GET /public/indicadores` | existe | Inicio · cifras clave | Totales de ayudas y contratos, por municipio |
| `GET /public/panorama?mes=YYYY-MM` | **nuevo** | Ayudas · panorama general (pestañas por mes) | Por ciudad: atendidos, % del total, reportado, confirmado, auditado, cobertura, por atender; meses disponibles |
| `GET /public/panorama/ciudad/{municipio}?mes=` | **nuevo** | Panel de una ciudad | Ayudas por comuna, ayudas por programa, recursos reportado / confirmado / auditado, cobertura vs elegibles y la confirmación (cuadra / recibió menos / no recibió, con la diferencia en pesos) |
| `GET /public/territorio` | **nuevo** | Inicio · las ayudas en el territorio (barras por ciudad) | Comerciantes atendidos por ciudad y % |
| `GET /public/impacto?ciudad=` | **nuevo** | Impacto | Atendidos vs elegibles, confirmación, entregas incompatibles evitadas, avance mensual, recursos verificados vs reportados |
| `GET /public/alertas` | existe | Alertas · conteos | Conteo por tipo y severidad |
| `GET /public/alertas/buscar?referencia=&ciudad=&comuna=&mes=&programa=&tipo=&estado=` | **nuevo** | Alertas públicas · buscador y tabla | Lista pública: referencia, tipo, ciudad, fecha, estado de entrega, si tiene detalle |
| `GET /public/alertas/{referencia}` | **nuevo** | El recorrido de una alerta | Título, estado, historial público (fecha y descripción), qué sigue |
| `GET /v1/seguimiento/*` | existe | Seguimiento de programas (cadena, contratos, cumplimiento, línea de tiempo, vistas) | Ver `docs/seguimiento-para-el-front.md` |
| `GET /v1/ayudas/agregados`, `/v1/contratos*`, `/v1/alertas` | existe | Para terceros | Igual que antes |

### Vista 2 — Búsqueda específica

| Endpoint | Estado | Pantalla | Responde |
|---|---|---|---|
| `GET /public/catalogos/ciudades` | **nuevo** | Selector de ciudad | Municipios con datos (nombre, DIVIPOLA, departamento) |
| `GET /public/catalogos/comunas?ciudad=` | **nuevo** | Selector de comuna | Comunas con datos en esa ciudad |
| `GET /public/catalogos/programas?ciudad=` | **nuevo** | Selector de programa | Programas públicos (id, nombre, foco) que aplican en esa ciudad |
| `GET /public/catalogos/periodos` | **nuevo** | Selector de periodo | Meses con datos |
| `GET /public/consulta?ciudad=&comuna=&mes=&programa=` | **nuevo** | «Consulta específica» → «Resumen de tu consulta» | Filtros aplicados, recursos confirmados, comerciantes atendidos, por atender, fecha de corte (k ≥ 5; si la celda es menor, `suprimido: true`) |
| `POST /webhook/whatsapp` | existe | Consulta ciudadana «Continuar en WhatsApp» | El comerciante consulta su estado por WhatsApp; el portal sólo abre el chat. La web **no** recibe el número de documento |
| `GET /semaforo/{id_protegido}` | existe (interno) | Estado de una solicitud (lo usa el canal de WhatsApp) | Color y razones, sin montos ni nombres |

### Vista 1 — Administración (scope `interno`)

| Endpoint | Estado | Para qué |
|---|---|---|
| `POST /beneficiarios` | existe | Registrar beneficiario (deriva `id_protegido`; no guarda el documento) |
| `GET /beneficiarios/{id}/estado` | existe | Estado de un beneficiario |
| `POST /entregas` | existe | Registrar una ayuda entregada |
| `POST /import?tipo=` | existe | Carga masiva (entidades, programas, ayudas, contratos) |
| `POST /reportes` | existe | Reporte ciudadano |
| `POST /alertas/contratos/{id}/evaluar` | existe | Evaluar alertas de un contrato |
| `POST /negocios` | **nuevo** | Registrar el negocio (unidad productiva) de un beneficiario |
| `POST /elegibilidad` · `GET /elegibilidad?programa=` | **nuevo** | Evaluar si un beneficiario es elegible para un programa |
| `POST /verificaciones` | **nuevo** | Cruce antes de entregar: compatibilidad entre programas y duplicados; puede dejar `bloqueo_validado` |
| `POST /auditorias` | **nuevo** | Registrar la auditoría de una ayuda (monto auditado, resultado) |
| `POST /consentimientos` | **nuevo** | Guardar el consentimiento de tratamiento de datos (finalidad, versión de la política) |
| `PATCH /alertas/{id}` · `POST /alertas/{id}/historial` | **nuevo** | Revisar una alerta: estado, texto público, próximo paso y eventos del recorrido |
| `GET /seguimiento/estado` · `POST /seguimiento/sincronizar` | existe | Workers de SECOP |

## Decisiones

- **Portal sin token, terceros con token:** las vistas 2 y 3 llaman a `/public/*`; cada ruta nueva lleva `soloParametros(...)`
  con su lista cerrada y `kvCache(300)`, como las dos que ya existen. Sus equivalentes con más detalle quedan en `/v1`.
- **k ≥ 5 en todo lo que cuenta personas:** cualquier celda (ciudad × comuna × programa × mes) con menos de 5 beneficiarios
  se devuelve como `suprimido: true` y sin cifras.
- **Lo sintético no se mezcla:** las rutas públicas leen las vistas `v_publico_*`, que excluyen `sintetico = 1`. Para la demo
  se agrega `?demo=1`, que lee sólo las filas con `sintetico = 1` y marca la respuesta `"origen_datos": "sinteticos"`
  (sin él, `"reales"`). Los datos sintéticos cubren Cali (p12) y Pereira, Manizales y Armenia (p12b), con una cohorte
  de confirmación por ciudad con casos que cuadran (recibió todo) y que no (recibió menos, no recibió, no es la persona).
- **La consulta ciudadana no viaja por la web:** documento y fecha de expedición se piden en WhatsApp (el webhook ya existe).
  La web sólo abre el chat; así el número nunca pasa por el portal ni queda en logs.
- **Referencia pública de alertas:** `REC-` + número correlativo, sin datos de la persona; el detalle sólo se publica si
  `detalle_disponible = 1`.
- **Mes como corte acumulado:** `mes=2026-10` es todo lo entregado hasta octubre, así la cobertura de cada pestaña es
  comparable con los elegibles.
- **Tablas nuevas en una migración aparte (0007):** `comunas`, `elegibilidad`, `auditorias`, `verificaciones_beneficiario`,
  `alertas_historial`, `consentimientos`, y columnas nuevas en `alertas`, `ayudas`, `unidades_productivas`, `programas`.

## Pendiente (decisión del usuario)

- Universo de «comerciantes elegibles» mientras no haya elegibilidad registrada: CENU (unidades productivas por municipio)
  o el censo de afectación económica de cada ciudad.
- Si el diseño muestra sólo Cali, Pereira y Manizales (las del reto) o todos los municipios afectados.
