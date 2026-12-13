# Seguimiento de apoyos — diseño

Fecha: 2026-12-12

## Intención

Que Verídia responda, por cada programa de apoyo tras el sismo del 10 de agosto de 2026, **hasta dónde se puede seguir
la plata** con información pública: anuncio → norma → presupuesto (BPIN) → compromiso (RP de Hacienda) → giro de la
Nación → contrato → ejecución → pagos → entrega → confirmación del usuario, y **por qué falta** cada eslabón que no se
puede seguir. Hoy D1 tiene contratos y ayudas sueltos; no sabe qué contrato ejecuta qué programa, si un contrato entrega
apoyos o es contratación general de la emergencia, ni si sus informes reportan lo que el contrato obliga.

Ese trabajo ya existe como pipeline del piloto de Cali (Python, local). Este cambio lo trae al repositorio, carga su
histórico en D1 y lo mantiene al día con workers diarios.

## Metas

- **Histórico:** traer el pipeline (`pipeline/`) y un exportador a D1 que carga, con prioridad sobre lo que haya, todo lo
  acumulado desde el sismo: programas y su cadena, contratos de SECOP II y SECOP I, documentos, facturas, cumplimiento por
  obligación, proyectos BPIN, ejecución de Hacienda, flujos de la plata, medidas M1–M18 y alertas.
- **Al día:** workers diarios que traen de SECOP contratos, documentos y facturas nuevos; deciden si un contrato nuevo
  entrega apoyos y a qué programa va (o si es una línea nueva), y actualizan los conteos de cada programa.
- **API:** `/v1/seguimiento/*` con la cadena de cada programa, su ficha (contratos y BPIN), el cumplimiento por obligación
  de un contrato, los pares de programas (¿una misma persona o negocio puede estar en los dos?) y usuarios con ayuda por
  programa.
- **Demo del lado del usuario:** personas, negocios, ayudas, confirmaciones y posibles duplicados sintéticos, marcados,
  para que el dashboard muestre el recorrido completo sin datos reales.
- **Guía para el front:** diagramas, endpoints y cómo leer cada campo.

## No metas (por ahora)

- Recalcular en el worker la cadena completa de un programa: la arma el pipeline (p15). El worker sólo cuenta contratos,
  documentos, facturas y plata, y marca `actualizado_por_worker_en`.
- Leer los PDF en el worker (cumplimiento por obligación, OCR): sigue en el pipeline.
- Decidir si dos programas son compatibles: se publica en qué coinciden y qué dice cada norma, no un veredicto.
- Desplegar ni crear recursos de Cloudflare: el cron y el secreto quedan declarados; desplegar es un paso manual.

## Anti-metas

- Publicar datos de personas. Las personas del piloto son sintéticas; ni así salen una por una por `/v1`.
- Mezclar lo sintético con lo real en lo público: `v_publico_ayudas` y `/public/*` nunca cuentan filas sintéticas.
- Guardar cédulas de contratistas personas naturales o el texto de gestión de los informes (puede nombrar a terceros).
- Que un programa aparezca «sin contrato» por no buscar: el seguimiento distingue «no existe», «no se publica» (p. ej.
  el Fondo Milagro, patrimonio autónomo de derecho privado) y «no aplica».

## Restricciones

- Las del repositorio: CLI `cf`, bindings en `cloudflare.config.ts`, bun, Drizzle, mensajes en español, rutas probadas
  con `hono batch`, sin `bun run dev`.
- La migración nueva sólo agrega (tablas, columnas, vistas); no recrea tablas existentes.
- k ≥ 5 en toda celda de usuarios.
- Jev (TypeSafe) es el único modelo para clasificar: mismas preguntas y umbral (0,7) que el pipeline, para que lo del
  worker y lo del histórico se puedan comparar.
- SECOP publica sus datos abiertos una vez al día.

## Enfoques considerados

1. **Reescribir el pipeline en TypeScript dentro del worker** — descartado: lectura de PDF, OCR y lotes largos no caben
   en un worker, y duplicaría meses de reglas ya probadas.
2. **Cargar el histórico por `POST /import`** — descartado: la ruta tiene tope de 500 filas, sólo cubre 4 tablas y no
   conoce las tablas de seguimiento.
