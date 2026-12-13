import { sql } from 'drizzle-orm'
import {
  check,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  sqliteView,
  text,
  uniqueIndex
} from 'drizzle-orm/sqlite-core'

// ------------------------------------------------------------ catálogos

export const fuentes = sqliteTable(
  'fuentes',
  {
    id: text('id').primaryKey(),
    nombre: text('nombre').notNull(),
    tipo: text('tipo').notNull(),
    url: text('url'),
    fechaCorte: text('fecha_corte'),
    descargadaEn: text('descargada_en'),
    sha256: text('sha256')
  },
  (t) => [
    check(
      'fuentes_tipo_check',
      sql`${t.tipo} IN ('api','csv','secop','resolucion','web','formulario','whatsapp')`
    )
  ]
)

export const entidades = sqliteTable(
  'entidades',
  {
    id: text('id').primaryKey(),
    nombre: text('nombre').notNull(),
    tipo: text('tipo').notNull(),
    nit: text('nit'),
    municipio: text('municipio'),
    departamento: text('departamento'),
    orden: text('orden')
  },
  (t) => [
    check(
      'entidades_tipo_check',
      sql`${t.tipo} IN ('alcaldia','gobernacion','nacion','privado','operador_pago','camara_comercio','otro_publico')`
    )
  ]
)

export const programas = sqliteTable('programas', {
  id: text('id').primaryKey(),
  nombre: text('nombre').notNull(),
  entidadId: text('entidad_id').references(() => entidades.id),
  operadorId: text('operador_id').references(() => entidades.id),
  municipio: text('municipio'),
  tipoApoyo: text('tipo_apoyo'),
  poblacion: text('poblacion'),
  incluyeInformales: integer('incluye_informales'),
  montoAnunciado: real('monto_anunciado'),
  norma: text('norma'),
  fechaInicio: text('fecha_inicio'),
  fechaFin: text('fecha_fin'),
  fuenteId: text('fuente_id').references(() => fuentes.id),
  urlReferencia: text('url_referencia'),
  // Diseño parte 1: texto para el portal y estado (activo, cerrado, suspendido)
  descripcion: text('descripcion'),
  estado: text('estado')
})

// ------------------------------------------------------------ personas (sin PII en claro)

export const beneficiarios = sqliteTable(
  'beneficiarios',
  {
    idProtegido: text('id_protegido').primaryKey(),
    nombreNormalizado: text('nombre_normalizado'),
    municipio: text('municipio').notNull(),
    comuna: text('comuna'),
    telefonoHash: text('telefono_hash'),
    // AES-GCM con TELEFONO_CLAVE: sólo para enviarle avisos por WhatsApp (nunca sale por la API)
    telefonoCifrado: text('telefono_cifrado'),
    // HMAC de `fexp:<id_protegido>:<AAAA-MM-DD>`: con el documento, confirma que quien consulta por WhatsApp es la persona
    fechaExpedicionHash: text('fecha_expedicion_hash'),
    // persona o negocio (Diseño parte 1)
    tipoBeneficiario: text('tipo_beneficiario'),
    // Bienvenida por WhatsApp al inscribirse con teléfono (services/bienvenida.ts): pendiente → enviada u omitida.
    // NULL = inscrito antes de la bienvenida o sin teléfono: no se le envía.
    bienvenidaEstado: text('bienvenida_estado'),
    bienvenidaEn: text('bienvenida_en'),
    bienvenidaIntentos: integer('bienvenida_intentos').notNull().default(0),
    creadoEn: text('creado_en').default(sql`CURRENT_TIMESTAMP`),
    // 1 = dato sintético del piloto (pipeline p12): nunca sale por las vistas públicas
    sintetico: integer('sintetico').notNull().default(0)
  },
  // Candidatos a duplicado: mismo municipio o mismo teléfono, sin recorrer la tabla.
  (t) => [
    index('ix_benef_municipio').on(t.municipio),
    index('ix_benef_telefono').on(t.telefonoHash)
  ]
)

export const unidadesProductivas = sqliteTable('unidades_productivas', {
  id: text('id').primaryKey(),
  idProtegido: text('id_protegido').references(() => beneficiarios.idProtegido),
  municipio: text('municipio').notNull(),
  comuna: text('comuna'),
  sector: text('sector'),
  esInformal: integer('es_informal'),
  tipoPuesto: text('tipo_puesto'),
  nivelAfectacion: text('nivel_afectacion'),
  fuenteId: text('fuente_id').references(() => fuentes.id),
  sintetico: integer('sintetico').notNull().default(0),
  // activo, cerrado, reubicado (Diseño parte 1)
  estado: text('estado')
})

export const posiblesDuplicados = sqliteTable(
  'posibles_duplicados',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    idProtegidoA: text('id_protegido_a')
      .notNull()
      .references(() => beneficiarios.idProtegido),
    idProtegidoB: text('id_protegido_b')
      .notNull()
      .references(() => beneficiarios.idProtegido),
    metodo: text('metodo').notNull(),
    score: real('score'),
    estado: text('estado').default('pendiente')
  },
  (t) => [
    check(
      'posibles_duplicados_estado_check',
      sql`${t.estado} IN ('pendiente','confirmado','descartado')`
    ),
    // Un par se guarda una sola vez, ordenado (a < b); el par invertido se descarta al insertar.
    uniqueIndex('ux_dup_par').on(t.idProtegidoA, t.idProtegidoB),
    index('ix_dup_b').on(t.idProtegidoB)
  ]
)

// ------------------------------------------------------------ apoyos

export const ayudas = sqliteTable(
  'ayudas',
  {
    id: text('id').primaryKey(),
    idProtegido: text('id_protegido').references(() => beneficiarios.idProtegido),
    entidadId: text('entidad_id')
      .notNull()
      .references(() => entidades.id),
    programaId: text('programa_id').references(() => programas.id),
    monto: real('monto'),
    tipo: text('tipo'),
    fecha: text('fecha'),
    fuente: text('fuente').notNull(),
    fuenteId: text('fuente_id').references(() => fuentes.id),
    estado: text('estado').notNull().default('reportada'),
    estadoFuente: text('estado_fuente'),
    municipio: text('municipio'),
    // El nombre del municipio no basta: hay homónimos (Armenia, Quindío 63001 y Armenia, Antioquia 05059).
    // divipola es el código DANE de 5 dígitos; departamento, su nombre tal como lo publica la fuente.
    departamento: text('departamento'),
    divipola: text('divipola'),
    comuna: text('comuna'),
    esAgregada: integer('es_agregada').notNull().default(0),
    nBeneficiarios: integer('n_beneficiarios'),
    // operador que entrega la plata (MOVII, SUPERGIROS…): es el canal, no el programa
    canal: text('canal'),
    sintetico: integer('sintetico').notNull().default(0),
    // Diseño parte 1: el negocio que recibe el apoyo y la referencia del reporte de la entidad
    negocioId: text('negocio_id'),
    referenciaOrigen: text('referencia_origen')
  },
  (t) => [
    check(
      'ayudas_fuente_check',
      sql`${t.fuente} IN ('resolucion','csv','api','secop','agregado','whatsapp')`
    ),
    check(
      'ayudas_estado_check',
      sql`${t.estado} IN ('reportada','confirmada','verificada','en_disputa')`
    ),
    index('ix_ayuda_programa').on(t.programaId),
    index('ix_ayuda_beneficiario').on(t.idProtegido)
  ]
)

