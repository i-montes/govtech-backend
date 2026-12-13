import { z } from '@hono/zod-openapi'
import type { Registro } from './docs-operador.ts'
import { ErrorSchema } from './v1/comun.ts'

/**
 * Documenta en /docs las rutas del panel (`/panel/*`). Son rutas Hono normales, no OpenAPIHono:
 * estos esquemas describen el contrato publicado en docs/api.md.
 */
export function registrarDocsPanel(registro: Registro) {
  registro.registerComponent('securitySchemes', 'sesionPanel', {
    type: 'http',
    scheme: 'bearer',
    description:
      'Token de sesión `vsp_…` que devuelve `POST /panel/sesion/verificar`. No sirve en `/operador` ni en `/v1`, y los tokens `vso_` y `vrd_` no sirven en `/panel`.'
  })

  const tags = ['Panel']
  const sesion = [{ sesionPanel: [] }]
  const error = (description: string) => ({
    description,
    content: { 'application/json': { schema: ErrorSchema } }
  })
  const json = <T extends z.ZodType>(schema: T, description = 'OK') => ({
    description,
    content: { 'application/json': { schema } }
  })
  const cuerpo = <T extends z.ZodType>(schema: T) => ({
    body: { required: true, content: { 'application/json': { schema } } }
  })

  const datosInvalidos = error('El cuerpo o la consulta no tienen el formato esperado (`datos_invalidos`).')
  const limite = error('Límite por IP (`limite_ip`) o de intentos de sesión (`limite_sesion`, 5 por minuto e IP).')
  const sesionInvalida = error('Sesión ausente, vencida, revocada o de un usuario desactivado (`sesion_invalida`).')

  const Entidad = z.object({
    id: z.string().openapi({ example: 'demo_ent_cali' }),
    nombre: z.string().openapi({ example: 'Alcaldía de Cali' }),
    nit: z.string().nullable().openapi({ example: '890399011-3' })
  })
  const Usuario = z.object({
    nombre: z.string().openapi({ example: 'Admin Demo Cali' }),
    rol: z.enum(['funcionario', 'veeduria']),
    entidad: Entidad.nullable().openapi({ description: 'Nula para la veeduría.' })
  })

  registro.registerPath({
    method: 'post',
    path: '/panel/sesion/codigo',
    tags,
    summary: '1. Pedir el código',
    description:
      'Paso 1 del ingreso al panel. Responde siempre `202` con la misma forma, exista o no la cuenta: no permite averiguar si un correo está registrado. Si es una cuenta activa de funcionario o veeduría, envía un código de 6 dígitos por correo y WhatsApp que vence a los 10 minutos. Cuentas de prueba: `admin.demo@cali.gov.co` y `veeduria.demo@veridia.example`, código `123456`.',
    request: cuerpo(z.object({ correo: z.string().openapi({ example: 'admin.demo@cali.gov.co' }) })),
    responses: {
      202: json(
        z.object({
          solicitud: z.string().openapi({ example: 'k3j9x0a8s7d6f5g4' }),
          enviado_a: z.object({
            correo: z.string().openapi({ example: 'a*****@cali.gov.co' }),
            celular: z.string().openapi({ example: '***9001', description: 'Últimos 4 dígitos del celular.' })
          }),
          expira_en: z.string().openapi({ example: '2026-12-12T15:10:00.000Z' }),
          intentos_max: z.number().int().openapi({ example: 3 })
        }),
        'Solicitud creada (respuesta idéntica exista o no la cuenta).'
      ),
      400: datosInvalidos,
      429: limite
    }
  })

  registro.registerPath({
    method: 'post',
    path: '/panel/sesion/verificar',
    tags,
    summary: '2. Verificar el código',
    description:
      'Paso 2. Devuelve el token de sesión (se muestra una sola vez; vence a las 8 horas). Cada solicitud tiene 3 intentos; con 0 restantes el código muere y hay que volver al paso 1. Si se agotan los intentos de una cuenta real, queda bloqueada 15 minutos (las cuentas de prueba nunca se bloquean).',
    request: cuerpo(
      z.object({
        solicitud: z.string().openapi({ example: 'k3j9x0a8s7d6f5g4' }),
        codigo: z.string().openapi({ example: '123456', description: '6 dígitos.' })
      })
    ),
    responses: {
      200: json(
        z.object({ token: z.string().openapi({ example: 'vsp_…' }), expira_en: z.string(), usuario: Usuario }),
        'Sesión creada.'
      ),
      400: datosInvalidos,
      401: json(
        ErrorSchema.extend({ intentos_restantes: z.number().int().openapi({ example: 2 }) }),
        'Siempre igual sin importar el motivo (`codigo_invalido`, "Correo o código incorrectos.").'
      ),
      429: limite
    }
  })

  registro.registerPath({
    method: 'get',
    path: '/panel/sesion',
    tags,
    summary: 'Comprobar la sesión',
    description: 'Usuario de la sesión y su vencimiento.',
    security: sesion,
    responses: { 200: json(z.object({ usuario: Usuario, expira_en: z.string() })), 401: sesionInvalida }
  })

  registro.registerPath({
    method: 'post',
    path: '/panel/sesion/cerrar',
    tags,
    summary: 'Cerrar sesión',
    description: 'Revoca la sesión de inmediato: la siguiente petición con ese token da 401. Queda en la bitácora.',
    security: sesion,
    responses: { 204: { description: 'Sesión cerrada, sin cuerpo.' }, 401: sesionInvalida }
  })

  registro.registerPath({
    method: 'get',
    path: '/panel/bitacora',
    tags,
    summary: 'Bitácora de accesos',
    description:
      'Eventos de acceso (`codigo_solicitado`, `codigo_fallido`, `ingreso`, `bloqueo`, `cierre`), del más reciente al más antiguo. Un funcionario ve los de las cuentas de su entidad, operadores incluidos; la veeduría ve todos. Nunca trae correos, IP ni códigos.',
    security: sesion,
    request: {
      query: z.object({
        pagina: z.string().optional().openapi({ example: '1', description: 'Entero ≥ 1 (por defecto 1).' }),
        por_pagina: z.string().optional().openapi({ example: '50', description: 'De 1 a 200 (por defecto 50).' })
      })
    },
    responses: {
      200: json(
        z.object({
          eventos: z.array(
            z.object({
              evento: z.string().openapi({ example: 'ingreso' }),
              usuario: z
                .object({ nombre: z.string(), rol: z.string() })
                .nullable()
                .openapi({ description: 'Nulo si el evento no es de una cuenta.' }),
              creado_en: z.string()
            })
          ),
          pagina: z.number().int(),
          por_pagina: z.number().int()
        })
      ),
      400: datosInvalidos,
      401: sesionInvalida
    }
  })
}
