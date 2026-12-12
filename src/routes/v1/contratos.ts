import { createRoute, z } from '@hono/zod-openapi'
import {
  existeContrato,
  listarContratos,
  listarContratosAgregados,
  listarDocumentosDeContrato,
  obtenerArchivoDocumento,
  obtenerContrato
} from '../../db/queries.ts'
import { ApiError } from '../../lib/errors.ts'
import { llaveArchivoDocumento, tipoContenido } from '../../services/archivos.ts'
import {
  entera,
  erroresToken,
  json,
  noEncontrado,
  nuevoRouter,
  numero,
  pag,
  Paginado,
  paginado,
  PaginacionQuery,
  rutaDatos,
  texto
} from './comun.ts'

export const contratosRouter = nuevoRouter()

const noExiste = (que: string) => new ApiError(404, 'no_encontrado', `${que} no existe.`)

const filtro = (description: string) =>
  z.string().min(1).max(200).optional().openapi({ param: { description } })

// Contratista y su documento son públicos en SECOP; no son datos de beneficiarios.
const Contrato = z
  .object({
    id_contrato: z.string(),
    referencia: texto,
    proceso: texto,
    entidad_id: texto,
    programa_id: texto,
    contratista: texto,
    documento_contratista: texto,
    tipo_contrato: texto,
    modalidad: texto,
    objeto: texto,
    valor: numero,
    valor_facturado: numero,
    valor_pagado: numero,
    fecha_firma: texto,
    fecha_inicio: texto,
    fecha_fin: texto,
    estado: texto,
    municipio: texto,
    departamento: texto,
    url_proceso: texto,
    origen: z.string(),
    fuente_id: texto
  })
  .openapi('Contrato')

const Pago = z.object({
  id_pago: z.string(),
  numero_factura: texto,
  fecha_factura: texto,
  valor_total: numero,
  valor_a_pagar: numero,
  estado: texto,
  pago_confirmado: entera,
  fecha_estimada_pago: texto
})

const Verificacion = z.object({
  regla: z.string(),
  resultado: z.string(),
  esperado: texto,
  observado: texto,
  detalle: texto,
  calculado_en: texto
})

export const AlertaContrato = z
  .object({
    id: z.number().int(),
    contrato_id: texto,
    tipo: z.string(),
    severidad: z.string(),
    estado: z.string(),
    detalle: texto,
    creada: texto
  })
  .openapi('AlertaContrato')

const ContratoDetalle = Contrato.extend({
  pagos: z.array(Pago),
  verificaciones: z.array(Verificacion),
  alertas: z.array(AlertaContrato)
}).openapi('ContratoDetalle')

// Sin `ruta_local` (llave interna de R2) ni `resumen_texto`.
const Documento = z
  .object({
    id_documento: z.string(),
    contrato_id: texto,
    proceso: texto,
    nombre_archivo: texto,
    extension: texto,
    tamano: entera,
    fecha_carga: texto,
    url: texto,
    etapa: texto,
    categoria: texto,
    periodo: texto,
    cuota: entera,
    sha256: texto,
    paginas: entera
  })
  .openapi('Documento')

const ContratoAgregado = z
  .object({
    municipio: texto,
    entidad: texto,
    tipo_entidad: texto,
    tipo_contrato: texto,
    contratos: entera,
    valor: numero,
    pagado: numero,
    con_alertas: entera
  })
  .openapi('ContratoAgregado')

const IdContrato = z.object({
  id: z.string().min(1).max(200).openapi({ param: { description: 'id_contrato de SECOP.' } })
})

contratosRouter.openapi(
  createRoute(
    rutaDatos({
      path: '/contratos',
      tags: ['Contratos'],
      summary: 'Contratos',
      request: {
        query: PaginacionQuery.extend({
          municipio: filtro('Municipio exacto, p. ej. Cali.'),
          entidad_id: filtro('Id de la entidad contratante.'),
          programa_id: filtro('Id del programa.'),
          estado: filtro('Estado del contrato en SECOP.')
        })
      },
      responses: { 200: json(Paginado(Contrato, 'Contratos')), ...erroresToken }
    })
  ),
  async (c) => {
    const q = c.req.valid('query')
    const r = await listarContratos(c.env, q, pag(q))
    return c.json(paginado(r, q), 200)
  }
)

// Antes de `/contratos/{id}` para que `agregados` no se lea como un id.
contratosRouter.openapi(
  createRoute(
    rutaDatos({
      path: '/contratos/agregados',
      tags: ['Contratos'],
      summary: 'Contratos agregados por municipio, entidad y tipo',
      request: { query: PaginacionQuery.extend({ municipio: filtro('Municipio exacto.') }) },
      responses: { 200: json(Paginado(ContratoAgregado, 'ContratosAgregados')), ...erroresToken }
    })
  ),
  async (c) => {
    const q = c.req.valid('query')
    const r = await listarContratosAgregados(c.env, q, pag(q))
    return c.json(paginado(r, q), 200)
  }
)

contratosRouter.openapi(
  createRoute(
    rutaDatos({
      path: '/contratos/{id}',
      tags: ['Contratos'],
      summary: 'Contrato con pagos, verificaciones y alertas',
      request: { params: IdContrato },
      responses: { 200: json(ContratoDetalle), ...erroresToken, ...noEncontrado }
    })
  ),
  async (c) => {
    const contrato = await obtenerContrato(c.env, c.req.valid('param').id)
    if (!contrato) throw noExiste('El contrato')
    return c.json(contrato, 200)
  }
)

contratosRouter.openapi(
  createRoute(
    rutaDatos({
      path: '/contratos/{id}/documentos',
      tags: ['Contratos'],
      summary: 'Documentos de un contrato',
      request: { params: IdContrato, query: PaginacionQuery },
      responses: { 200: json(Paginado(Documento, 'Documentos')), ...erroresToken, ...noEncontrado }
    })
  ),
  async (c) => {
    const { id } = c.req.valid('param')
    const q = c.req.valid('query')
    if (!(await existeContrato(c.env, id))) throw noExiste('El contrato')
    const r = await listarDocumentosDeContrato(c.env, id, pag(q))
    return c.json(paginado(r, q), 200)
  }
)

contratosRouter.openapi(
  createRoute(
    rutaDatos({
      path: '/documentos/{id}/archivo',
      tags: ['Contratos'],
      summary: 'Descarga el archivo de un documento',
      request: {
        params: z.object({
          id: z.string().min(1).max(200).openapi({ param: { description: 'id_documento.' } })
        })
      },
      responses: {
        200: {
          description: 'El archivo, como adjunto.',
          content: {
            'application/pdf': { schema: z.string().openapi({ format: 'binary' }) },
            'application/octet-stream': { schema: z.string().openapi({ format: 'binary' }) }
          }
        },
        ...erroresToken,
        ...noEncontrado
      }
    })
  ),
  async (c) => {
    const { id } = c.req.valid('param')
    const doc = await obtenerArchivoDocumento(c.env, id)
    if (!doc?.extension) throw noExiste('El documento')
    const ext = doc.extension.toLowerCase()
    const llave = llaveArchivoDocumento(id, ext, doc.rutaLocal)
    const obj = await c.env.ARCHIVOS.get(llave)
    if (!obj) throw noExiste('El archivo del documento')
    return c.body(obj.body, 200, {
      'content-type': tipoContenido(ext),
      'content-disposition': `attachment; filename="${id}.${ext}"`,
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, max-age=300'
    })
  }
)