export const confirmaciones = sqliteTable(
  'confirmaciones',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    ayudaId: text('ayuda_id')
      .notNull()
      .references(() => ayudas.id),
    canal: text('canal').notNull(),
    respuesta: text('respuesta').notNull(),
    montoReportado: real('monto_reportado'),
    fecha: text('fecha').notNull()
  },
  (t) => [
    check('confirmaciones_canal_check', sql`${t.canal} IN ('whatsapp','sms','ivr','web','presencial')`),
    check('confirmaciones_respuesta_check', sql`${t.respuesta} IN ('todo','menos','nada')`),
    index('ix_confirmacion_ayuda').on(t.ayudaId)
  ]
)

// ------------------------------------------------------------ contratación (SECOP II)

export const contratos = sqliteTable('contratos', {
  idContrato: text('id_contrato').primaryKey(),
  referencia: text('referencia'),
  proceso: text('proceso'),
  entidadId: text('entidad_id').references(() => entidades.id),
  programaId: text('programa_id').references(() => programas.id),
  contratista: text('contratista'),
  documentoContratista: text('documento_contratista'),
  tipoContrato: text('tipo_contrato'),
  modalidad: text('modalidad'),
  objeto: text('objeto'),
  valor: real('valor'),
  valorFacturado: real('valor_facturado'),
  valorPagado: real('valor_pagado'),
  fechaFirma: text('fecha_firma'),
  fechaInicio: text('fecha_inicio'),
  fechaFin: text('fecha_fin'),
  estado: text('estado'),
  municipio: text('municipio'),
  departamento: text('departamento'),
  urlProceso: text('url_proceso'),
  origen: text('origen').notNull(),
  valorTablero: real('valor_tablero'),
  fuenteId: text('fuente_id').references(() => fuentes.id),
  // seguimiento de apoyos (pipeline histórico y workers)
  justificacionModalidad: text('justificacion_modalidad'),
  canalizaApoyos: integer('canaliza_apoyos'),
  operadorMencionado: text('operador_mencionado'),
  bpin: text('bpin'),
  actualizadoEn: text('actualizado_en'),
  documentosRevisadosEn: text('documentos_revisados_en'),
  pagosRevisadosEn: text('pagos_revisados_en')
})

export const pagos = sqliteTable(
  'pagos',
  {
    contratoId: text('contrato_id')
      .notNull()
      .references(() => contratos.idContrato),
    idPago: text('id_pago').notNull(),
    numeroFactura: text('numero_factura'),
    fechaFactura: text('fecha_factura'),
    valorTotal: real('valor_total'),
    valorAPagar: real('valor_a_pagar'),
    estado: text('estado'),
    pagoConfirmado: integer('pago_confirmado'),
    fechaEstimadaPago: text('fecha_estimada_pago')
  },
  (t) => [primaryKey({ columns: [t.contratoId, t.idPago] })]
)

export const documentos = sqliteTable(
  'documentos',
  {
    idDocumento: text('id_documento').primaryKey(),
    contratoId: text('contrato_id').references(() => contratos.idContrato),
    proceso: text('proceso'),
    nombreArchivo: text('nombre_archivo'),
    extension: text('extension'),
    tamano: integer('tamano'),
    fechaCarga: text('fecha_carga'),
    url: text('url'),
    etapa: text('etapa'),
    categoria: text('categoria'),
    periodo: text('periodo'),
    cuota: integer('cuota'),
    confianza: real('confianza'),
    metodoClasificacion: text('metodo_clasificacion'),
    // llave del objeto en R2 (antes ruta local)
    rutaLocal: text('ruta_local'),
    sha256: text('sha256'),
    paginas: integer('paginas'),
    tieneTexto: integer('tiene_texto'),
    resumenTexto: text('resumen_texto')
  },
  (t) => [
    index('ix_doc_contrato').on(t.contratoId),
    index('ix_doc_categoria').on(t.categoria)
  ]
)

export const verificaciones = sqliteTable(
  'verificaciones',
  {
    contratoId: text('contrato_id')
      .notNull()
      .references(() => contratos.idContrato),
    regla: text('regla').notNull(),
    resultado: text('resultado').notNull(),
    esperado: text('esperado'),
    observado: text('observado'),
    detalle: text('detalle'),
    calculadoEn: text('calculado_en').default(sql`CURRENT_TIMESTAMP`)
  },
  (t) => [
    primaryKey({ columns: [t.contratoId, t.regla] }),
    check(
      'verificaciones_resultado_check',
      sql`${t.resultado} IN ('cumple','no_cumple','sin_info','no_aplica')`
    )
  ]
)

// ------------------------------------------------------------ alertas

export const alertas = sqliteTable(
  'alertas',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    ayudaId: text('ayuda_id').references(() => ayudas.id),
    contratoId: text('contrato_id').references(() => contratos.idContrato),
    tipo: text('tipo').notNull(),
    severidad: text('severidad').notNull().default('media'),
    estado: text('estado').notNull().default('abierta'),
    detalle: text('detalle'),
    creada: text('creada').default(sql`CURRENT_TIMESTAMP`),
    // Diseño parte 1: lo que se publica de la alerta. Sólo sale por /public si tiene referencia_publica.
    referenciaPublica: text('referencia_publica'),
    municipio: text('municipio'),
    comuna: text('comuna'),
    programaId: text('programa_id'),
    titulo: text('titulo'),
    descripcionPublica: text('descripcion_publica'),
    // autorizada, con_alerta, bloqueada
    estadoEntrega: text('estado_entrega'),
    proximoPaso: text('proximo_paso'),
    detalleDisponible: integer('detalle_disponible').notNull().default(0),
    actualizada: text('actualizada'),
    // Quién la levantó cuando no es una regla de contrato: 'veridia' es el agente que contrasta con fuentes
    // oficiales. La fuente (nombre, URL exacta y fecha del dato) es pública: sale con la alerta.
    alertadoPor: text('alertado_por'),
    fuenteNombre: text('fuente_nombre'),
    fuenteUrl: text('fuente_url'),
    fuenteFecha: text('fuente_fecha')
  },
  (t) => [
    check('alertas_severidad_check', sql`${t.severidad} IN ('baja','media','alta')`),
    check(
      'alertas_estado_check',
      sql`${t.estado} IN ('abierta','en_revision','resuelta','descartada')`
    ),
    check('alertas_referencia_check', sql`${t.ayudaId} IS NOT NULL OR ${t.contratoId} IS NOT NULL`),
    index('ix_alerta_contrato').on(t.contratoId),
    index('ix_alerta_ayuda').on(t.ayudaId),
    uniqueIndex('ux_alerta_referencia').on(t.referenciaPublica)
  ]
)

/**
 * Lo que el agente Verídia encontró en fuentes oficiales: una fila por ciudad, programa e indicador (la `clave`).
 * Sólo cifras agregadas publicadas por entidades, con la cita y la URL de donde salen.
 */
