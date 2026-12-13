import { z } from '@hono/zod-openapi'
import { Scalar } from '@scalar/hono-api-reference'
import { Hono } from 'hono'
import type { AppEnv } from '../types.ts'
import { datos } from './datos.ts'
import { ErrorSchema } from './v1/comun.ts'
import { registrarDocsTransparencia } from './docs-transparencia.ts'
import { registrarDocsInternas } from './docs-internas.ts'
import { registrarDocsOperador } from './docs-operador.ts'
import { registrarDocsPanel } from './docs-panel.ts'
import { registrarDocsWhatsapp } from './docs-whatsapp.ts'

/** `GET /v1/openapi.json` (sin token ni límite por IP) y `GET /docs` (UI de Scalar). */
export const docs = new Hono<AppEnv>()

const registro = datos.openAPIRegistry

registro.registerComponent('securitySchemes', 'bearer', {
  type: 'http',
  scheme: 'bearer',
  description: 'Token `vrd_…` obtenido al verificar el correo. Ver /docs y docs/api.md.'
})

// transparencia (parte 2) primero: no comparte líneas con los registros que se agregan al final
registrarDocsTransparencia(registro)
registrarDocsOperador(registro)
registrarDocsPanel(registro)
registrarDocsInternas(registro)
registrarDocsWhatsapp(registro)

const etiqueta = (path: string) =>
  path.startsWith('/public') ? 'Público' : path.startsWith('/v1/cuenta') ? 'Cuenta' : 'Registro'


// Registro, cuenta y /public: documentados sin esquemas completos (no son rutas OpenAPIHono).
const simple = (
  method: 'get' | 'post',
  path: string,
  summary: string,
  description: string,
  conToken = false
) =>
  registro.registerPath({
    method,
    path,
    summary,
    description,
    tags: [etiqueta(path)],
    ...(conToken ? { security: [{ bearer: [] }] } : {}),
    responses: { 200: { description: 'OK' } }
  })

simple(
  'post',
  '/v1/registro',
  'Solicitar acceso',
  'Cuerpo JSON `{ nombre, correo, organizacion?, uso, turnstile }`. Responde 202 siempre igual, exista o no el correo, y envía un enlace de verificación. Límite: 5 por minuto e IP (`limite_registro`).'
)
simple(
  'get',
  '/v1/registro/verificar',
  'Página de confirmación',
  'Paso 1: el enlace del correo abre esta página (`?codigo=`). No consume el código; muestra un botón que envía el POST.'
)
simple(
  'post',
  '/v1/registro/verificar',
  'Confirmar y obtener el token',
  'Paso 2: `{ codigo }` (JSON o formulario). Activa la cuenta y devuelve el token una sola vez. Código inválido o vencido: 400 `codigo_invalido`.'
)
simple('get', '/v1/cuenta', 'Datos de la cuenta', 'Nombre, correo, organización y tokens activos.', true)
simple(
  'post',
  '/v1/cuenta/tokens/rotar',
  'Rotar el token',
  'Emite un token nuevo y revoca el usado en la petición.',
  true
)
simple('get', '/v1/cuenta/uso', 'Uso diario', 'Solicitudes por día del token actual (hasta 7 días).', true)
simple(
  'get',
  '/public/indicadores',
  'Indicadores agregados (sin token)',
  '`{ ayudas: { beneficiarios, monto }, contratos: { total, valor, pagado, con_alertas }, por_municipio }`. Solo con las vistas públicas: los totales excluyen las celdas de ayudas suprimidas (menos de 5 beneficiarios). Sin parámetros; cualquier parámetro da 400 `parametro_invalido`. Caché de 5 minutos.'
)
simple(
  'get',
  '/public/alertas',
  'Conteo de alertas abiertas (sin token)',
  '`{ total, grupos: [{ tipo, severidad, total }] }`, solo alertas de contratos. Sin parámetros. Caché de 5 minutos.'
)

