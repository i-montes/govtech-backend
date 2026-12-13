import { z } from '@hono/zod-openapi'
import type { Registro } from './docs-operador.ts'
import { ErrorSchema } from './v1/comun.ts'

/**
 * Documenta en /docs el canal de WhatsApp por Twilio: webhooks, avisos y seguimiento de confirmaciones (scope
 * `interno`) y el enlace público del botón «Continuar en WhatsApp». Ver
 * docs/superpowers/specs/2026-12-13-whatsapp-twilio-design.md.
 */
export function registrarDocsWhatsapp(registro: Registro) {
  registro.registerComponent('securitySchemes', 'twilioBasic', {
    type: 'http',
    scheme: 'basic',
    description: 'Usuario `twilio` y clave `TWILIO_WEBHOOK_CLAVE`, puestos en la URL del webhook configurada en Twilio.'
  })
  const error = (description: string) => ({ description, content: { 'application/json': { schema: ErrorSchema } } })
  const json = <T extends z.ZodType>(schema: T, description = 'OK') => ({ description, content: { 'application/json': { schema } } })
  const form = <T extends z.ZodType>(schema: T) => ({
    body: { required: true, content: { 'application/x-www-form-urlencoded': { schema } } }
  })
  const erroresToken = {
    401: error('Token ausente o inválido (`token_invalido`).'),
    403: error('El token no tiene scope `interno` (`scope_insuficiente`).'),
    429: error('Límite por IP, por token o cuota diaria.')
  }
  const interno = { tags: ['Interno'], security: [{ bearer: [] }] }
  const webhook = { tags: ['Webhooks'], security: [{ twilioBasic: [] }] }
  const pag = {
    pagina: z.number().int().min(1).optional(),
    por_pagina: z.number().int().min(1).max(200).optional().openapi({ description: 'De 1 a 200; por defecto 50.' })
  }

  registro.registerPath({
    method: 'post',
    path: '/webhook/twilio',
    ...webhook,
    summary: 'Mensajes entrantes de WhatsApp (Twilio)',
    description:
      'Lo que escribe un beneficiario: respuesta a un aviso de pago (botón `respuesta_todo` / `respuesta_menos` / `respuesta_nada` ' +
      'o texto TODO, MENOS [monto], NADA), consulta de ayudas (CONSULTAR y luego tipo y número de documento), BAJA (no más avisos) ' +
      'o cualquier otra cosa (reporte ciudadano). Responde de inmediato con TwiML vacío; las respuestas al beneficiario salen por ' +
      'la API de Twilio. Idempotente por `MessageSid`. Ni el teléfono, ni el documento, ni el texto se guardan o se registran.',
    request: form(
      z.object({
        MessageSid: z.string().openapi({ example: 'SM0123456789abcdef0123456789abcdef' }),
        From: z.string().openapi({ example: 'whatsapp:+573001234567' }),
        Body: z.string(),
        ButtonPayload: z.string().optional().openapi({ description: 'Id del botón de la plantilla pulsado.' })
      })
    ),
    responses: {
      200: { description: 'TwiML vacío (`text/xml`).' },
      401: error('Sin Basic o clave errada (`no_autorizado`), con `WWW-Authenticate: Basic`: Twilio sólo envía la clave tras ese desafío.'),
      413: error('Cuerpo de más de 64 KB.')
    }
  })

  registro.registerPath({
    method: 'post',
    path: '/webhook/twilio/estado',
    ...webhook,
    summary: 'Estado de un mensaje enviado (Twilio)',
    description: '`MessageStatus` (`sent`, `delivered`, `read`, `failed`, `undelivered`) → `notificaciones.estado`. Nunca retrocede de leído a entregado.',
    request: form(z.object({ MessageSid: z.string(), MessageStatus: z.string(), ErrorCode: z.string().optional() })),
    responses: { 204: { description: 'Recibido.' }, 401: error('Sin Basic o clave errada (`no_autorizado`), con `WWW-Authenticate: Basic`: Twilio sólo envía la clave tras ese desafío.') }
  })

  registro.registerPath({
    method: 'post',
    path: '/notificaciones/ayudas/{id}',
    ...interno,
    summary: 'Enviar el aviso de una ayuda',
    description:
      'Empieza el seguimiento de una ayuda individual real (si no lo tenía) y envía el aviso que le toque: el de pago la primera vez, ' +
      'un recordatorio después. Nunca entre las 9:00 p. m. y las 5:00 a. m. de Colombia: en esa franja queda `reprogramado`.',
    request: { params: z.object({ id: z.string().openapi({ param: { name: 'id', in: 'path' }, example: 'ayu_abc123' }) }) },
    responses: {
      200: json(z.object({
        ayuda_id: z.string(),
        seguimiento: z.enum(['pendiente', 'confirmada', 'sin_respuesta', 'sin_telefono', 'revocado']),
        envio: z.enum(['enviado', 'reprogramado', 'sin_respuesta', 'omitido', 'fallido'])
      })),
      400: error('Id con formato no válido (`solicitud_invalida`).'),
      404: error('La ayuda no existe o no es individual de un beneficiario real (`no_encontrado`).'),
      ...erroresToken
    }
  })

  registro.registerPath({
    method: 'get',
    path: '/notificaciones',
    ...interno,
    summary: 'Mensajes de WhatsApp enviados',
    description: 'Cada envío con su tipo, plantilla y estado. Sin teléfono ni texto. Paginado.',
    request: {
      query: z.object({
        ayuda_id: z.string().optional(),
        tipo: z.enum(['pago_registrado', 'recordatorio', 'acuse', 'respuesta_consulta']).optional(),
        estado: z.enum(['en_cola', 'enviado', 'entregado', 'leido', 'fallido', 'simulado']).optional(),
        ...pag
      })
    },
    responses: { 200: { description: '`{ pagina, por_pagina, total, datos }`' }, ...erroresToken }
  })

  registro.registerPath({
    method: 'get',
    path: '/confirmaciones/seguimiento',
    ...interno,
    summary: 'Seguimiento de confirmaciones',
    description:
      'Ayudas avisadas con su estado (`pendiente`, `confirmada`, `sin_respuesta`, `sin_telefono`, `revocado`), cuántos avisos ' +
      'llevan y cuándo sale el siguiente (24 h después del anterior, nunca de 9 p. m. a 5 a. m.); más los totales por estado.',
    request: { query: z.object({ estado: z.enum(['pendiente', 'confirmada', 'sin_respuesta', 'sin_telefono', 'revocado']).optional(), ...pag }) },
    responses: { 200: { description: '`{ por_estado, pagina, por_pagina, total, datos }`' }, ...erroresToken }
  })

  registro.registerPath({
    method: 'post',
    path: '/public/whatsapp/consulta',
    tags: ['Portal (público)'],
    summary: 'Consulta ciudadana: código de un solo uso para WhatsApp',
    description:
      'El formulario del portal manda tipo de documento, número y fecha de expedición y recibe un código de 6 caracteres ' +
      'y el enlace `wa.me` con el mensaje «CONSULTAR <código>». Ni el documento ni la fecha van en el enlace ni se ' +
      'guardan: en KV quedan 15 minutos el `id_protegido` y el HMAC de la fecha. Responde igual exista o no la persona; ' +
      'el bot responde con las ayudas sólo si cuadran el documento, la fecha de expedición y el número de WhatsApp ' +
      'inscritos. Un solo uso. Sin token; 10 por minuto e IP (`limite_consulta`).',
    request: {
      body: {
        content: {
          'application/json': {
            schema: z.object({
              tipo_documento: z.enum(['CC', 'CE', 'TI', 'PEP', 'PPT', 'PA']),
              numero_documento: z.string().openapi({ example: '1144123456' }),
              fecha_expedicion: z.string().openapi({ example: '2010-03-15', description: 'AAAA-MM-DD, desde 1900, no futura.' })
            })
          }
        }
      }
    },
    responses: {
      201: json(z.object({
        codigo: z.string().openapi({ example: 'K7M2QX' }),
        texto: z.string().openapi({ example: 'CONSULTAR K7M2QX' }),
        enlace: z.string().openapi({ example: 'https://wa.me/18555077533?text=CONSULTAR%20K7M2QX' }),
        vence_en_segundos: z.number().openapi({ example: 900 })
      })),
      400: { description: 'Datos con formato inválido.' },
      429: { description: '`limite_consulta`.' }
    }
  })

  registro.registerPath({
    method: 'get',
    path: '/public/whatsapp',
    tags: ['Portal (público)'],
    summary: 'Botón «Continuar en WhatsApp»',
    description: 'Número y enlace `wa.me` con el texto inicial de la consulta de ayudas. Sin token; caché de 5 minutos.',
    responses: {
      200: json(z.object({
        numero: z.string().openapi({ example: '+18555077533' }),
        enlace: z.string().openapi({ example: 'https://wa.me/18555077533?text=Consultar%20mis%20ayudas' }),
        texto_inicial: z.string()
      }))
    }
  })
}