export const cifrasOficiales = sqliteTable(
  'cifras_oficiales',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    clave: text('clave').notNull(),
    municipio: text('municipio').notNull(),
    divipola: text('divipola'),
    programaId: text('programa_id').references(() => programas.id),
    programaNombre: text('programa_nombre').notNull(),
    indicador: text('indicador').notNull(),
    valor: real('valor').notNull(),
    fechaDato: text('fecha_dato'),
    fuenteNombre: text('fuente_nombre').notNull(),
    fuenteUrl: text('fuente_url').notNull(),
    cita: text('cita').notNull(),
    revisadaEn: text('revisada_en').notNull(),
    modelo: text('modelo')
  },
  (t) => [
    check('cifras_oficiales_indicador_check', sql`${t.indicador} IN ('beneficiarios','monto')`),
    uniqueIndex('ux_cifra_oficial_clave').on(t.clave),
    index('ix_cifra_oficial_municipio').on(t.municipio)
  ]
)

// ------------------------------------------------------------ Diseño parte 1 (portal y administración)

/** Catálogo de comunas por municipio: hasta ahora la comuna sólo era texto en cada fila. */
export const comunas = sqliteTable(
  'comunas',
  {
    municipio: text('municipio').notNull(),
    comuna: text('comuna').notNull(),
    nombre: text('nombre')
  },
  (t) => [primaryKey({ columns: [t.municipio, t.comuna] })]
)

/** Si un beneficiario es elegible para un programa (lo registra la entidad). */
export const elegibilidad = sqliteTable(
  'elegibilidad',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    idProtegido: text('id_protegido')
      .notNull()
      .references(() => beneficiarios.idProtegido),
    programaId: text('programa_id')
      .notNull()
      .references(() => programas.id),
    estado: text('estado').notNull(),
    motivo: text('motivo'),
    fechaEvaluacion: text('fecha_evaluacion').notNull()
  },
  (t) => [
    check('elegibilidad_estado_check', sql`${t.estado} IN ('elegible','no_elegible','pendiente')`),
    uniqueIndex('ux_elegibilidad').on(t.idProtegido, t.programaId)
  ]
)

/** Auditoría de una ayuda: monto auditado y resultado. «Auditado» en el portal = resultado conforme. */
export const auditorias = sqliteTable(
  'auditorias',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    ayudaId: text('ayuda_id')
      .notNull()
      .references(() => ayudas.id),
    montoAuditado: real('monto_auditado'),
    resultado: text('resultado').notNull(),
    auditor: text('auditor'),
    fechaAuditoria: text('fecha_auditoria').notNull()
  },
  (t) => [
    check('auditorias_resultado_check', sql`${t.resultado} IN ('conforme','con_diferencias','no_conforme')`),
    index('ix_auditoria_ayuda').on(t.ayudaId)
  ]
)

/** Cruce antes de entregar: compatibilidad con otros programas y duplicados. `bloqueo_validado = 1`: la entrega se frenó. */
export const verificacionesBeneficiario = sqliteTable(
  'verificaciones_beneficiario',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    idProtegido: text('id_protegido')
      .notNull()
      .references(() => beneficiarios.idProtegido),
    programaId: text('programa_id')
      .notNull()
      .references(() => programas.id),
    resultado: text('resultado').notNull(),
    motivo: text('motivo'),
    bloqueoValidado: integer('bloqueo_validado').notNull().default(0),
    fecha: text('fecha').notNull()
  },
  (t) => [
    check(
      'verificaciones_beneficiario_resultado_check',
      sql`${t.resultado} IN ('compatible','incompatible','duplicado','sin_info')`
    ),
    index('ix_verif_benef').on(t.idProtegido)
  ]
)

/** Recorrido público de una alerta: cada evento con su texto para la ciudadanía. */
export const alertasHistorial = sqliteTable(
  'alertas_historial',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    alertaId: integer('alerta_id')
      .notNull()
      .references(() => alertas.id),
    titulo: text('titulo').notNull(),
    descripcionPublica: text('descripcion_publica'),
    fechaEvento: text('fecha_evento').notNull()
  },
  (t) => [index('ix_historial_alerta').on(t.alertaId)]
)

/** Consentimiento de tratamiento de datos (Ley 1581 de 2012). */
export const consentimientos = sqliteTable(
  'consentimientos',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    idProtegido: text('id_protegido')
      .notNull()
      .references(() => beneficiarios.idProtegido),
    autorizado: integer('autorizado').notNull(),
    finalidad: text('finalidad').notNull(),
    versionPolitica: text('version_politica').notNull(),
    fecha: text('fecha').notNull()
  },
  (t) => [index('ix_consentimiento_benef').on(t.idProtegido)]
)

// ------------------------------------------------------------ publicación

export const agregadosGeo = sqliteTable('agregados_geo', {
  programaId: text('programa_id').references(() => programas.id),
  estadoFuente: text('estado_fuente'),
  lat: real('lat'),
  lng: real('lng'),
  n: integer('n'),
  canal: text('canal')
})

// Vistas ya creadas a mano en la migración (k-anonimato >= 5).
export const vPublicoAyudas = sqliteView('v_publico_ayudas', {
  municipio: text('municipio'),
  programa: text('programa'),
  entidad: text('entidad'),
  tipoEntidad: text('tipo_entidad'),
  estado: text('estado'),
  mes: text('mes'),
  beneficiarios: integer('beneficiarios'),
  monto: real('monto')
}).existing()

export const vPublicoContratos = sqliteView('v_publico_contratos', {
  municipio: text('municipio'),
  entidad: text('entidad'),
  tipoEntidad: text('tipo_entidad'),
  tipoContrato: text('tipo_contrato'),
  contratos: integer('contratos'),
  valor: real('valor'),
  pagado: real('pagado'),
  conAlertas: integer('con_alertas')
}).existing()

// ------------------------------------------------------------ seguimiento de apoyos
// Lo llena el pipeline histórico (pipeline/, Python, en local) y lo mantienen al día los workers
// programados (src/workers/): contratos nuevos, su alcance y su programa, documentos y facturas.

/** ¿El contrato entrega apoyos a afectados? (p11b o el worker de contratos). */
export const contratoAlcance = sqliteTable(
  'contrato_alcance',
  {
    contratoId: text('contrato_id')
      .primaryKey()
      .references(() => contratos.idContrato),
    alcance: text('alcance').notNull(),
    probabilidad: real('probabilidad'),
    metodo: text('metodo'),
    programaId: text('programa_id'),
    motivo: text('motivo'),
    actualizadoEn: text('actualizado_en')
  },
  (t) => [
    check(
      'contrato_alcance_alcance_check',
      sql`${t.alcance} IN ('apoyo_afectados_sismo','subsidio_otro','no_entrega_apoyos','dudoso')`
    ),
    index('ix_alcance_alcance').on(t.alcance)
  ]
)

/** Qué contrato ejecuta qué programa (un contrato puede servir a varios). */
export const contratoPrograma = sqliteTable(
  'contrato_programa',
  {
    contratoId: text('contrato_id')
      .notNull()
      .references(() => contratos.idContrato),
    programaId: text('programa_id')
      .notNull()
      .references(() => programas.id),
    relacion: text('relacion').notNull(),
    fuente: text('fuente'),
    evidencia: text('evidencia'),
    actualizadoEn: text('actualizado_en')
  },
  (t) => [
    primaryKey({ columns: [t.contratoId, t.programaId] }),
    check(
      'contrato_programa_relacion_check',
      sql`${t.relacion} IN ('ejecuta','constituye','marco_nacional','otro_territorio','por_revisar')`
    ),
    index('ix_cp_programa').on(t.programaId)
  ]
)

