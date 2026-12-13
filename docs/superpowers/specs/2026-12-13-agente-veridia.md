# Agente Verídia, contratos individuales y alertas públicas automáticas

Fecha: 2026-12-13 · Rama: `feat/agente-veridia` (sobre `feat/entregas-informes`, PR #7)

## Problema

1. **Las cifras agregadas reales salen de una sola fuente por ciudad**: el tablero de Cali y los informes
   SECOP (p16). Nadie las contrasta con lo que las alcaldías publican en sus sitios oficiales.
2. **El buscador público de alertas (parte 1) devuelve 0 en real y en demo.** En prod hay 3.672 alertas, todas
   de contratos y ninguna con `referencia_publica`, porque solo se publicaban a mano (`PATCH /alertas/:id`).
   El front de la parte 1 armó ejemplos locales para tapar el hueco.
3. **La parte 2 no devuelve contratos individuales**: `/public/transparencia/contratos` solo trae
   inventario, alcance y programas.

## Decisiones

### 1. Agente Verídia (tarea `veridia` del worker, después de contratos, documentos y facturas)

- Por cada ciudad con datos (Cali, Pereira, Manizales y Armenia) hace **una** llamada a Claude
  (`claude-opus-5-5`) con `web_search` y `web_fetch` **restringidos a dominios oficiales validados**
  (alcaldía de la ciudad, UNGRD, Gobernación y Presidencia/ministerios de `.gov.co`) y una herramienta
  propia estricta `reportar_cifras`.
- Reglas para escoger el **dato más claro** de cada programa e indicador (beneficiarios atendidos y plata
  entregada), en este orden:
  1. fuente oficial (alcaldía o entidad que entrega) antes que prensa o redes;
  2. cifra de **ejecución** (entregado, pagado, girado, atendido), nunca lo anunciado, presupuestado o inscrito;
  3. con fecha de corte explícita, y la más reciente;
  4. acumulada para el programa y la ciudad, no la de un día o una comuna;
  5. con la cita textual corta y la URL exacta donde aparece.
  Si no hay una cifra que cumpla, el agente no reporta nada para ese programa.
- El resultado se guarda en la tabla nueva `cifras_oficiales` (una fila por ciudad, programa e indicador,
  con la fuente, la URL, la cita, la fecha del dato y cuándo se revisó). No lleva datos de personas.
- **Nuestra cifra, regla fija**: primero el agregado que reportó la entidad o el operador (ayudas agregadas
  reales). Si un programa no tiene agregado, la suma de nuestros registros individuales (personas distintas,
  con k ≥ 5). Cada modo va por su lado: real con real, sintético (demo) con sintético; nunca se mezclan. Una
  alerta salida de registros sintéticos es de demo y no lleva comuna.
- **Contraste** en código, no en el modelo: compara la cifra oficial con lo que reportamos (los reportes que
  el agente dice que miden lo mismo, en la misma unidad). Dos reglas:
  - **misma medida**: si difieren más del 20 % hay alerta (media; alta si pasa del 50 %), salvo que la oficial sea
    mayor y más reciente (las cifras acumuladas crecen) o venga de la misma fuente que nuestro reporte;
  - **partes contra todo**: los reportes que son una parte de la cifra oficial (p. ej. el informe de un operador
    dentro del total del programa) no pueden sumarla en más de un 20 % si el total oficial es del mismo corte o
    posterior.
  Tipos: `discrepancia_beneficiarios` y `discrepancia_monto`.
- El código descarta toda cifra cuyo dominio no esté en la lista o cuya URL no aparezca en lo que el agente buscó
  o leyó. Al modelo no se le mandan nombres de personas (se excluyen las líneas de SECOP I).
- La alerta lleva `alertado_por = 'veridia'`, `fuente_nombre`, `fuente_url`, `fuente_fecha`, y se **publica**
  sola (`referencia_publica`, `titulo` «Alertado por Verídia: …», `descripcion_publica` con las dos cifras y
  la fuente, `estado_entrega = 'con_alerta'`). Es sobre cifras agregadas, sin datos de personas.
  Va con `ayuda_id` de la ayuda agregada (para que la parte 1 la encuentre en modo real) y con
  `contrato_id` cuando la ayuda viene de un informe de contrato (`inf_{contrato}`).
- La parte 2 cuenta las alertas de Verídia junto con las de contratos
  (`ayuda_id IS NULL OR alertado_por = 'veridia'`).
- Para que no cueste de más, una ciudad revisada hace menos de 7 días no se vuelve a revisar (la ruta
  manual `?tarea=veridia` respeta lo mismo). Sin `ANTHROPIC_API_KEY` la tarea no hace nada y lo deja en la
  bitácora.
- Opción de respaldo del servidor (`server-side-fallback-2026-07-01`, `fallbacks: "default"`): si el modelo
  rechaza la petición, el API la reintenta en otro modelo dentro de la misma llamada.

### 2. Alertas públicas automáticas en la demo

- Regla R11 sin cambios: **las alertas de ayudas reales individuales nunca se publican**.
- En la demo todo es sintético, así que el cron diario de la demo (05:05 UTC) y la tarea `alertas_demo`
  crean y publican alertas para las ayudas **sintéticas** cuya última confirmación dice `nada` o `menos`
  (tipos `confirmacion_nada` y `confirmacion_menos`, como `evaluarAyuda`), con ciudad, comuna, programa,
  título, descripción, estado de la entrega y próximo paso. Es idempotente.

### 3. Contratos individuales (parte 2)

- `GET /public/transparencia/contratos/lista?departamento&ciudad&alcance&programa&con_alertas&pagina&por_pagina`
  (por página ≤ 50): id, entidad, objeto, contratista (si es persona natural sale «Persona natural»), modalidad,
  valor, pagado, fechas, estado, alcance, programas, alertas abiertas y enlace SECOP.
- `GET /public/transparencia/contratos/:id`: lo mismo más las alertas del contrato (tipo, severidad, estado,
  detalle, `alertado_por` y fuente).
- `GET /public/transparencia/cifras-oficiales?ciudad`: lo que encontró Verídia junto a lo reportado.

## Cambios de datos

Migración 0012: `alertas` + `alertado_por`, `fuente_nombre`, `fuente_url`, `fuente_fecha`; tabla
`cifras_oficiales`. Secreto nuevo `ANTHROPIC_API_KEY` (validado en `scripts/desplegar.ts`).

## Pruebas

Unitarias del contraste, de la lectura de la respuesta del agente (cliente simulado), de las alertas de la
demo y de las rutas nuevas; pruebas HTTP de las rutas nuevas; una corrida real del agente contra el API con
la llave del `.env` (sin imprimirla).

## Pedidos del front 2 (`docs/transparency-backend.md`)

- **DIVIPOLA en `territorios`:** tabla `divipola` con la lista oficial del DANE (datos.gov.co `gdxc-w37w`, 1.122 filas), creada y llenada en la migración 0013.
  - El nombre de SECOP se compara sin tildes, mayúsculas ni espacios, con alias solo para nombres verificados.
  - Si no coincide, `null`.
- **`territorio`:**
  - `fecha_corte` propia y `municipios` (total por municipio, k ≥ 5);
  - `divipola` en cada fila;
  - `metricas`: qué mide cada cifra y cómo se agrega.
- **`ruta-del-dinero?programa=`:** cada etapa con `evidencia_publicada`, `evidencias_total` y hasta 10 `evidencias` (URL, fecha y tipo de fecha).
  - Salen de documentos de SECOP por categoría, actos de asignación, el proyecto BPIN, las fuentes de Hacienda y del giro, y las fuentes de las entregas.
  - Nunca se enlazan contratos de personas naturales ni documentos personales.
- **Comunas de Pereira y Manizales:** no es del backend (faltan geometrías verificadas). Los códigos de comuna ya son numéricos y sin ceros.