const DESCRIPCION = `Datos públicos sobre ayudas y contratación. Las ayudas solo se publican agregadas, en celdas de 5 o más beneficiarios, y nunca con datos personales. Este documento cubre la API pública (\`/v1\`, \`/public\`), la app del operador, el panel, las rutas internas (scope \`interno\`), la administración y los webhooks.

## Cómo autenticarse y usuarios de prueba

| Acceso | Token y header | Cómo obtenerlo | Datos de prueba |
| --- | --- | --- | --- |
| API pública \`/v1\` | \`vrd_…\` en \`Authorization: Bearer\` | Registrarse en \`POST /v1/registro\` y verificar el correo | Ninguno |
| App del operador \`/operador\` | \`vso_…\` en \`Authorization: Bearer\` | \`POST /operador/sesion/codigo\` y luego \`/verificar\` | A: CC \`1000000001\`, expedida \`2010-05-14\`. B: CC \`1000000002\`, expedida \`2012-08-20\`. Código \`1234\`. Dispositivo \`demo-dispositivo-00000000000001\` (aprobado para A). Ambos son de la Alcaldía de Cali |
| Panel \`/panel\` | \`vsp_…\` en \`Authorization: Bearer\` | \`POST /panel/sesion/codigo\` con \`{ correo }\` y luego \`/verificar\` con \`{ solicitud, codigo }\` | \`admin.demo@cali.gov.co\` (admin de entidad, Alcaldía de Cali) y \`veeduria.demo@veridia.example\` (veeduría). Código \`123456\` |
| Administración \`/admin\` | \`ADMIN_TOKEN\` en \`Authorization: Bearer\` | Se pide al equipo de Verídia | Ninguno: es una credencial real y no se publica |

Los datos de prueba se restauran todos los días a las 00:05 (hora de Colombia) y a demanda con \`POST /admin/demo/sembrar\`.`
// ------------------------------------------------------------ Diseño parte 1: portal (/public) y administración

const error = (description: string) => ({ description, content: { 'application/json': { schema: ErrorSchema } } })
const errores400 = { 400: error('`solicitud_invalida` (valor fuera de formato) o `parametro_invalido` (parámetro no admitido).') }
const errores429 = { 429: error('`limite_ip`: más de 100 solicitudes por minuto desde la IP.') }

const q = {
  mes: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional()
    .openapi({ param: { description: 'Corte acumulado `YYYY-MM`: todo lo entregado hasta ese mes inclusive.' }, example: '2026-10' }),
  demo: z.enum(['0', '1']).optional()
    .openapi({ param: { description: '`1` = sólo los datos sintéticos de la demo (`origen_datos: "sinteticos"`). Sin él, sólo los reales.' } }),
  ciudad: z.string().min(1).max(80).optional()
    .openapi({ param: { description: 'Municipio, sin distinguir mayúsculas.' }, example: 'Pereira' }),
  comuna: z.string().min(1).max(80).optional().openapi({ param: { description: 'Comuna.' }, example: '5' }),
  programa: z.string().regex(/^[A-Za-z0-9._-]{1,120}$/).optional()
    .openapi({ param: { description: 'Id del programa (`/public/catalogos/programas`).' }, example: 'ps_ungrd_arriendo' })
}

const Suprimido = z.object({ suprimido: z.literal(true) })
const Resumen = z
  .union([
    Suprimido,
    z.object({
      suprimido: z.literal(false),
      atendidos: z.number().openapi({ description: 'Beneficiarios distintos con al menos una ayuda.' }),
      reportado: z.number().openapi({ description: 'Pesos reportados por las entidades.' }),
      confirmado: z.number().openapi({ description: 'Pesos de ayudas `confirmada` o `verificada`.' }),
      auditado: z.number().openapi({ description: 'Pesos de ayudas `verificada` o con auditoría `conforme`.' }),
      elegibles: z.number().nullable(),
      por_atender: z.number().nullable(),
      cobertura: z.number().nullable().openapi({ description: 'atendidos / elegibles, entre 0 y 1.' })
    })
  ])
  .openapi('ResumenPortal', { description: 'Celda agregada. Con menos de 5 beneficiarios: `{ suprimido: true }` y sin cifras.' })
const Confirmacion = z
  .object({
    cuadra: z.object({ personas: z.number(), respuestas: z.number(), reportado: z.number() }).nullable()
      .openapi({ description: 'Recibió todo lo reportado.' }),
    recibio_menos: z.object({ personas: z.number(), respuestas: z.number(), reportado: z.number() }).nullable(),
    no_recibio: z.object({ personas: z.number(), respuestas: z.number(), reportado: z.number() }).nullable(),
    no_cuadra: z.object({ personas: z.number(), diferencia: z.number() }).nullable()
      .openapi({ description: '`diferencia`: lo reportado menos lo que las personas dicen haber recibido.' })
  })
  .openapi('ConfirmacionPortal', { description: 'Qué dicen los beneficiarios de lo reportado. `null` si la celda tiene menos de 5 personas.' })