/** Hasta dónde se puede seguir cada programa: una fila por programa público (p15). */
export const programaSeguimiento = sqliteTable(
  'programa_seguimiento',
  {
    programaId: text('programa_id')
      .primaryKey()
      .references(() => programas.id),
    origen: text('origen'),
    foco: text('foco'),
    focoRegla: text('foco_regla'),
    enCali: integer('en_cali'),
    // territorio afectado: departamento(s) separados por «; » o «nacional», y municipio(s) si se saben
    departamento: text('departamento'),
    municipio: text('municipio'),
    unidadBeneficiaria: text('unidad_beneficiaria'),
    operador: text('operador'),
    giradoNacion: real('girado_nacion'),
    nContratos: integer('n_contratos'),
    nContratosMarco: integer('n_contratos_marco'),
    valorContratos: real('valor_contratos'),
    pagadoSecop: real('pagado_secop'),
    nFacturas: integer('n_facturas'),
    nDocs: integer('n_docs'),
    nDocsEjecucion: integer('n_docs_ejecucion'),
    beneficiariosEnDocs: real('beneficiarios_en_docs'),
    dispersadoReportado: real('dispersado_reportado'),
    pagosReportados: integer('pagos_reportados'),
    brechaSinSoporte: real('brecha_sin_soporte'),
    bpin: text('bpin'),
    miValorEjecutado: real('mi_valor_ejecutado'),
    haciendaAsignado: real('hacienda_asignado'),
    haciendaComprometido: real('hacienda_comprometido'),
    haciendaPagado: real('hacienda_pagado'),
    haciendaDetalle: text('hacienda_detalle'),
    alertasAbiertas: integer('alertas_abiertas'),
    medidasNoCumple: text('medidas_no_cumple'),
    // «paso: estado» por cada eslabón (anuncio, norma, asignación … confirmación: 11)
    queSePuedeSeguir: text('que_se_puede_seguir'),
    pasosSi: integer('pasos_si'),
    pasosAplican: integer('pasos_aplican'),
    falta: text('falta'),
    entregaDetalle: text('entrega_detalle'),
    fuenteUrl: text('fuente_url'),
    // la cadena completa la recalcula el pipeline; los workers solo actualizan los conteos
    calculadoEn: text('calculado_en'),
    actualizadoPorWorkerEn: text('actualizado_por_worker_en')
  },
  (t) => [
    check(
      'programa_seguimiento_foco_check',
      sql`${t.foco} IS NULL OR ${t.foco} IN ('reactivacion_negocios','apoyo_hogares','otro')`
    )
  ]
)

/** Atributos de cada programa (p11): unidad beneficiaria, monto por beneficiario y lo que dice frente a
 * otros apoyos. La condición es un dato leído del anuncio o la norma, no una decisión de compatibilidad. */
export const programaAtributos = sqliteTable('programa_atributos', {
  programaId: text('programa_id')
    .primaryKey()
    .references(() => programas.id),
  tipoApoyoCat: text('tipo_apoyo_cat'),
  poblacionEtiquetas: text('poblacion_etiquetas'),
  unidadBeneficiaria: text('unidad_beneficiaria'),
  unidadProb: real('unidad_prob'),
  montoPorBeneficiario: real('monto_por_beneficiario'),
  montoPorBeneficiarioNota: text('monto_por_beneficiario_nota'),
  territorios: text('territorios'),
  nombraCali: integer('nombra_cali'),
  bpin: text('bpin'),
  normaVerificacion: text('norma_verificacion'),
  // exclusion | condicion | no_menciona | dudoso
  condicionOtrosApoyos: text('condicion_otros_apoyos'),
  condicionProb: real('condicion_prob'),
  condicionProbabilidades: text('condicion_probabilidades'),
  descripcionEvaluada: text('descripcion_evaluada'),
  modelo: text('modelo'),
  actualizadoEn: text('actualizado_en')
})

/** Pares de programas: en qué coinciden (unidad, territorio, tipo de apoyo, población, entidad, operador)
 * y si alguno menciona una condición frente a otros apoyos. Sirve para ver si una misma persona o
 * negocio puede estar en los dos; no decide si es compatible. */
export const programaPares = sqliteTable(
  'programa_pares',
  {
    programaA: text('programa_a')
      .notNull()
      .references(() => programas.id),
    programaB: text('programa_b')
      .notNull()
      .references(() => programas.id),
    mismaUnidad: integer('misma_unidad'),
    unidadComun: text('unidad_comun'),
    mismoMunicipio: integer('mismo_municipio'),
    municipioComun: text('municipio_comun'),
    territorioSolapa: integer('territorio_solapa'),
    territorioComun: text('territorio_comun'),
    mismoTipoApoyo: integer('mismo_tipo_apoyo'),
    tipoApoyoComun: text('tipo_apoyo_comun'),
    mismaPoblacion: integer('misma_poblacion'),
    poblacionComun: text('poblacion_comun'),
    mismaEntidad: integer('misma_entidad'),
    entidadComun: text('entidad_comun'),
    mismoOperador: integer('mismo_operador'),
    operadorComun: text('operador_comun'),
    nCoincidencias: integer('n_coincidencias'),
    algunoMencionaCondicion: integer('alguno_menciona_condicion')
  },
  (t) => [primaryKey({ columns: [t.programaA, t.programaB] }), index('ix_pares_b').on(t.programaB)]
)

/** Actos que citan los documentos de los contratos de cada programa y qué hacen (p11c, Jev):
 * asigna_a_beneficiarios (resolución, circular o acta ya expedida que asigna el apoyo), describe_procedimiento,
 * aprueba_linea u otro_acto. Con ellos se arma el eslabón «asignación». */
export const actosAsignacion = sqliteTable(
  'actos_asignacion',
  {
    programaId: text('programa_id')
      .notNull()
      .references(() => programas.id),
    n: integer('n').notNull(),
    documentoId: text('documento_id'),
    contratoId: text('contrato_id'),
    acto: text('acto'),
    pasaje: text('pasaje'),
    tipo: text('tipo'),
    probabilidad: real('probabilidad'),
    metodo: text('metodo'),
    // fecha del acto (de su número o del pasaje), para la línea de tiempo
    fechaActo: text('fecha_acto')
  },
  (t) => [primaryKey({ columns: [t.programaId, t.n] }), index('ix_actos_tipo').on(t.tipo)]
)

/** Proyectos de inversión (BPIN) con su avance según MapaInversiones (DNP). */
export const proyectos = sqliteTable(
  'proyectos',
  {
    id: text('id').primaryKey(),
    bpin: text('bpin'),
    nombre: text('nombre'),
    entidad: text('entidad'),
    municipio: text('municipio'),
    tipoApoyo: text('tipo_apoyo'),
    bpinFuente: text('bpin_fuente'),
    miValorTotal: real('mi_valor_total'),
    miValorEjecutado: real('mi_valor_ejecutado'),
    miFuenteRecursos: text('mi_fuente_recursos'),
    miEstado: text('mi_estado'),
    miUrl: text('mi_url'),
    fuenteUrl: text('fuente_url'),
    notas: text('notas')
  },
  (t) => [index('ix_proyecto_bpin').on(t.bpin)]
)

