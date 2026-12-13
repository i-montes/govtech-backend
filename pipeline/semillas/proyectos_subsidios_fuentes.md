# proyectos_subsidios.csv: fuentes y método

Este archivo explica cómo se armó `proyectos_subsidios.csv`, con corte al 12/12/2026. El CSV tiene 112 filas:

- **35 programas o subsidios.** Salen de prensa, normas, contratos y tableros.
- **77 proyectos de inversión.** Cada uno se identifica por su BPIN o por el código BP del banco local de Cali.

Lo que no se encontró se dejó en blanco. Cuando un dato tiene salvedades, se explica en `notas` y `bpin_fuente`.

## 1. Cómo se encontraron los BPIN

1. **Documentos SECOP ya descargados.** El texto está en `datos/texto/<id_documento>.txt`. Además, se bajaron unos 140 documentos más (fichas, CDP y RP) a una carpeta temporal y se extrajo su texto con PyMuPDF; no se modificó `datos/`.
   - Cali usa dos códigos. El **BP** es el código del banco local (por ejemplo `BP-26005456`). El **BPIN** es el código nacional de 13 dígitos (por ejemplo `2024760010207`).
   - La **ficha EBI** de Cali los relaciona. Su texto trae: `DEF. PROYECTO (ID Banco local "BP"): BP-xxxxxxxx` y `DEF. PROYECTO (ID Banco nacional "BPIN"): 2024760010xxx`.
   - Los **CDP y RP** imputan el gasto al elemento PEP `BP-xxxxxxxx/1/01/01/NN` y dicen de qué fondo sale. Por ejemplo, `RB.ImpAlPúEMCALIOtCo` es el Impuesto de Alumbrado Público EMCALI, que es la renta reorientada al PAE.
   - Otras entidades (Gobernación del Valle, Caldas, municipios) escriben el BPIN directamente en sus documentos técnicos o certificados. El PDF "Firmado" del contrato en SECOP II trae una tabla `Código BPIN … 2026 Validado`.
2. **Dataset SECOP II "BPIN por Proceso"** (`d9na-abhe`), en `https://www.datos.gov.co/resource/d9na-abhe.json`. Tiene los campos `id_contracto`, `codigo_bpin`, `anno_bpin` y `validacion_bpin`.
   - Consulta usada: `?$where=id_contracto in ('CO1.PCCNTR.x',...)`, en lotes de 80.
   - De los 976 contratos de la base, **608 tienen BPIN validado**. Hay 34 BPIN distintos.
3. **Códigos BP que solo aparecen en el tablero de rentas reorientadas** (`datos/crudos/cali/rentas-reorientadas.json`):
   - Se buscaron en SECOP II (`jbjy-vk9h`) los contratos de la Alcaldía de Cali (`nit_entidad='890399011'`) cuyo `objeto_del_contrato like '%<BP>%'`.
   - Después se tomó el BPIN mayoritario de esos contratos en `d9na-abhe`. `bpin_fuente` dice "N de M contratos".
   - Los BP-26005490 (MIO) y BP-26005595 se asignaron por **coincidencia exacta de nombre** con el BPIN del DNP; están marcados así.
   - Los BP-26005308 y BP-26005414 (UAEPA) quedaron **sin BPIN**.

## 2. MapaInversiones (DNP): acceso que funcionó

### a) Página pública del proyecto
`https://mapainversiones.dnp.gov.co/Home/FichaProyectosMenu?Id=<BPIN>`

Es el valor de la columna `mapainversiones_url`. La página es una cáscara HTML; los datos se cargan con jQuery `getJSON` contra un proxy.

### b) API JSON detrás de la ficha (sin autenticación)
La página define `fichasApiURL = "/ApiProxy/Get?"`. El proxy añade el token del lado del servidor, así que basta un GET normal. No hace falta Referer ni cookie; en las pruebas respondió también con el User-Agent por defecto de curl.

```
GET https://mapainversiones.dnp.gov.co/ApiProxy/Get?FichasProyectosDG?bpin=<BPIN>
```