const Origen = z.enum(['reales', 'sinteticos']).openapi({ description: '`sinteticos` sólo con `demo=1`.' })
const ok = (schema: z.ZodType, description = 'OK') => ({ 200: { description, content: { 'application/json': { schema } } } })

const publicoPath = (
  path: string,
  summary: string,
  description: string,
  query: Record<string, z.ZodType>,
  respuesta: z.ZodType,
  extra: { params?: z.ZodObject; noEncontrado?: string } = {}
) =>
  registro.registerPath({
    method: 'get',
    path,
    summary,
    description: `${description} Sin token; límite por IP; caché de 5 minutos. Cualquier otro parámetro: \`400 parametro_invalido\`.`,
    tags: ['Portal (público)'],
    request: { query: z.object(query), ...(extra.params ? { params: extra.params } : {}) },
    responses: {
      ...ok(respuesta),
      ...errores400,
      ...(extra.noEncontrado ? { 404: error(extra.noEncontrado) } : {}),
      ...errores429
    }
  })

publicoPath(
  '/public/panorama',
  'Panorama general por ciudad',
  'Vista de veeduría: por ciudad, atendidos, % del total, recursos reportados, confirmados y auditados, elegibles, por atender y cobertura. `meses` trae las pestañas disponibles.',
  { mes: q.mes, demo: q.demo },
  z.object({
    origen_datos: Origen,
    mes: z.string().nullable(),
    meses: z.array(z.string()),
    fecha_corte: z.string().nullable().openapi({ description: 'Fecha de la última ayuda de la celda; null si está vacía o suprimida (menos de 5 personas).' }),
    elegibles_fuente: z.enum(['elegibilidad', 'registrados']).openapi({
      description: '`elegibilidad`: beneficiarios evaluados elegibles; `registrados`: aún no hay evaluaciones y se usan los registrados.'
    }),
    total: Resumen,
    ciudades: z.array(z.intersection(z.object({ municipio: z.string(), pct_del_total: z.number().nullable().optional() }), Resumen))
  }).openapi('Panorama')
)
publicoPath(
  '/public/panorama/ciudad/{municipio}',
  'Panel de una ciudad',
  'Resumen de la ciudad, confirmación (casos que cuadran y que no), ayudas por comuna y por programa. Sólo celdas con k ≥ 5; `celdas_suprimidas` cuenta las ocultas.',
  { mes: q.mes, demo: q.demo },
  z.object({
    origen_datos: Origen,
    municipio: z.string(),
    mes: z.string().nullable(),
    fecha_corte: z.string().nullable().openapi({ description: 'Fecha de la última ayuda de la celda; null si está vacía o suprimida (menos de 5 personas).' }),
    elegibles_fuente: z.string(),
    resumen: Resumen,
    confirmacion: Confirmacion,
    por_comuna: z.array(z.intersection(z.object({ comuna: z.string().nullable() }), Resumen)),
    por_programa: z.array(z.object({
      programa_id: z.string().nullable(), programa: z.string().nullable(), atendidos: z.number(),
      reportado: z.number(), confirmado: z.number(), auditado: z.number()
    })),
    celdas_suprimidas: z.number()
  }).openapi('PanoramaCiudad'),
  {
    params: z.object({ municipio: z.string().min(1).max(80).openapi({ param: { description: 'Municipio.' }, example: 'Manizales' }) }),
    noEncontrado: '`no_encontrado`: la ciudad no tiene ayudas.'
  }
)
publicoPath(
  '/public/territorio',
  'Las ayudas en el territorio',
  'Comerciantes atendidos por ciudad y su porcentaje del total (barras de la página de inicio).',
  { demo: q.demo },
  z.object({
    origen_datos: Origen,
    total: z.number().nullable(),
    ciudades: z.array(z.union([
      z.object({ municipio: z.string(), suprimido: z.literal(false), atendidos: z.number(), pct: z.number().nullable() }),
      z.object({ municipio: z.string(), suprimido: z.literal(true) })
    ]))
  }).openapi('Territorio')
)
publicoPath(
  '/public/impacto',
  'Impacto',
  'Atendidos frente a elegibles, confirmación, entregas incompatibles evitadas (verificaciones con bloqueo + duplicados confirmados), recursos verificados frente a reportados y avance por mes.',
  { ciudad: q.ciudad, demo: q.demo },
  z.object({
    origen_datos: Origen,
    elegibles_fuente: z.string(),
    resumen: Resumen,
    entregas_incompatibles_evitadas: z.number().nullable(),
    recursos: z.object({ reportado: z.number(), verificado: z.number() }).nullable(),
    confirmacion: Confirmacion,
    avance_mensual: z.array(z.union([
      z.object({ mes: z.string(), suprimido: z.literal(false), atendidos: z.number(), monto: z.number() }),
      z.object({ mes: z.string(), suprimido: z.literal(true) })
    ]))
  }).openapi('Impacto')
)
publicoPath(
  '/public/consulta',
  'Consulta específica por lugar o programa',
  '«Resumen de tu consulta»: recursos confirmados, comerciantes atendidos y por atender para la combinación de filtros.',
  { ciudad: q.ciudad, comuna: q.comuna, mes: q.mes, programa: q.programa, demo: q.demo },
  z.intersection(
    z.object({
      origen_datos: Origen,
      filtros: z.object({ ciudad: z.string().nullable(), comuna: z.string().nullable(), mes: z.string().nullable(), programa: z.string().nullable() }),
      fecha_corte: z.string().nullable().openapi({ description: 'Fecha de la última ayuda de la celda; null si está vacía o suprimida (menos de 5 personas).' }),
      elegibles_fuente: z.string()
    }),
    Resumen
  ).openapi('Consulta')
)
publicoPath(
  '/public/catalogos/ciudades',
  'Catálogo de ciudades',
  'Municipios con ayudas publicables (k ≥ 5), con departamento y DIVIPOLA del RUD.',
  { demo: q.demo },
  z.object({ origen_datos: Origen, ciudades: z.array(z.object({ municipio: z.string(), departamento: z.string().nullable(), divipola: z.string().nullable() })) })
)
publicoPath(
  '/public/catalogos/comunas',
  'Catálogo de comunas de una ciudad',
  'Comunas con ayudas publicables (k ≥ 5).',
  { ciudad: q.ciudad.unwrap().openapi({ param: { description: 'Municipio (obligatorio).' }, example: 'Cali' }), demo: q.demo },
  z.object({ origen_datos: Origen, ciudad: z.string(), comunas: z.array(z.object({ comuna: z.string(), nombre: z.string().nullable() })) })
)
publicoPath(
  '/public/catalogos/programas',
  'Catálogo de programas',
  'Programas con ayudas publicables (k ≥ 5), opcionalmente de una ciudad, con su foco (`reactivacion_negocios`, `apoyo_hogares`, `otro`).',
  { ciudad: q.ciudad, demo: q.demo },
  z.object({ origen_datos: Origen, programas: z.array(z.object({ programa_id: z.string(), nombre: z.string(), foco: z.string().nullable() })) })
)
publicoPath(
  '/public/catalogos/periodos',
  'Catálogo de periodos',
  'Meses (`YYYY-MM`) con ayudas publicables.',
  { demo: q.demo },
  z.object({ origen_datos: Origen, meses: z.array(z.string()) })
)
const AlertaPublica = z
  .object({
    referencia: z.string().openapi({ example: 'REC-0248' }),
    tipo: z.string(),
    ciudad: z.string().nullable(),
    comuna: z.string().nullable(),
    programa_id: z.string().nullable(),
    programa: z.string().nullable(),
    fecha: z.string().nullable(),
    estado_entrega: z.enum(['autorizada', 'con_alerta', 'bloqueada']).nullable(),
    titulo: z.string().nullable(),
    detalle_disponible: z.number(),
    alertado_por: z.string().nullable().openapi({ description: '`veridia` si la levantó el agente que contrasta con fuentes oficiales; null si es de una regla.' }),
    fuente_nombre: z.string().nullable(),
    fuente_url: z.string().nullable(),
    fuente_fecha: z.string().nullable()
  })
  .openapi('AlertaPublica')
