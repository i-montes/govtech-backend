# Entregas reales desde los informes de contratos locales (p16)

## Problema

Fuera de Cali, la API no tenía ninguna cifra real de entrega: personas atendidas y plata entregada por ciudad. La UNGRD y el Fondo Milagro no publican en SECOP los contratos de sus apoyos. `p02` ya busca esos contratos: la UNGRD no tiene ninguno y el Fondo Milagro tiene uno, por $0. Lo que sí está publicado son los documentos de ejecución de los contratos de alcaldías y gobernaciones que entregan apoyos.

## Decisión

Solo apoyos locales, con lo que reportan los operadores en sus informes. El código encuentra las cifras y Jev decide qué representa cada una; nada se genera.

1. **Documentos:** informes técnicos, de supervisión y del contratista, actas de cierre y liquidación, órdenes de pago y cuentas de cobro de los contratos con `canaliza_apoyos = 1` de entidades territoriales (74 documentos de 60 contratos).
2. **Candidatos:** cada cifra del texto completo que tenga cerca una palabra de entrega o de beneficiarios, con ±220 caracteres de contexto. Se descartan porcentajes, años y números de documento.
3. **Jev**, en una sola llamada por cifra:
   - Pregunta de tipo Choice: ¿qué representa la cifra? Opciones: `beneficiarios_atendidos` (total que ya recibió el apoyo de este contrato; no cuenta atención en salud ni rescate), `monto_entregado` (total ya pagado a beneficiarios; no al contratista), `pago_individual` (una fila de un listado), `afectados_o_inscritos`, `previsto` u `otro`.
   - Pregunta de tipo Noul: ¿es un acumulado?
4. **Por contrato:** se toma la cifra más alta con probabilidad ≥ 0.7 (≥ 0.95 si las hay). Un acumulado solo crece, así que la más alta es la más reciente. Es un piso: lo que el operador dijo que entregó.
5. **Salida:**
   - `entregas_contrato`, solo local: lo que reporta cada contrato, también cuando solo hay plata y no número de personas. Sirve para las validaciones.
   - Una ayuda agregada real por contrato con número de beneficiarios: `es_agregada = 1`, `fuente = 'secop'`, `fuente_id = 'secop_informes'`, `estado = 'reportada'`, `estado_fuente = 'informe_operador'` y el documento en `referencia_origen`. El municipio y el DIVIPOLA salen del contrato, por nombre y departamento.
   - No se suma un contrato cuyo programa ya tiene una ayuda agregada real de otra fuente en la misma ciudad (el tablero de Cali).

Los fragmentos de texto solo quedan en la base local; nunca se exportan.

## Resultado (13 dic 2026)

| Contrato | Municipio | Beneficiarios | Plata | Verificación |
|---|---|---|---|---|
| CO1.PCCNTR.9858777 | Manizales | 1.598 | $570.486.000 | 1.598 × $357.000 |
| CO1.PCCNTR.9809806 | Manizales | 1.230 | $439.110.000 | 1.230 × $357.000 |
| CO1.PCCNTR.9857841 (comerciantes) | Manizales | 321 | $114.597.000 | 321 × $357.000 |
| CO1.PCCNTR.9915421 | Pereira | — | $1.402.000.000 | Solo plata: queda para validar, no como ayuda |

En subsidios mensuales (arriendo), el número cuenta subsidios pagados y puede repetir hogar de un mes a otro.

## Pendiente (fuera de este cambio)

- En modo real, `confirmado` de Cali suma el estado «CONFIRMADA» del tablero, que es una confirmación del operador y no del beneficiario.
- `elegibles` usa los registrados (10) en vez de los damnificados del RUD.
- Un agente que lea fuentes validadas en internet (alcaldías, UNGRD) y alerte discrepancias contra `entregas_contrato`.