export const contratoProyecto = sqliteTable(
  'contrato_proyecto',
  {
    contratoId: text('contrato_id')
      .notNull()
      .references(() => contratos.idContrato),
    bpin: text('bpin').notNull(),
    fuente: text('fuente')
  },
  (t) => [primaryKey({ columns: [t.contratoId, t.bpin] })]
)

/** Ejecución de las rentas reorientadas por proyecto (hoja de Hacienda del tablero de Cali). */
export const presupuestoHacienda = sqliteTable('presupuesto_hacienda', {
  filaHacienda: text('fila_hacienda').primaryKey(),
  idPae: text('id_pae'),
  bp: text('bp'),
  bpin: text('bpin'),
  organismo: text('organismo'),
  concepto: text('concepto'),
  criterio: text('criterio'),
  asignado: real('asignado'),
  rp: real('rp'),
  pagos: real('pagos'),
  agrupado: integer('agrupado'),
  tabla: text('tabla'),
  corte: text('corte'),
  fuenteId: text('fuente_id').references(() => fuentes.id)
})

/** Obligaciones de los contratos que ejecutan apoyos, sacadas del texto del contrato (p09b). */
export const obligacionesContrato = sqliteTable(
  'obligaciones_contrato',
  {
    contratoId: text('contrato_id')
      .notNull()
      .references(() => contratos.idContrato),
    n: integer('n').notNull(),
    texto: text('texto'),
    documentoFuente: text('documento_fuente'),
    probabilidad: real('probabilidad'),
    metodo: text('metodo')
  },
  (t) => [primaryKey({ columns: [t.contratoId, t.n] })]
)

/** Cumplimiento por obligación en cada informe de ejecución (p09 y p09b). */
export const actividadesInforme = sqliteTable(
  'actividades_informe',
  {
    idDocumento: text('id_documento').notNull(),
    contratoId: text('contrato_id').references(() => contratos.idContrato),
    n: integer('n').notNull(),
    obligacion: text('obligacion'),
    gestion: text('gestion'),
    evidencia: text('evidencia'),
    segmentacion: text('segmentacion'),
    resultado: text('resultado'),
    probabilidad: real('probabilidad'),
    metodo: text('metodo')
  },
  (t) => [
    primaryKey({ columns: [t.idDocumento, t.n] }),
    index('ix_actividad_contrato').on(t.contratoId)
  ]
)

/** Tramos de la plata: planeado → asignado → contratado → girado → pagado → recibido (p07). */
export const flujos = sqliteTable(
  'flujos',
  {
    id: integer('id').primaryKey(),
    origenId: text('origen_id'),
    origenNombre: text('origen_nombre'),
    origenTipo: text('origen_tipo'),
    destinoId: text('destino_id'),
    destinoNombre: text('destino_nombre'),
    destinoTipo: text('destino_tipo'),
    etapa: text('etapa'),
    tipo: text('tipo'),
    monto: real('monto'),
    nBeneficiarios: integer('n_beneficiarios'),
    fecha: text('fecha'),
    evidenciaTipo: text('evidencia_tipo'),
    evidenciaId: text('evidencia_id'),
    confianza: real('confianza')
  },
  (t) => [index('ix_flujo_etapa').on(t.etapa)]
)

/** Medidas sobre programas, ayudas agregadas y giros (las de contratos van en `verificaciones`). */
export const verificacionesObjeto = sqliteTable(
  'verificaciones_objeto',
  {
    objetoTipo: text('objeto_tipo').notNull(),
    objetoId: text('objeto_id').notNull(),
    regla: text('regla').notNull(),
    resultado: text('resultado').notNull(),
    esperado: text('esperado'),
    observado: text('observado'),
    detalle: text('detalle'),
    calculadoEn: text('calculado_en')
  },
  (t) => [
    primaryKey({ columns: [t.objetoTipo, t.objetoId, t.regla] }),
    check('verificaciones_objeto_tipo_check', sql`${t.objetoTipo} IN ('programa','ayuda','giro')`),
    check(
      'verificaciones_objeto_resultado_check',
      sql`${t.resultado} IN ('cumple','no_cumple','sin_info','no_aplica')`
    )
  ]
)

/** Marcas de agua y bitácora de los workers de sincronización. */
export const syncEstado = sqliteTable('sync_estado', {
  clave: text('clave').primaryKey(),
  valor: text('valor'),
  actualizadoEn: text('actualizado_en')
})

export const syncBitacora = sqliteTable(
  'sync_bitacora',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    tarea: text('tarea').notNull(),
    inicio: text('inicio').notNull(),
    fin: text('fin'),
    nuevos: integer('nuevos'),
    actualizados: integer('actualizados'),
    errores: integer('errores'),
    detalle: text('detalle')
  },
  (t) => [index('ix_bitacora_tarea').on(t.tarea)]
)

// ------------------------------------------------------------ datos de contexto y demo del pipeline (p05, p08, p12–p14)

/** Los 1.122 municipios y áreas no municipalizadas del país con su código DIVIPOLA (DANE, datos.gov.co `gdxc-w37w`).
 * Lo llena la migración 0013; sirve para dar el código de los municipios que llegan por nombre (SECOP). */
export const divipola = sqliteTable('divipola', {
  codigo: text('codigo').primaryKey(),
  codDepartamento: text('cod_departamento').notNull(),
  departamento: text('departamento').notNull(),
  municipio: text('municipio').notNull(),
  tipo: text('tipo').notNull()
})

/** Registro Único de Damnificados (UNGRD) por municipio y fecha de corte, con población DANE (p08). Real. */
export const rudMunicipio = sqliteTable(
  'rud_municipio',
  {
    divipola: text('divipola'),
    departamento: text('departamento').notNull(),
    municipio: text('municipio').notNull(),
    fechaCorte: text('fecha_corte').notNull(),
    familias: integer('familias'),
    personas: integer('personas'),
    vivDestruidas: integer('viv_destruidas'),
    vivAveriadas: integer('viv_averiadas'),
    vivHabitables: integer('viv_habitables'),
    vivNohabitables: integer('viv_nohabitables'),
    poblacion2026: integer('poblacion_2026'),
    tasaPct: real('tasa_pct')
  },
  (t) => [primaryKey({ columns: [t.departamento, t.municipio, t.fechaCorte] })]
)

/** Censo económico (CENU, DANE) por municipio: unidades productivas por tipo de puesto, RUT, Cámara, sexo, etnia y sector (p08). Real. */
export const cenuMunicipio = sqliteTable('cenu_municipio', {
  divipola: text('divipola').primaryKey(),
  unidades: integer('unidades'),
  fijo: integer('fijo'),
  semifijo: integer('semifijo'),
  vivienda: integer('vivienda'),
  movil: integer('movil'),
  conDatoRut: integer('con_dato_rut'),
  sinRut: integer('sin_rut'),
  conDatoCamara: integer('con_dato_camara'),
  sinCamara: integer('sin_camara'),
  conDatoSexo: integer('con_dato_sexo'),
  mujeres: integer('mujeres'),
  conDatoEtnia: integer('con_dato_etnia'),
  afro: integer('afro'),
  indigena: integer('indigena'),
  propietario60Mas: integer('propietario_60_mas'),
  comercio: integer('comercio'),
  servicios: integer('servicios'),
  industria: integer('industria')
})