publicoPath(
  '/public/alertas/buscar',
  'Buscador de alertas públicas',
  'Alertas publicadas: las que la entidad publicó (`PATCH /alertas/{id}` con `publicar: true`), las del agente Verídia (reales, sobre cifras agregadas) y, con `demo=1`, las de confirmaciones sintéticas. Nunca el detalle interno ni la ayuda o la persona.',
  {
    referencia: z.string().regex(/^REC-\d{1,10}$/).optional().openapi({ param: { description: 'Referencia pública.' }, example: 'REC-0248' }),
    ciudad: q.ciudad,
    comuna: q.comuna,
    programa: q.programa,
    mes: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional().openapi({ param: { description: 'Mes en que se creó la alerta.' } }),
    tipo: z.string().regex(/^[a-z_]{1,60}$/).optional(),
    estado: z.enum(['autorizada', 'con_alerta', 'bloqueada']).optional().openapi({ param: { description: 'Estado de la entrega.' } }),
    pagina: z.number().int().min(1).optional(),
    por_pagina: z.number().int().min(1).max(100).optional().openapi({ param: { description: 'De 1 a 100; por defecto 20.' } }),
    demo: q.demo
  },
  z.object({ origen_datos: Origen, pagina: z.number(), por_pagina: z.number(), total: z.number(), datos: z.array(AlertaPublica) })
)
publicoPath(
  '/public/alertas/{referencia}',
  'El recorrido de una alerta',
  'La alerta publicada con su descripción pública, qué sigue y su historial. Descripción e historial sólo si `detalle_disponible = 1`.',
  { demo: q.demo },
  z.intersection(
    AlertaPublica,
    z.object({
      origen_datos: Origen,
      descripcion_publica: z.string().nullable(),
      proximo_paso: z.string().nullable(),
      actualizada: z.string().nullable(),
      historial: z.array(z.object({ titulo: z.string(), descripcion_publica: z.string().nullable(), fecha_evento: z.string() }))
    })
  ),
  {
    params: z.object({ referencia: z.string().regex(/^REC-\d{1,10}$/).openapi({ param: { description: 'Referencia pública.' }, example: 'REC-0248' }) }),
    noEncontrado: '`no_encontrado`: no hay una alerta publicada con esa referencia.'
  }
)

