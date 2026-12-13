import { type OpenAPIHono, z } from '@hono/zod-openapi'
import { ErrorSchema } from './v1/comun.ts'

export type Registro = OpenAPIHono['openAPIRegistry']

/**
 * Documenta en /docs las rutas de la app del operador (`/operador/*`). Son rutas Hono normales,
 * no OpenAPIHono: estos esquemas describen el contrato publicado en docs/api.md.
 */
export function registrarDocsOperador(registro: Registro) {
  registro.registerComponent('securitySchemes', 'sesionOperador', {
    type: 'http',
    scheme: 'bearer',
    description:
      'Token de sesión `vso_…` que devuelve `POST /operador/sesion/verificar`. No sirve en `/v1`, y un token `vrd_` no sirve en `/operador`.'
  })

  const tags = ['App del operador']
  const sesion = [{ sesionOperador: [] }]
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

  const datosInvalidos = error('El cuerpo no tiene el formato esperado (`datos_invalidos`).')
  const limite = error('Límite por IP (`limite_ip`) o de intentos de sesión (`limite_sesion`, 5 por minuto e IP).')
  const sesionInvalida = error(
    'Sesión ausente, vencida, revocada, de un usuario desactivado o de un dispositivo ya no aprobado (`sesion_invalida`).'
  )
  const sinJornada = error('La sesión no tiene jornada asignada (`sin_jornada`).')

  const Usuario = z
    .object({
      nombre: z.string().openapi({ example: 'Operador Demo A' }),
      entidad: z.string().nullable().openapi({ example: 'Operador Logístico del Valle S.A.S.' })
    })
    .openapi('UsuarioOperador')

  registro.registerPath({
    method: 'post',
    path: '/operador/sesion/codigo',
    tags,
    summary: '1. Pedir el código',
    description:
      'Pantalla "Inicia tu jornada". Responde siempre `202` con la misma forma, existan o no los datos: no permite averiguar si un documento está registrado. Si los datos son de un operador activo, envía un código de 4 dígitos que vence a los 5 minutos. Datos de prueba: CC `1000000001`, expedida `2010-05-14`, código `1234`.',
    request: cuerpo(
      z.object({
        tipo_documento: z.enum(['CC', 'PPT', 'PA']),
        numero: z.string().openapi({
          example: '1000000001',
          description: 'En `CC`, solo dígitos; en `PPT` y `PA`, de 3 a 20 caracteres alfanuméricos.'
        }),
        fecha_expedicion: z.string().openapi({ example: '2010-05-14', description: 'Formato `YYYY-MM-DD`.' })
      })
    ),
    responses: {
      202: json(
        z.object({
          solicitud: z.string().openapi({ example: 'k3j9x0a8s7d6f5g4' }),
          celular: z.string().openapi({ example: '***4521', description: 'Últimos 4 dígitos del celular.' }),
          canal: z.enum(['whatsapp', 'sms']),
          expira_en: z.string().openapi({ example: '2026-12-12T15:05:00.000Z' }),
          intentos_max: z.number().int().openapi({ example: 3 })
        }),
        'Solicitud creada (respuesta idéntica exista o no el operador).'
      ),
      400: datosInvalidos,
      429: limite
    }
  })

  registro.registerPath({
    method: 'post',
    path: '/operador/sesion/verificar',
    tags,
    summary: '2. Verificar el código',
    description:
      'Pantalla "Ingresa el código". Con un dispositivo aprobado devuelve el token de sesión (se muestra una sola vez). Un dispositivo nuevo queda pendiente de aprobación y no recibe sesión. Cada solicitud tiene 3 intentos; con 0 restantes la app vuelve a la pantalla 1. Dispositivo de prueba ya aprobado: `demo-dispositivo-00000000000001`.',
    request: cuerpo(
      z.object({
        solicitud: z.string().openapi({ example: 'k3j9x0a8s7d6f5g4' }),
        codigo: z.string().openapi({ example: '1234', description: '4 dígitos.' }),
        dispositivo: z.string().openapi({
          example: 'demo-dispositivo-00000000000001',
          description: 'Id de instalación de la app: 22 a 64 caracteres (letras, dígitos, `_` y `-`).'
        })
      })
    ),
    responses: {
      200: json(
        z.object({
          token: z.string().openapi({ example: 'vso_…' }),
          expira_en: z.string(),
          usuario: Usuario,
          jornada: z.object({ id: z.string() }).nullable()
        }),
        'Sesión creada. Vence al terminar la jornada, o a las 23:59 hora de Colombia si no hay jornada.'
      ),
      202: json(
        z.object({ estado: z.literal('pendiente_aprobacion') }),
        'Dispositivo nuevo o pendiente: espera aprobación y vuelve a pedir un código.'
      ),
      400: datosInvalidos,
      401: json(
        ErrorSchema.extend({ intentos_restantes: z.number().int().openapi({ example: 2 }) }),
        'Siempre igual sin importar el motivo (`codigo_invalido`, "Datos o código incorrectos.").'
      ),
      429: limite
    }
  })

  registro.registerPath({
    method: 'get',
    path: '/operador/sesion',
    tags,
    summary: 'Comprobar la sesión',
    description: 'Al volver la señal, confirma que la sesión siga vigente.',
    security: sesion,
    responses: {
      200: json(
        z.object({ usuario: Usuario, expira_en: z.string(), jornada_id: z.string().nullable() })
      ),
      401: sesionInvalida
    }
  })

  registro.registerPath({
    method: 'get',
    path: '/operador/jornada',
    tags,
    summary: '4–5. Jornada del día',
    description: 'Pantallas "Preparando tu jornada" e "Inicio": punto, apoyo y tope de amarillos.',
    security: sesion,
    responses: {
      200: json(
        z.object({
          jornada: z.object({
            id: z.string(),
            fecha: z.string(),
            hora_inicio: z.string().openapi({ example: '00:00' }),
            hora_fin: z.string().openapi({ example: '23:59' }),
            estado: z.string()
          }),
          punto: z.object({
            nombre: z.string().openapi({ example: 'Punto Centro' }),
            entidad: z.string().nullable().openapi({ example: 'Alcaldía de Cali' }),
            municipio: z.string().nullable()
          }),
          apoyo: z.object({
            nombre: z.string().openapi({ example: 'Mercado' }),
            cantidad_por_persona: z.number(),
            unidad: z.string().nullable()
          }),
          tope_amarillos: z.number().int().openapi({ example: 3 }),
          amarillos_usados: z.number().int().openapi({ example: 1 }),
          entregas_hoy: z.number().int(),
          compatibilidad_version: z.number().int().openapi({ example: 3 })
        })
      ),
      401: sesionInvalida,
      404: sinJornada
    }
  })

  registro.registerPath({
    method: 'get',
    path: '/operador/jornada/lista',
    tags,
    summary: '4. Lista cifrada del punto',
    description:
      'Para buscar sin señal: `clave = HMAC-SHA256(clave_lista, "TIPO:NUMERO")` en hexadecimal. Solo datos enmascarados: sin documentos completos, teléfonos, montos ni identificadores internos. Guárdela cifrada en el dispositivo.',
    security: sesion,
    responses: {
      200: json(
        z.object({
          jornada_id: z.string(),
          clave_lista: z.string(),
          version_compatibilidad: z.number().int(),
          entradas: z.array(
            z.object({
              clave: z.string(),
              nombre_enmascarado: z.string().openapi({ example: 'Mar** L***' }),
              documento_enmascarado: z.string(),
              historial: z.array(
                z.object({ tipo_apoyo: z.string(), entidad: z.string(), fecha: z.string() })
              )
            })
          )
        })
      ),
      401: sesionInvalida,
      404: sinJornada
    }
  })

  registro.registerPath({
    method: 'get',
    path: '/operador/compatibilidad',
    tags,
    summary: '4. Tabla de compatibilidad',
    description: 'Reglas de la versión de la jornada: qué resultado da recibir un apoyo habiendo recibido otro.',
    security: sesion,
    responses: {
      200: json(
        z.object({
          version: z.number().int().openapi({ example: 3 }),
          huella: z.string(),
          apoyos: z.array(z.object({ id: z.string(), nombre: z.string() })),
          reglas: z.array(
            z.object({ ya_recibio: z.string(), va_a_recibir: z.string(), resultado: z.string() })
          )
        })
      ),
      401: sesionInvalida,
      404: sinJornada
    }
  })

  registro.registerPath({
    method: 'post',
    path: '/operador/sesion/cerrar',
    tags,
    summary: 'Terminar jornada',
    description: 'Revoca la sesión de inmediato: la siguiente petición con ese token da 401.',
    security: sesion,
    responses: { 204: { description: 'Sesión cerrada, sin cuerpo.' }, 401: sesionInvalida }
  })
}
