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
  urlReferencia: text('url_referencia')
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
    creadoEn: text('creado_en').default(sql`CURRENT_TIMESTAMP`)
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
  fuenteId: text('fuente_id').references(() => fuentes.id)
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
    comuna: text('comuna'),
    esAgregada: integer('es_agregada').notNull().default(0),
    nBeneficiarios: integer('n_beneficiarios')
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
  fuenteId: text('fuente_id').references(() => fuentes.id)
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
    creada: text('creada').default(sql`CURRENT_TIMESTAMP`)
  },
  (t) => [
    check('alertas_severidad_check', sql`${t.severidad} IN ('baja','media','alta')`),
    check(
      'alertas_estado_check',
      sql`${t.estado} IN ('abierta','en_revision','resuelta','descartada')`
    ),
    check('alertas_referencia_check', sql`${t.ayudaId} IS NOT NULL OR ${t.contratoId} IS NOT NULL`),
    index('ix_alerta_contrato').on(t.contratoId),
    index('ix_alerta_ayuda').on(t.ayudaId)
  ]
)

// ------------------------------------------------------------ publicación

export const agregadosGeo = sqliteTable('agregados_geo', {
  programaId: text('programa_id').references(() => programas.id),
  estadoFuente: text('estado_fuente'),
  lat: real('lat'),
  lng: real('lng'),
  n: integer('n')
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