const erroresInterno = {
  400: error('`solicitud_invalida` o `referencia_invalida` (el beneficiario, programa o ayuda no existe; no se repite el valor).'),
  401: error('`token_invalido`.'),
  403: error('`scope_insuficiente`: el token no tiene scope `interno`.'),
  429: error('`limite_ip`, `limite_token` o `cuota_agotada`.')
}
const idProtegido = z.string().regex(/^[0-9a-f]{64}$/).openapi({ description: 'HMAC del documento (`POST /beneficiarios`). Nunca el documento.' })
const programaId = z.string().regex(/^[A-Za-z0-9._-]{1,120}$/)
const creado = (extra: Record<string, z.ZodType> = {}) => ({
  201: { description: 'Creado', content: { 'application/json': { schema: z.object({ id: z.union([z.string(), z.number()]), ...extra }) } } }
})

const interno = (method: 'get' | 'post' | 'patch', path: string, summary: string, description: string, request: object, responses: object) =>
  registro.registerPath({
    method,
    path,
    summary,
    description,
    tags: ['Interno'],
    security: [{ bearer: [] }],
    request,
    responses: { ...responses, ...erroresInterno }
  } as Parameters<typeof registro.registerPath>[0])

const cuerpo = (schema: z.ZodType) => ({ body: { content: { 'application/json': { schema } } } })