Este endpoint devuelve los campos `Bpin`, `NombreProyecto`, `ObjetivoGeneral`, `HorizonteProyecto`, `SectorProyecto`, `EstadoProyecto`, `SubEstadoProyecto`, `EntidadResponsable`, `EntidadEjecutora`, `ValorTotalProyecto`, `ValorVigenteProyecto`, `ValorObligacionProyecto`, `ValorPagoProyecto`, `AvanceFisico`, `AvanceFinanciero`, `ProgramaPresupuestal`, `TipoProyecto` (Territorial/…), `CantidadBeneficiarios`, `FechaCorte` y `FechaActualizacion`. Si el BPIN no existe, responde `null`.

Otros endpoints del mismo proxy. Todos llevan el prefijo `https://mapainversiones.dnp.gov.co/ApiProxy/Get?` y se leyeron de `/Scripts/fichas/*.js`:

| Endpoint | Qué devuelve |
|---|---|
| `FichasProyectosDGEB?bpin=` | Ubicaciones |
| `FichasProyectosLocalizacion?bpin=` | Localización |
| `FichasProyectosEntidadesFinanciadoras?bpin=` | Entidades financiadoras. Devolvió `[]` para todos los proyectos territoriales consultados. |
| `FichasProyectosProductos?bpin=` | Productos |
| `FichasProyectosActividades?bpin=` | Actividades con `ValorSolicitado` y `ValorInicial` |
| `FichasProyectosPoliticas?bpin=` | Políticas transversales |
| `FichasProyectosResSupInt/GetMivFichaProyectosResponsablesSupervisorInterventorContratos?Bpin=<BPIN>&TipoRol=Contratista` | Lista de contratos asociados (también acepta `Supervisor` e `Interventor`) |
| `Proyectos/FichasProyectosAuditoresCiudadanos?Bpin=` | Auditores ciudadanos |

Tres endpoints exigen captcha y por eso no se usaron: `FichasProyectosDGFEBI` (sin captcha solo responde "Disponible"), `Ficha/fichaActualizacion` y `mga/sheet/<BPIN>`.

**Ejemplo en Python:**
```python
import json, urllib.request
u = "https://mapainversiones.dnp.gov.co/ApiProxy/Get?FichasProyectosDG?bpin=2024760010207"
d = json.load(urllib.request.urlopen(urllib.request.Request(u, headers={"User-Agent": "Mozilla/5.0"})))
```

### c) Datos abiertos del DNP en datos.gov.co (mismos datos que MapaInversiones, consultables en lote)
Se usa el formato `https://www.datos.gov.co/resource/<id>.json?$where=bpin in ('…','…')&$limit=50000`. Las cifras de `cf9k-55fw` coincidieron exactamente con las de `FichasProyectosDG`.

| Dataset | Para qué se usó |
|---|---|
| `cf9k-55fw` DNP-proyectos_datos_basicos | Nombre, estado, valor total, vigente, obligado y pagado |
| `v4ap-cvae` DNP-EjecucionFinancieraProy | **Fuente de financiación por vigencia**: `tiporecursofuentefinanciacion`, `fuentedefinanciaci_n`, `entidadfuentefinanciacion`, `vigencia`, `valorvigente`, `valorcomprometido`, `valorobligado`, `valorpagado`. De aquí sale `mi_fuente_recursos`. |
| `7mxf-bp6x` DNP-SeguimientoProyecto | Avance físico y financiero |
| `uwns-mbwd` DNP-ProyectosContratos | Contratos por BPIN |
| `xikz-44ja` / `u3qu-swda` | Localización / ejecución por Divipola |
| `epzv-8ck4` | Entidad ejecutora |
| `a86w-fh92` SECOP II - Solicitudes CDPs | `bpin_codigo` por CDP (no se usó a fondo) |
| `4f7r-epif` / `d9mu-h6ar` CUIPO | Ejecución y programación de gastos territoriales con `bpin` (no se usó; sirve para cruzar fuentes) |

Para buscar datasets: `https://api.us.socrata.com/api/catalog/v1?domains=www.datos.gov.co&q=bpin`.