3. **Histórico en local + exportador SQL + workers diarios (elegido):** el pipeline sigue siendo la fuente de la cadena
   completa; `pipeline/exportar_d1.py` escribe upserts (`ON CONFLICT DO UPDATE`, nunca REPLACE, que borraría filas
   referenciadas) en `datos/d1/reales` y `datos/d1/sinteticos`; los workers mantienen al día lo que cambia en SECOP.
4. **Cron cada 30 minutos** — descartado: SECOP actualiza una vez al día. Un cron diario a las 5:00 a. m. de Colombia
   (`0 10 * * *`) que revisa todos los contratos en una pasada.

## Decisiones

- **Esquema (migración 0004):** `contrato_alcance`, `contrato_programa` (`ejecuta`, `constituye`, `marco_nacional`,
  `otro_territorio`, `por_revisar`), `programa_seguimiento`, `programa_atributos`, `programa_pares`, `proyectos`,
  `contrato_proyecto`, `presupuesto_hacienda`, `obligaciones_contrato`, `actividades_informe`, `flujos`,
  `verificaciones_objeto` (medidas sobre programas, ayudas y giros; las de contratos siguen en `verificaciones`),
  `sync_estado` y `sync_bitacora`. Columnas nuevas en `contratos`, `ayudas.canal` (el operador de pago es el canal, no el
  programa) y `sintetico` en `beneficiarios`, `unidades_productivas` y `ayudas`.
- **Contexto real (también en la 0004):** `agregados_geo` (puntos de calor del tablero por canal, n ≥ 5), `rud_municipio`
  (damnificados del RUD por municipio y fecha), `cenu_municipio` (censo económico del DANE), `extracciones` (campos leídos
  de los documentos, sin el trozo de texto) y `otros_contratos` (para la medida M9, sin cédulas de personas naturales).
- **Demo (también en la 0004):** `sint_beneficiarios`, `sint_unidades`, `sint_ayudas` (atributos de la simulación),
  `confirmaciones_msg` (mensajes de WhatsApp sintéticos leídos por Jev), `combinaciones`, `concentracion` y
  `concentracion_detalle`.
- **Vistas:** `v_publico_ayudas` excluye lo sintético; `v_demo_ayudas_sinteticas`, `v_demo_usuarios` (persona o negocio)
  y `v_beneficiarios_por_programa` (real agregado y sintético en filas separadas, k ≥ 5).
- **Clasificación de un contrato nuevo (worker):** reglas (prestación de servicios con persona natural; beneficios a
  funcionarios) → mismo programa (mismo proceso → `ejecuta`; mismo contratista NIT y misma entidad → `por_revisar`) →
  Jev (alcance y programa en una sola llamada; «ninguno» abre una línea `linea_<contrato>`). Sin llave de Jev, el
  contrato queda `dudoso` para el pipeline.
- **Documentos nuevos:** clasificados por nombre con la tabla de reglas de p03, en el mismo orden.
- **Prioridad de los datos:** el histórico del pipeline gana en el upsert; las alertas del pipeline usan ids desde
  1.000.000 para no pisar las que crea Verídia.
- **Secreto nuevo:** `TYPESAFE_API_KEY` (vacío en local).
- **Rutas internas:** `POST /seguimiento/sincronizar` y `GET /seguimiento/estado` (scope `interno`).

## Pendiente (decisión del usuario)

- Plan de Workers: una corrida diaria hace ~100 subpeticiones (SECOP + Jev); el plan gratuito permite 50.
- Si `por_revisar` debe confirmarse a mano o con una segunda pregunta a Jev.
- Resuelto: el eslabón **«asignación»** (entre norma y presupuesto, 11 eslabones en total; migración 0005) busca con p11c,
  en los documentos de los contratos, el acto que asigna la plata a beneficiarios o a un corte. Hoy ningún programa lo
  tiene publicado; cinco tienen sólo el acto que aprueba la línea (`parcial`).
- Resuelto para la demo: los vínculos `por_revisar` los decide una segunda pregunta a Jev; nada queda por decidir a mano.