/** Campos leídos de los documentos (valor a pagar, periodo, operador…) por reglas o Jev (p05). Real; sin el trozo de texto. */
export const extracciones = sqliteTable(
  'extracciones',
  {
    idDocumento: text('id_documento').notNull(),
    campo: text('campo').notNull(),
    valorNum: real('valor_num'),
    valorTxt: text('valor_txt'),
    metodo: text('metodo')
  },
  (t) => [primaryKey({ columns: [t.idDocumento, t.campo] })]
)

/** Otros contratos vigentes de los mismos contratistas, para la medida M9 (p02). Real; sin cédulas de personas naturales. */
export const otrosContratos = sqliteTable('otros_contratos', {
  idContrato: text('id_contrato').primaryKey(),
  documentoContratista: text('documento_contratista'),
  entidad: text('entidad'),
  tipoContrato: text('tipo_contrato'),
  valor: real('valor'),
  fechaInicio: text('fecha_inicio'),
  fechaFin: text('fecha_fin'),
  objeto: text('objeto')
})

/** Combinaciones de programas entre usuarios: observado vs esperado (p14). Sale de la demo sintética. */
export const combinaciones = sqliteTable(
  'combinaciones',
  {
    tipo: text('tipo').notNull(),
    clave: text('clave').notNull(),
    programaA: text('programa_a'),
    programaB: text('programa_b'),
    k: integer('k'),
    nA: integer('n_a'),
    nB: integer('n_b'),
    universo: integer('universo'),
    n: integer('n'),
    esperado: real('esperado'),
    lift: real('lift'),
    rareza: real('rareza'),
    sentido: text('sentido'),
    monto: real('monto'),
    pctMonto: real('pct_monto'),
    pctBeneficiarios: real('pct_beneficiarios'),
    suprimido: integer('suprimido')
  },
  (t) => [primaryKey({ columns: [t.tipo, t.clave] })]
)

/** Concentración de las ayudas (Gini, top 1/5/10 %, HHI) por corte y unidad (p14). Sale de la demo sintética. */
export const concentracion = sqliteTable(
  'concentracion',
  {
    corte: text('corte').notNull(),
    unidad: text('unidad').notNull(),
    n: integer('n'),
    unidades: integer('unidades'),
    montoTotal: real('monto_total'),
    gini: real('gini'),
    top1Pct: real('top1_pct'),
    top5Pct: real('top5_pct'),
    top10Pct: real('top10_pct'),
    nTop1: integer('n_top1'),
    nTop5: integer('n_top5'),
    nTop10: integer('n_top10'),
    hhi: real('hhi'),
    nota: text('nota')
  },
  (t) => [primaryKey({ columns: [t.corte, t.unidad] })]
)

/** Detalle de la concentración por dimensión (p14). Sale de la demo sintética. */
export const concentracionDetalle = sqliteTable(
  'concentracion_detalle',
  {
    dimension: text('dimension').notNull(),
    clave: text('clave').notNull(),
    n: integer('n'),
    ayudas: integer('ayudas'),
    monto: real('monto'),
    participacion: real('participacion'),
    montoMedio: real('monto_medio'),
    giniInterno: real('gini_interno')
  },
  (t) => [primaryKey({ columns: [t.dimension, t.clave] })]
)

/** Atributos de las personas sintéticas: jefe de hogar, propietario, condición de la vivienda, tamaño del hogar, sexo y etnia (p12). Demo. */
export const sintBeneficiarios = sqliteTable('sint_beneficiarios', {
  idProtegido: text('id_protegido').primaryKey(),
  idSintetico: text('id_sintetico'),
  esJefeHogar: integer('es_jefe_hogar'),
  esPropietario: integer('es_propietario'),
  condicionVivienda: text('condicion_vivienda'),
  personasHogar: integer('personas_hogar'),
  sexoPropietario: text('sexo_propietario'),
  etniaPropietario: text('etnia_propietario'),
  comunaSupuesta: integer('comuna_supuesta')
})

/** Atributos de los negocios sintéticos: tipo de puesto, RUT, Cámara de Comercio, afectado, pidió capital semilla (p12). Demo. */
export const sintUnidades = sqliteTable('sint_unidades', {
  id: text('id').primaryKey(),
  unitType: integer('unit_type'),
  rut: text('rut'),
  camaraComercio: text('camara_comercio'),
  afectada: integer('afectada'),
  pidioCapitalSemilla: integer('pidio_capital_semilla')
})

/** Atributos de las ayudas sintéticas: operador, número de giro, meses, categoría (p12). Demo. */
export const sintAyudas = sqliteTable('sint_ayudas', {
  ayudaId: text('ayuda_id').primaryKey(),
  sintetico: integer('sintetico'),
  operador: text('operador'),
  nGiro: integer('n_giro'),
  meses: integer('meses'),
  categoria: text('categoria'),
  montoAnunciado: real('monto_anunciado'),
  baseCifra: text('base_cifra')
})

/** Mensajes de WhatsApp sintéticos de confirmación y cómo los leyó Jev (p13). Demo. */
export const confirmacionesMsg = sqliteTable('confirmaciones_msg', {
  id: text('id').primaryKey(),
  ayudaId: text('ayuda_id'),
  confirmacionId: integer('confirmacion_id'),
  texto: text('texto'),
  plantilla: text('plantilla'),
  montoRegistrado: real('monto_registrado'),
  verdadTipo: text('verdad_tipo'),
  verdadMonto: real('verdad_monto'),
  candidatosMonto: text('candidatos_monto'),
  jevTipo: text('jev_tipo'),
  jevTipoProb: real('jev_tipo_prob'),
  jevTipoProbabilidades: text('jev_tipo_probabilidades'),
  tipoFinal: text('tipo_final'),
  jevMontoOpcion: text('jev_monto_opcion'),
  jevMontoProb: real('jev_monto_prob'),
  montoFinal: real('monto_final'),
  aciertoTipo: integer('acierto_tipo'),
  aciertoMonto: integer('acierto_monto'),
  version: text('version'),
  creadoEn: text('creado_en')
})

// ------------------------------------------------------------ API pública

export const apiConsumidores = sqliteTable(
  'api_consumidores',
  {
    id: text('id').primaryKey(),
    nombre: text('nombre').notNull(),
    correo: text('correo').notNull().unique(),
    organizacion: text('organizacion'),
    usoDeclarado: text('uso_declarado'),
    estado: text('estado').notNull().default('pendiente'),
    cuotaDiaria: integer('cuota_diaria'),
    creadoEn: text('creado_en').default(sql`CURRENT_TIMESTAMP`),
    verificadoEn: text('verificado_en')
  },
  (t) => [
    check('api_consumidores_estado_check', sql`${t.estado} IN ('pendiente','activo','suspendido')`)
  ]
)

export const apiVerificaciones = sqliteTable('api_verificaciones', {
  codigoHash: text('codigo_hash').primaryKey(),
  consumidorId: text('consumidor_id')
    .notNull()
    .references(() => apiConsumidores.id),
  expiraEn: text('expira_en').notNull(),
  usadoEn: text('usado_en')
})