interno('post', '/negocios', 'Registrar un negocio', 'Unidad productiva de un beneficiario ya registrado.', cuerpo(z.object({
  id_protegido: idProtegido,
  municipio: z.string().min(1).max(80),
  comuna: z.string().max(40).optional(),
  sector: z.string().max(80).optional(),
  es_informal: z.union([z.literal(0), z.literal(1)]).optional(),
  tipo_puesto: z.enum(['fijo', 'semifijo', 'vivienda_con_actividad', 'movil']).optional(),
  nivel_afectacion: z.string().max(40).optional(),
  estado: z.enum(['activo', 'cerrado', 'reubicado']).optional()
})), creado())
interno('post', '/elegibilidad', 'Evaluar la elegibilidad', 'Una por beneficiario y programa: la nueva reemplaza a la anterior (201 nueva, 200 actualizada). Alimenta «elegibles» y «por atender» del portal.', cuerpo(z.object({
  id_protegido: idProtegido,
  programa_id: programaId,
  estado: z.enum(['elegible', 'no_elegible', 'pendiente']),
  motivo: z.string().max(500).optional(),
  fecha_evaluacion: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
})), { ...creado(), 200: { description: 'Actualizada' } })
interno('get', '/elegibilidad', 'Evaluaciones de elegibilidad', 'Paginadas (por_pagina de 1 a 200).', {
  query: z.object({
    programa: programaId.optional(),
    estado: z.enum(['elegible', 'no_elegible', 'pendiente']).optional(),
    municipio: z.string().max(80).optional(),
    pagina: z.number().int().min(1).optional(),
    por_pagina: z.number().int().min(1).max(200).optional()
  })
}, { 200: { description: '`{ pagina, por_pagina, total, datos: [{ id, id_protegido, programa_id, estado, motivo, fecha_evaluacion, municipio, comuna }] }`' } })
interno('post', '/verificaciones', 'Cruce antes de entregar', 'Registra el resultado que decide la entidad (`bloqueo_validado = 1`: se frenó la entrega; cuenta en «entregas incompatibles evitadas»). Responde con el contexto que ya existe: los otros programas del beneficiario, en qué coinciden con éste y la condición del programa sobre otros apoyos.', cuerpo(z.object({
  id_protegido: idProtegido,
  programa_id: programaId,
  resultado: z.enum(['compatible', 'incompatible', 'duplicado', 'sin_info']),
  motivo: z.string().max(500).optional(),
  bloqueo_validado: z.union([z.literal(0), z.literal(1)]).optional()
})), creado({
  otros_programas: z.array(z.object({ programa_id: z.string(), programa: z.string().nullable(), ayudas: z.number(), monto: z.number(), n_coincidencias: z.number().nullable() })),
  condicion_otros_apoyos: z.string().nullable()
}))
interno('post', '/auditorias', 'Registrar una auditoría', '«Auditado» en el portal = ayudas con una auditoría `conforme`.', cuerpo(z.object({
  ayuda_id: z.string().max(100),
  monto_auditado: z.number().min(0),
  resultado: z.enum(['conforme', 'con_diferencias', 'no_conforme']),
  auditor: z.string().max(120).optional(),
  fecha_auditoria: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
})), creado())
interno('post', '/consentimientos', 'Registrar el consentimiento', 'Tratamiento de datos (Ley 1581 de 2012). Cada cambio es una fila nueva.', cuerpo(z.object({
  id_protegido: idProtegido,
  autorizado: z.boolean(),
  finalidad: z.string().max(300),
  version_politica: z.string().max(40)
})), creado())
interno('patch', '/alertas/{id}', 'Revisar y publicar una alerta', '`publicar: true` asigna la referencia pública (`REC-` + id) y la alerta sale por `/public/alertas/buscar`; `false` la retira. Los campos públicos los lee cualquiera: sin nombres ni documentos. `404 no_encontrado` si no existe.', {
  params: z.object({ id: z.string().regex(/^\d{1,12}$/) }),
  ...cuerpo(z.object({
    estado: z.enum(['abierta', 'en_revision', 'resuelta', 'descartada']).optional(),
    publicar: z.boolean().optional(),
    titulo: z.string().max(160).optional(),
    descripcion_publica: z.string().max(2000).optional(),
    estado_entrega: z.enum(['autorizada', 'con_alerta', 'bloqueada']).optional(),
    proximo_paso: z.string().max(500).optional(),
    detalle_disponible: z.union([z.literal(0), z.literal(1)]).optional(),
    municipio: z.string().max(80).optional(),
    comuna: z.string().max(40).optional(),
    programa_id: programaId.optional()
  }))
}, { 200: { description: 'La alerta con sus campos públicos y `referencia_publica`.' }, 404: error('`no_encontrado`.') })
interno('post', '/alertas/{id}/historial', 'Agregar un evento al recorrido', 'Aparece en `/public/alertas/{referencia}` si la alerta tiene `detalle_disponible = 1`.', {
  params: z.object({ id: z.string().regex(/^\d{1,12}$/) }),
  ...cuerpo(z.object({ titulo: z.string().max(160), descripcion_publica: z.string().max(2000).optional(), fecha_evento: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }))
}, { ...creado(), 404: error('`no_encontrado`.') })

docs.get('/v1/openapi.json', (c) =>
  c.json(
    datos.getOpenAPI31Document({
      openapi: '3.1.0',
      info: {
        title: 'Verídia API',
        version: '1.0.0',
        description: DESCRIPCION
      },
      servers: [{ url: c.env.BASE_URL, description: 'Verídia' }]
    })
  )
)

docs.get('/docs', Scalar({ url: '/v1/openapi.json', pageTitle: 'Verídia API' }))
