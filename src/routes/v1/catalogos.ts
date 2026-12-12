import { createRoute, z } from '@hono/zod-openapi'
import {
  listarAlertasContratos,
  listarAyudasAgregadas,
  listarEntidades,
  listarFuentes,
  listarProgramas
} from '../../db/queries.ts'
import {
  entera,
  erroresToken,
  json,
  nuevoRouter,
  numero,
  pag,
  Paginado,
  paginado,
  PaginacionQuery,
  rutaDatos,
  texto
} from './comun.ts'
import { AlertaContrato } from './contratos.ts'

export const catalogosRouter = nuevoRouter()

const filtro = (description: string) =>
  z.string().min(1).max(200).optional().openapi({ param: { description } })

const AyudaAgregada = z
  .object({
    municipio: texto,
    programa: texto,
    entidad: texto,
    tipo_entidad: texto,
    estado: texto,
    mes: texto,
    beneficiarios: entera,
    monto: numero
  })
  .openapi('AyudaAgregada')

const Programa = z
  .object({
    id: z.string(),
    nombre: z.string(),
    entidad_id: texto,
    operador_id: texto,
    municipio: texto,
    tipo_apoyo: texto,
    poblacion: texto,
    incluye_informales: entera,
    monto_anunciado: numero,
    norma: texto,
    fecha_inicio: texto,
    fecha_fin: texto,
    fuente_id: texto,
    url_referencia: texto
  })
  .openapi('Programa')

const Entidad = z
  .object({
    id: z.string(),
    nombre: z.string(),
    tipo: z.string(),
    nit: texto,
    municipio: texto,
    departamento: texto,
    orden: texto
  })
  .openapi('Entidad')

const Fuente = z
  .object({
    id: z.string(),
    nombre: z.string(),
    tipo: z.string(),
    url: texto,
    fecha_corte: texto,
    descargada_en: texto,
    sha256: texto
  })
  .openapi('Fuente')

catalogosRouter.openapi(
  createRoute(
    rutaDatos({
      path: '/ayudas/agregados',
      tags: ['Ayudas'],
      summary: 'Ayudas agregadas (solo celdas con 5 o más beneficiarios)',
      description:
        'Lee `v_publico_ayudas`: las celdas (municipio, programa, entidad, estado, mes) con menos de 5 beneficiarios no se publican.',
      request: {
        query: PaginacionQuery.extend({
          municipio: filtro('Municipio exacto.'),
          mes: z
            .string()
            .regex(/^\d{4}-\d{2}$/)
            .optional()
            .openapi({ param: { description: 'Mes `YYYY-MM`.' } })
        })
      },
      responses: { 200: json(Paginado(AyudaAgregada, 'AyudasAgregadas')), ...erroresToken }
    })
  ),
  async (c) => {
    const q = c.req.valid('query')
    return c.json(paginado(await listarAyudasAgregadas(c.env, q, pag(q)), q), 200)
  }
)

catalogosRouter.openapi(
  createRoute(
    rutaDatos({
      path: '/programas',
      tags: ['Catálogos'],
      summary: 'Programas de apoyo',
      request: { query: PaginacionQuery },
      responses: { 200: json(Paginado(Programa, 'Programas')), ...erroresToken }
    })
  ),
  async (c) => {
    const q = c.req.valid('query')
    return c.json(paginado(await listarProgramas(c.env, pag(q)), q), 200)
  }
)

catalogosRouter.openapi(
  createRoute(
    rutaDatos({
      path: '/entidades',
      tags: ['Catálogos'],
      summary: 'Entidades públicas y operadores',
      request: { query: PaginacionQuery },
      responses: { 200: json(Paginado(Entidad, 'Entidades')), ...erroresToken }
    })
  ),
  async (c) => {
    const q = c.req.valid('query')
    return c.json(paginado(await listarEntidades(c.env, pag(q)), q), 200)
  }
)

catalogosRouter.openapi(
  createRoute(
    rutaDatos({
      path: '/fuentes',
      tags: ['Catálogos'],
      summary: 'Fuentes de datos',
      request: { query: PaginacionQuery },
      responses: { 200: json(Paginado(Fuente, 'Fuentes')), ...erroresToken }
    })
  ),
  async (c) => {
    const q = c.req.valid('query')
    return c.json(paginado(await listarFuentes(c.env, pag(q)), q), 200)
  }
)

catalogosRouter.openapi(
  createRoute(
    rutaDatos({
      path: '/alertas',
      tags: ['Alertas'],
      summary: 'Alertas sobre contratos',
      description: 'Solo alertas ligadas a un contrato. Las alertas sobre ayudas no se publican.',
      request: {
        query: PaginacionQuery.extend({
          estado: z
            .enum(['abierta', 'en_revision', 'resuelta', 'descartada'])
            .optional()
            .openapi({ param: { description: 'Estado de la alerta.' } }),
          severidad: z
            .enum(['baja', 'media', 'alta'])
            .optional()
            .openapi({ param: { description: 'Severidad.' } }),
          tipo: filtro('Tipo de alerta.')
        })
      },
      responses: { 200: json(Paginado(AlertaContrato, 'Alertas')), ...erroresToken }
    })
  ),
  async (c) => {
    const q = c.req.valid('query')
    return c.json(paginado(await listarAlertasContratos(c.env, q, pag(q)), q), 200)
  }
)