export const apiTokens = sqliteTable(
  'api_tokens',
  {
    id: text('id').primaryKey(),
    consumidorId: text('consumidor_id')
      .notNull()
      .references(() => apiConsumidores.id),
    hash: text('hash').notNull(),
    nombre: text('nombre'),
    scopes: text('scopes').notNull().default('["publico"]'),
    creadoEn: text('creado_en').default(sql`CURRENT_TIMESTAMP`),
    ultimoUso: text('ultimo_uso'),
    revocadoEn: text('revocado_en'),
    expiraEn: text('expira_en')
  },
  (t) => [index('ix_api_tokens_consumidor').on(t.consumidorId)]
)

export const reportesCiudadanos = sqliteTable(
  'reportes_ciudadanos',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    canal: text('canal').notNull(),
    municipio: text('municipio'),
    comuna: text('comuna'),
    programaId: text('programa_id').references(() => programas.id),
    ayudaId: text('ayuda_id').references(() => ayudas.id),
    texto: text('texto').notNull(),
    telefonoHash: text('telefono_hash'),
    estado: text('estado').notNull().default('nuevo'),
    creadoEn: text('creado_en').default(sql`CURRENT_TIMESTAMP`)
  },
  (t) => [
    check('reportes_ciudadanos_canal_check', sql`${t.canal} IN ('whatsapp','web','sms')`),
    check(
      'reportes_ciudadanos_estado_check',
      sql`${t.estado} IN ('nuevo','revisado','convertido_alerta','descartado')`
    )
  ]
)

// ------------------------------------------------------------ operador (app de campo)

export const usuarios = sqliteTable(
  'usuarios',
  {
    id: text('id').primaryKey(),
    rol: text('rol').notNull(),
    entidadId: text('entidad_id').references(() => entidades.id),
    nombre: text('nombre').notNull(),
    documentoHash: text('documento_hash').notNull().unique(),
    tipoDocumento: text('tipo_documento').notNull(),
    fechaExpedicionHash: text('fecha_expedicion_hash').notNull(),
    telefono: text('telefono').notNull().unique(),
    /** Correo normalizado (trim + minúsculas) del login del panel; NULL para quien no entra al panel. */
    correo: text('correo'),
    estado: text('estado').notNull().default('activo'),
    bloqueadoHasta: text('bloqueado_hasta'),
    esDemo: integer('es_demo').notNull().default(0),
    creadoEn: text('creado_en').notNull()
  },
  (t) => [
    uniqueIndex('usuarios_correo_uq').on(t.correo).where(sql`${t.correo} IS NOT NULL`),
    check('usuarios_rol_check', sql`${t.rol} IN ('operador','funcionario','veeduria')`),
    check('usuarios_tipo_documento_check', sql`${t.tipoDocumento} IN ('CC','PPT','PA')`),
    check('usuarios_estado_check', sql`${t.estado} IN ('activo','desactivado')`),
    check('usuarios_es_demo_check', sql`${t.esDemo} IN (0,1)`)
  ]
)

export const dispositivos = sqliteTable(
  'dispositivos',
  {
    id: text('id').primaryKey(),
    usuarioId: text('usuario_id')
      .notNull()
      .references(() => usuarios.id),
    huellaHash: text('huella_hash').notNull(),
    estado: text('estado').notNull().default('pendiente'),
    creadoEn: text('creado_en').notNull(),
    aprobadoEn: text('aprobado_en')
  },
  (t) => [
    uniqueIndex('dispositivos_usuario_huella_uq').on(t.usuarioId, t.huellaHash),
    check(
      'dispositivos_estado_check',
      sql`${t.estado} IN ('pendiente','aprobado','rechazado','desactivado')`
    )
  ]
)

export const codigosAcceso = sqliteTable(
  'codigos_acceso',
  {
    id: text('id').primaryKey(),
    usuarioId: text('usuario_id')
      .notNull()
      .references(() => usuarios.id),
    codigoHash: text('codigo_hash').notNull(),
    expiraEn: text('expira_en').notNull(),
    intentos: integer('intentos').notNull().default(0),
    usadoEn: text('usado_en'),
    creadoEn: text('creado_en').notNull(),
    /** Hash de la IP agrupada, para el límite por IP. */
    origen: text('origen')
  },
  (t) => [
    index('codigos_acceso_usuario_creado_idx').on(t.usuarioId, t.creadoEn),
    check('codigos_acceso_intentos_check', sql`${t.intentos} BETWEEN 0 AND 3`)
  ]
)

/**
 * Contador de intentos de una solicitud sin fila vigente en `codigos_acceso` (falsa, pasada del
 * límite, desconocida o real de 24 h o más). Se ancla al emitirse y vence a las 24 h (R7', R10).
 */
export const contadoresSolicitud = sqliteTable(
  'contadores_solicitud',
  {
    id: text('id').primaryKey(),
    intentos: integer('intentos').notNull().default(0),
    expiraEn: text('expira_en').notNull()
  },
  (t) => [check('contadores_solicitud_intentos_check', sql`${t.intentos} BETWEEN 0 AND 3`)]
)

export const sesiones = sqliteTable(
  'sesiones',
  {
    id: text('id').primaryKey(),
    usuarioId: text('usuario_id')
      .notNull()
      .references(() => usuarios.id),
    dispositivoId: text('dispositivo_id')
      .notNull()
      .references(() => dispositivos.id),
    jornadaId: text('jornada_id').references(() => jornadas.id),
    hash: text('hash').notNull(),
    expiraEn: text('expira_en').notNull(),
    revocadaEn: text('revocada_en'),
    creadoEn: text('creado_en').notNull()
  },
  (t) => [index('sesiones_usuario_idx').on(t.usuarioId)]
)

// ------------------------------------------------------------ panel (admin de entidad y veeduría)

export const codigosPanel = sqliteTable(
  'codigos_panel',
  {
    id: text('id').primaryKey(),
    usuarioId: text('usuario_id')
      .notNull()
      .references(() => usuarios.id),
    codigoHash: text('codigo_hash').notNull(),
    expiraEn: text('expira_en').notNull(),
    intentos: integer('intentos').notNull().default(0),
    usadoEn: text('usado_en'),
    creadoEn: text('creado_en').notNull(),
    /** Hash de la IP agrupada. */
    origen: text('origen')
  },
  (t) => [
    index('codigos_panel_usuario_creado_idx').on(t.usuarioId, t.creadoEn),
    check('codigos_panel_intentos_check', sql`${t.intentos} BETWEEN 0 AND 3`)
  ]
)

export const sesionesPanel = sqliteTable(
  'sesiones_panel',
  {
    id: text('id').primaryKey(),
    usuarioId: text('usuario_id')
      .notNull()
      .references(() => usuarios.id),
    hash: text('hash').notNull(),
    expiraEn: text('expira_en').notNull(),
    revocadaEn: text('revocada_en'),
    creadoEn: text('creado_en').notNull()
  },
  (t) => [index('sesiones_panel_usuario_idx').on(t.usuarioId)]
)