**Resultado:** los 75 BPIN distintos encontrados aparecen en MapaInversiones (79 filas del CSV tienen datos MI). Ninguno faltó.

## 3. Columnas MI del CSV

- `mi_valor_total` = `ValorTotalProyecto`. Es el valor plurianual de todo el proyecto, **no** la parte asignada al sismo.
- `mi_valor_ejecutado` = `ValorPagoProyecto`, el pagado acumulado. En `mi_estado` van además el obligado, el vigente y el porcentaje de avance.
- `mi_fuente_recursos` = suma de `valorvigente` por tipo y fuente en `v4ap-cvae` (todas las vigencias), más el vigente y el pagado de 2026.
- `mi_estado` = `EstadoProyecto / SubEstadoProyecto` y la fecha de corte de los datos.

## 4. Limitaciones

- **El BPIN no aísla el dinero del sismo.** En Cali, el gasto del PAE se cargó como actividades nuevas dentro de proyectos plurianuales ya existentes. Por ejemplo, BP-26005456 / BPIN 2024760010207 suma $22.114 M de "PAE Calamidad" a un proyecto de manejo de desastres. MapaInversiones solo publica el total del proyecto y no la actividad. Para aislar lo del sismo hay que usar la ficha EBI (elemento PEP), el CDP/RP o el tablero de rentas reorientadas (columna `monto` y `notas`).
- **Lista de contratos de MapaInversiones incompleta.** Para 2024760010207 muestra 54 contratos, de los cuales solo 10 son de 2026 ($373 M). En SECOP II (`d9na-abhe`), en cambio, hay 306 contratos del sismo validados con ese BPIN, por unos $30.500 M; entre ellos están el convenio con el PMA ($7.270 M) y las demoliciones. Para seguir los contratos conviene SECOP II, no MapaInversiones.
- **Subestado poco informativo.** Todos los proyectos territoriales aparecen como "En Ejecución / Sin recursos para la vigencia actual", aunque tienen pagos en 2026.
- **Entidades financiadoras vacías.** `FichasProyectosEntidadesFinanciadoras` devuelve `[]` para los proyectos territoriales; la fuente de recursos hay que tomarla de `v4ap-cvae`.
- **Subsidios sin BPIN.** Los subsidios de arriendo de la UNGRD/FNGRD (pagados por MOVI y SuperGIROS en Cali), los parafiscales (cajas, FOVIS, FOSFEC), las líneas de Bancóldex/FNG, los alivios tributarios y las donaciones privadas no tienen BPIN. No es posible rastrearlos en MapaInversiones.
- **Fondo Milagro y Decreto 1412.** No se identificó un BPIN del PGN para el Fondo Milagro ni para la adición del Decreto 1412. Se puede volver a buscar en `f85n-h38d` (DNP-DNH_SIIF) o en `cf9k-55fw` filtrando por `entidadresponsable`.
- **Mapeos BP→BPIN de menor confianza.** Los que se hicieron por contratos mayoritarios o por nombre (ver `bpin_fuente`) no son certificaciones. Los de mayor confianza vienen de la ficha EBI o de la validación SECOP del contrato.
- **Relación con el sismo no demostrada en 14 BPIN.** Varios BPIN de municipios del Valle y de la Gobernación (subsidios de acueducto en Toro, La Unión, Dosquebradas y El Cerrito; proyectos agropecuarios; víctimas) están en la base solo por el criterio de búsqueda. Ninguno de sus contratos menciona el sismo, y la nota "ATENCIÓN" lo indica.
- **Cifras del tablero de Cali.** Los montos de MOVI y SuperGIROS son "estimaciones calculadas con criterios uniformes" según el propio tablero (corte 1/10/2026). La hoja de rentas reorientadas aclara que el cruce PAE–Hacienda es "correspondencia temática", no una certificación.
- **Programas tomados de prensa.** Los programas que vienen de prensa (sección nacional, Pereira, Manizales, Quindío) no se verificaron contra la norma original salvo donde se cita el PDF oficial. Las contradicciones entre fuentes se anotan en `notas`.