export const bitacoraAccesos = sqliteTable(
  'bitacora_accesos',
  {
    id: text('id').primaryKey(),
    /** NULL cuando no hay cuenta. */
    usuarioId: text('usuario_id').references(() => usuarios.id),
    evento: text('evento').notNull(),
    /** hmac de la IP agrupada; nunca sale por la API. */
    origen: text('origen').notNull(),
    creadoEn: text('creado_en').notNull()
  },
  (t) => [
    index('bitacora_accesos_creado_idx').on(t.creadoEn),
    index('bitacora_accesos_usuario_idx').on(t.usuarioId),
    check(
      'bitacora_accesos_evento_check',
      sql`${t.evento} IN ('codigo_solicitado','codigo_fallido','ingreso','bloqueo','cierre')`
    )
  ]
)

export const puntos = sqliteTable('puntos', {
  id: text('id').primaryKey(),
  entidadId: text('entidad_id').references(() => entidades.id),
  nombre: text('nombre').notNull(),
  municipio: text('municipio'),
  comuna: text('comuna')
})

export const tiposApoyo = sqliteTable('tipos_apoyo', {
  id: text('id').primaryKey(),
  nombre: text('nombre').notNull(),
  unidad: text('unidad')
})

export const compatibilidadVersiones = sqliteTable('compatibilidad_versiones', {
  version: integer('version').primaryKey(),
  publicadaEn: text('publicada_en').notNull(),
  huella: text('huella').notNull()
})

export const compatibilidadReglas = sqliteTable(
  'compatibilidad_reglas',
  {
    version: integer('version')
      .notNull()
      .references(() => compatibilidadVersiones.version),
    yaRecibio: text('ya_recibio')
      .notNull()
      .references(() => tiposApoyo.id),
    vaARecibir: text('va_a_recibir')
      .notNull()
      .references(() => tiposApoyo.id),
    resultado: text('resultado').notNull()
  },
  (t) => [
    primaryKey({ columns: [t.version, t.yaRecibio, t.vaARecibir] }),
    check('compatibilidad_reglas_resultado_check', sql`${t.resultado} IN ('compatible','incompatible')`)
  ]
)

export const jornadas = sqliteTable(
  'jornadas',
  {
    id: text('id').primaryKey(),
    puntoId: text('punto_id')
      .notNull()
      .references(() => puntos.id),
    tipoApoyoId: text('tipo_apoyo_id')
      .notNull()
      .references(() => tiposApoyo.id),
    fecha: text('fecha').notNull(),
    horaInicio: text('hora_inicio').notNull(),
    horaFin: text('hora_fin').notNull(),
    cantidadPorPersona: integer('cantidad_por_persona').notNull().default(1),
    cupo: integer('cupo').notNull(),
    topeAmarillos: integer('tope_amarillos').notNull().default(3),
    compatibilidadVersion: integer('compatibilidad_version')
      .notNull()
      .references(() => compatibilidadVersiones.version),
    claveLista: text('clave_lista').notNull(),
    estado: text('estado').notNull().default('programada')
  },
  (t) => [
    index('jornadas_fecha_idx').on(t.fecha),
    check('jornadas_estado_check', sql`${t.estado} IN ('programada','abierta','cerrada')`)
  ]
)

export const jornadaOperadores = sqliteTable(
  'jornada_operadores',
  {
    jornadaId: text('jornada_id')
      .notNull()
      .references(() => jornadas.id),
    usuarioId: text('usuario_id')
      .notNull()
      .references(() => usuarios.id)
  },
  (t) => [primaryKey({ columns: [t.jornadaId, t.usuarioId] })]
)

export const listaJornada = sqliteTable(
  'lista_jornada',
  {
    jornadaId: text('jornada_id')
      .notNull()
      .references(() => jornadas.id),
    clave: text('clave').notNull(),
    idProtegido: text('id_protegido')
      .notNull()
      .references(() => beneficiarios.idProtegido),
    nombreEnmascarado: text('nombre_enmascarado').notNull(),
    documentoEnmascarado: text('documento_enmascarado').notNull(),
    historial: text('historial').notNull().default('[]')
  },
  (t) => [primaryKey({ columns: [t.jornadaId, t.clave] })]
)

export const entregasJornada = sqliteTable(
  'entregas_jornada',
  {
    id: text('id').primaryKey(),
    jornadaId: text('jornada_id')
      .notNull()
      .references(() => jornadas.id),
    usuarioId: text('usuario_id')
      .notNull()
      .references(() => usuarios.id),
    idProtegido: text('id_protegido').notNull(),
    color: text('color').notNull(),
    creadoEn: text('creado_en').notNull()
  },
  (t) => [
    index('entregas_jornada_jornada_idx').on(t.jornadaId),
    check('entregas_jornada_color_check', sql`${t.color} IN ('verde','amarillo')`)
  ]
)

// ------------------------------------------------------------ WhatsApp (Twilio)

/** Cada mensaje enviado por WhatsApp: tipo, plantilla y estado que informa Twilio. Sin teléfono ni texto. */
export const notificaciones = sqliteTable(
  'notificaciones',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    ayudaId: text('ayuda_id').references(() => ayudas.id),
    idProtegido: text('id_protegido'),
    tipo: text('tipo').notNull(),
    plantilla: text('plantilla'),
    twilioSid: text('twilio_sid'),
    estado: text('estado').notNull().default('en_cola'),
    error: text('error'),
    programadaPara: text('programada_para'),
    creadaEn: text('creada_en').notNull(),
    actualizadaEn: text('actualizada_en')
  },
  (t) => [
    check('notificaciones_tipo_check', sql`${t.tipo} IN ('pago_registrado','recordatorio','acuse','respuesta_consulta')`),
    check(
      'notificaciones_estado_check',
      sql`${t.estado} IN ('en_cola','enviado','entregado','leido','fallido','simulado')`
    ),
    index('ix_notif_ayuda').on(t.ayudaId),
    uniqueIndex('ux_notif_sid').on(t.twilioSid)
  ]
)

/** Una fila por ayuda avisada: si el beneficiario confirmó, cuántos avisos lleva y cuándo toca el siguiente. */
export const seguimientoConfirmacion = sqliteTable(
  'seguimiento_confirmacion',
  {
    ayudaId: text('ayuda_id')
      .primaryKey()
      .references(() => ayudas.id),
    estado: text('estado').notNull().default('pendiente'),
    avisos: integer('avisos').notNull().default(0),
    ultimoAvisoEn: text('ultimo_aviso_en'),
    proximoAvisoEn: text('proximo_aviso_en'),
    cerradaEn: text('cerrada_en')
  },
  (t) => [
    check('seguimiento_confirmacion_estado_check', sql`${t.estado} IN ('pendiente','confirmada','sin_respuesta','sin_telefono','revocado')`),
    index('ix_seg_conf_proximo').on(t.estado, t.proximoAvisoEn)
  ]
)

/** Cada consulta de ayudas por WhatsApp. Sin documento ni teléfono: sólo su hash y el resultado. */
export const consultasWhatsapp = sqliteTable(
  'consultas_whatsapp',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    telefonoHash: text('telefono_hash').notNull(),
    idProtegido: text('id_protegido'),
    resultado: text('resultado').notNull(),
    creadaEn: text('creada_en').notNull()
  },
  (t) => [check('consultas_whatsapp_resultado_check', sql`${t.resultado} IN ('respondida','no_coincide','datos_invalidos','sin_ayudas')`)]
)
