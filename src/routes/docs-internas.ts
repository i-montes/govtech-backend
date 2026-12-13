import { z } from '@hono/zod-openapi'
import {
  CANALES_REPORTE,
  adminTokenSchema,
  beneficiarioSchema,
  entregaSchema,
  reporteSchema
} from '../lib/validators.ts'
import { MAX_CUERPO, MAX_FILAS, TIPOS_IMPORT } from '../services/importar.ts'
import { ErrorSchema } from './v1/comun.ts'
import type { Registro } from './docs-operador.ts'

/**
 * Documenta en /docs las rutas de administración, las internas (scope `interno`), el webhook de
 * WhatsApp y `/health`. Son rutas Hono normales, no OpenAPIHono: estos esquemas describen lo que
 * validan y devuelven los handlers, y reutilizan los esquemas zod exportados.
 */
export function registrarDocsInternas(registro: Registro) {
  registro.registerComponent('securitySchemes', 'adminToken', {
    type: 'http',
    scheme: 'bearer',
    description:
      'Valor del secreto `ADMIN_TOKEN` del Worker (no es un token `vrd_`). Sin él, o si no coincide: `401 token_invalido`.'
  })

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

  // ------------------------------------------------------------ Administración
  const tagAdmin = ['Administración']
  const admin = [{ adminToken: [] }]
  const adminNoAutorizado = error('`ADMIN_TOKEN` ausente o incorrecto (`token_invalido`).')
  const limiteIp = error('Límite por IP (`limite_ip`).')
  const noGuardar = { 'Cache-Control': { description: 'Siempre `no-store`.', schema: { type: 'string' as const } } }
  const idParam = (example: string, description: string) =>
    z.object({ id: z.string().openapi({ param: { name: 'id', in: 'path' }, example, description }) })
  const consumidorId = idParam('cons_6f1c0d7e-0000-4000-8000-000000000000', 'Id del consumidor (`cons_…`).')
  const consumidorNoExiste = error('No existe el consumidor (`consumidor_no_encontrado`).')
  const dispositivoId = idParam('k3j9x0a8s7d6f5g4', 'Id del dispositivo (letras, dígitos, `_` y `-`, hasta 64).')
  const dispositivoErrores = {
    401: adminNoAutorizado,
    404: error('No existe el dispositivo (`dispositivo_no_encontrado`).'),
    409: error('El dispositivo no está pendiente de aprobación (`dispositivo_no_pendiente`).'),
    429: limiteIp
  }
  const TokenEmitido = z
    .object({
      token: z.string().openapi({ example: 'vrd_…', description: 'Se muestra una sola vez.' }),
      token_id: z.string(),
      consumidor_id: z.string(),
      aviso: z.string().openapi({ example: 'Guárdalo: no se volverá a mostrar.' })
    })
    .openapi('TokenEmitido')

  registro.registerPath({
    method: 'post',
    path: '/admin/tokens',
    tags: tagAdmin,
    summary: 'Crear un token para un funcionario',
    description:
      'Alta de funcionarios: crea un consumidor `activo` (o reutiliza el que tenga ese correo; uno `pendiente` pasa a `activo`) y emite un token con los `scopes` pedidos (`publico`, `interno`, `admin`). El scope `admin` está reservado: hoy ninguna ruta lo exige. El correo se normaliza (sin espacios y en minúsculas). La respuesta lleva `Cache-Control: no-store`.',
    security: admin,
    request: cuerpo(adminTokenSchema),
    responses: {
      201: { ...json(TokenEmitido, 'Token emitido.'), headers: noGuardar },
      400: error('Cuerpo inválido (`solicitud_invalida`).'),
      401: adminNoAutorizado,
      409: error('El consumidor está suspendido (`consumidor_suspendido`).'),
      429: limiteIp
    }
  })

  registro.registerPath({
    method: 'get',
    path: '/admin/consumidores',
    tags: tagAdmin,
    summary: 'Buscar un consumidor por correo',
    description:
      'Devuelve el consumidor y todos sus tokens, también los revocados, sin hashes. El correo se normaliza como en el registro. Respuesta con `Cache-Control: no-store`.',
    security: admin,
    request: {
      query: z.object({
        correo: z.string().openapi({ example: 'funcionario@alcaldia.gov.co', description: 'Correo válido, hasta 254 caracteres.' })
      })
    },
    responses: {
      200: json(
        z.object({
          id: z.string(),
          estado: z.enum(['pendiente', 'activo', 'suspendido']),
          tokens: z.array(
            z.object({
              id: z.string(),
              nombre: z.string().nullable(),
              creado_en: z.string(),
              revocado_en: z.string().nullable()
            })
          )
        })
      ),
      400: error('Falta `correo` o no es válido (`solicitud_invalida`).'),
      401: adminNoAutorizado,
      404: consumidorNoExiste,
      429: limiteIp
    }
  })

  registro.registerPath({
    method: 'post',
    path: '/admin/tokens/{id}/revocar',
    tags: tagAdmin,
    summary: 'Revocar un token',
    description:
      'Deja de funcionar de inmediato, también desde la caché. Idempotente: responde 200 aunque ya estuviera revocado.',
    security: admin,
    request: { params: idParam('a1b2c3d4e5f6g7h8', 'Id del token: 16 caracteres `[a-z0-9]` (el `token_id`, no el secreto).') },
    responses: {
      200: json(z.object({ revocado: z.literal(true) })),
      401: adminNoAutorizado,
      404: error('No existe el token (`token_no_encontrado`).'),
      429: limiteIp
    }
  })

  registro.registerPath({
    method: 'post',
    path: '/admin/consumidores/{id}/suspender',
    tags: tagAdmin,
    summary: 'Suspender un consumidor',
    description: 'Estado `suspendido`, revoca todos sus tokens e invalida su caché.',
    security: admin,
    request: { params: consumidorId },
    responses: {
      200: json(z.object({ id: z.string(), estado: z.literal('suspendido'), tokens_revocados: z.number().int() })),
      401: adminNoAutorizado,
      404: consumidorNoExiste,
      429: limiteIp
    }
  })

  registro.registerPath({
    method: 'post',
    path: '/admin/consumidores/{id}/reactivar',
    tags: tagAdmin,
    summary: 'Reactivar un consumidor',
    description: 'Estado `activo`. Sus tokens revocados siguen revocados: para darle uno nuevo, `reemitir`.',
    security: admin,
    request: { params: consumidorId },
    responses: {
      200: json(z.object({ id: z.string(), estado: z.literal('activo') })),
      401: adminNoAutorizado,
      404: consumidorNoExiste,
      429: limiteIp
    }
  })

  registro.registerPath({
    method: 'post',
    path: '/admin/consumidores/{id}/reemitir',
    tags: tagAdmin,
    summary: 'Reemitir el token de un consumidor',
    description:
      'Recuperación de cuenta: revoca todos sus tokens y emite uno con los scopes y el nombre del más reciente (`["publico"]` si no tenía). Un consumidor `pendiente` queda `activo`. Respuesta con `Cache-Control: no-store`.',
    security: admin,
    request: { params: consumidorId },
    responses: {
      200: { ...json(TokenEmitido, 'Token nuevo.'), headers: noGuardar },
      401: adminNoAutorizado,
      404: consumidorNoExiste,
      409: error('El consumidor está suspendido (`consumidor_suspendido`); primero `reactivar`.'),
      429: limiteIp
    }
  })

  registro.registerPath({
    method: 'get',
    path: '/admin/dispositivos',
    tags: tagAdmin,
    summary: 'Listar dispositivos de operadores',
    description:
      'Dispositivos por estado (`pendiente` por defecto), sin la huella. Ruta provisional hasta que exista el panel del funcionario. Respuesta con `Cache-Control: no-store`.',
    security: admin,
    request: {
      query: z.object({
        estado: z.enum(['pendiente', 'aprobado', 'rechazado', 'desactivado']).default('pendiente')
      })
    },
    responses: {
      200: json(
        z.array(
          z.object({
            id: z.string(),
            usuario: z.object({
              id: z.string(),
              nombre: z.string(),
              entidad: z.string().nullable()
            }),
            estado: z.enum(['pendiente', 'aprobado', 'rechazado', 'desactivado']),
            creado_en: z.string()
          })
        )
      ),
      400: error('`estado` no es uno de los permitidos (`solicitud_invalida`).'),
      401: adminNoAutorizado,
      429: limiteIp
    }
  })

  registro.registerPath({
    method: 'post',
    path: '/admin/dispositivos/{id}/aprobar',
    tags: tagAdmin,
    summary: 'Aprobar un dispositivo',
    description:
      'Aprueba un dispositivo `pendiente`, desactiva los demás aprobados del usuario y revoca las sesiones vivas de esos otros dispositivos, con efecto en la petición siguiente. Reintentable: si ya estaba `aprobado` repite la desactivación y la revocación, que son idempotentes, y responde 409.',
    security: admin,
    request: { params: dispositivoId },
    responses: {
      200: json(z.object({ id: z.string(), estado: z.literal('aprobado'), sesiones_revocadas: z.number().int() })),
      ...dispositivoErrores
    }
  })

  registro.registerPath({
    method: 'post',
    path: '/admin/dispositivos/{id}/rechazar',
    tags: tagAdmin,
    summary: 'Rechazar un dispositivo',
    description: 'Pasa un dispositivo `pendiente` a `rechazado`.',
    security: admin,
    request: { params: dispositivoId },
    responses: {
      200: json(z.object({ id: z.string(), estado: z.literal('rechazado') })),
      ...dispositivoErrores
    }
  })

  registro.registerPath({
    method: 'post',
    path: '/admin/usuarios/{id}/desactivar',
    tags: tagAdmin,
    summary: 'Desactivar a un usuario',
    description:
      'Desactiva al usuario (operador o cuenta del panel) y revoca todas sus sesiones vivas, `vso_…` y `vsp_…`: la siguiente petición con su token da 401 `sesion_invalida`. `sesiones_revocadas` suma las de ambos tipos.',
    security: admin,
    request: { params: idParam('usr_demo_a', 'Id del usuario (operador o del panel; letras, dígitos, `_` y `-`, hasta 64).') },
    responses: {
      200: json(z.object({ id: z.string(), estado: z.literal('desactivado'), sesiones_revocadas: z.number().int() })),
      401: adminNoAutorizado,
      404: error('No existe el usuario (`usuario_no_encontrado`).'),
      429: limiteIp
    }
  })

  registro.registerPath({
    method: 'post',
    path: '/admin/panel/cuentas',
    tags: tagAdmin,
    summary: 'Crear una cuenta del panel',
    description:
      'Alta provisional de una cuenta real (no demo) de `funcionario` (con `entidad_id`) o `veeduria`. Responde con `Cache-Control: no-store`. El correo, el teléfono (E.164) y el documento no pueden repetirse.',
    security: admin,
    request: cuerpo(
      z.object({
        nombre: z.string().openapi({ example: 'Funcionaria Prueba' }),
        correo: z.string().openapi({ example: 'funcionaria@cali.gov.co' }),
        rol: z.enum(['funcionario', 'veeduria']),
        entidad_id: z.string().optional().openapi({ example: 'ent_cali', description: 'Obligatorio para `funcionario`.' }),
        telefono: z.string().openapi({ example: '+573000009101', description: 'Formato E.164.' }),
        tipo_documento: z.enum(['CC', 'PPT', 'PA']),
        numero: z.string().openapi({ example: '1000000201' }),
        fecha_expedicion: z.string().openapi({ example: '2012-06-15', description: 'Formato `YYYY-MM-DD`.' })
      })
    ),
    responses: {
      201: json(z.object({ id: z.string() }), 'Cuenta creada.'),
      400: error('Cuerpo inválido, rol no permitido o falta `entidad_id` (`solicitud_invalida`).'),
      401: adminNoAutorizado,
      404: error('No existe la entidad (`entidad_no_encontrada`).'),
      409: error('Ya existe una cuenta con ese correo, teléfono o documento (`cuenta_existente`).'),
      429: limiteIp
    }
  })

  registro.registerPath({
    method: 'post',
    path: '/admin/demo/sembrar',
    tags: tagAdmin,
    summary: 'Sembrar los datos de la demo',
    description:
      'Crea, de forma idempotente, los datos de ejemplo del operador, las cuentas demo del panel y la jornada de hoy (hora de Colombia), y restaura el estado de las cuentas demo. Sin cuerpo. El cron diario hace lo mismo a las 00:05.',
    security: admin,
    responses: {
      200: json(
        z.object({
          jornada_id: z.string(),
          creadas: z.number().int().openapi({ description: 'Filas insertadas en esta llamada; 0 si ya existían.' })
        })
      ),
      401: adminNoAutorizado,
      429: limiteIp
    }
  })

  // ------------------------------------------------------------ Interno
  const tagInterno = ['Interno']
  const bearer = [{ bearer: [] }]
  const erroresToken = {
    401: error('Token ausente, mal formado, desconocido o revocado (`token_invalido`).'),
    403: error('El token no tiene el scope `interno` (`scope_insuficiente`).'),
    429: error('Límite por IP o por token (`limite_ip`, `limite_token`). No hay cuota diaria.')
  }
  const solicitudInvalida = (d: string) => error(d)
  const idProtegido = z.object({
    id: z.string().openapi({
      param: { name: 'id', in: 'path' },
      example: 'a'.repeat(64),
      description: '`id_protegido`: 64 caracteres hexadecimales en minúscula.'
    })
  })
  const Semaforo = z
    .object({
      color: z.enum(['verde', 'amarillo', 'rojo']),
      razones: z.array(z.string()).openapi({ example: ['Ayuda en disputa'] })
    })
    .openapi('Semaforo')

  const filasImport = z
    .array(z.record(z.string(), z.union([z.string(), z.number(), z.null()])))
    .max(MAX_FILAS)
    .openapi({ description: 'Arreglo de objetos planos (sin objetos ni arreglos anidados); las llaves son las columnas de la tabla.' })

  registro.registerPath({
    method: 'post',
    path: '/import',
    tags: tagInterno,
    summary: 'Importar entidades, programas, ayudas o contratos',
    description: `Importa un lote desde CSV o JSON. El cuerpo es el archivo mismo (no multipart), con \`Content-Type\` \`text/csv\` (UTF-8, encabezado en la primera fila) o \`application/json\`; otro tipo da 415. Máximo ${MAX_CUERPO / 1024 / 1024} MB y ${MAX_FILAS} filas. Antes de guardar nada se rechazan columnas ajenas a la tabla (las de datos personales dan \`columnas_prohibidas\`), JSON anidado y exceso de filas. Luego guarda el crudo en R2, marca la fuente como descargada y hace upsert por clave primaria. Las filas inválidas no abortan: se devuelven en \`errores\` (hasta 100; el total en \`errores_total\`). En ayudas, el upsert nunca cambia \`estado\`, \`id_protegido\`, \`es_agregada\` ni \`n_beneficiarios\`.`,
    security: bearer,
    request: {
      query: z.object({
        tipo: z.enum(TIPOS_IMPORT),
        fuente_id: z.string().openapi({ example: 'fuente_secop', description: 'Id de una fuente existente (1 a 200 caracteres).' })
      }),
      body: {
        required: true,
        content: {
          'text/csv': {
            schema: z.string().openapi({ example: 'id,nombre,tipo\nent_1,Alcaldía de Cali,alcaldia\n' })
          },
          'application/json': { schema: filasImport }
        }
      }
    },
    responses: {
      200: json(
        z.object({
          insertados: z.number().int(),
          actualizados: z.number().int(),
          errores: z.array(z.object({ fila: z.number().int(), mensaje: z.string() })),
          errores_total: z.number().int(),
          fuente: z.object({ id: z.string(), sha256: z.string(), llave: z.string().openapi({ description: 'Llave del crudo en R2.' }) })
        }),
        'Importación terminada (puede traer errores por fila).'
      ),
      400: solicitudInvalida(
        'Códigos: `solicitud_invalida` (parámetros, UTF-8, CSV mal formado o JSON que no es un arreglo de objetos), `formato_invalido` (JSON anidado), `columnas_prohibidas`, `columnas_desconocidas`, `fuente_desconocida`.'
      ),
      ...erroresToken,
      413: error('Cuerpo de más de 5 MB (`cuerpo_demasiado_grande`) o de más de 500 filas (`demasiadas_filas`).'),
      415: error('El `Content-Type` no es `text/csv` ni `application/json` (`tipo_de_contenido_no_soportado`).')
    }
  })

  registro.registerPath({
    method: 'post',
    path: '/beneficiarios',
    tags: tagInterno,
    summary: 'Registrar un beneficiario',
    description:
      'Alta idempotente: el mismo documento da siempre el mismo `id_protegido` (201 la primera vez, 200 después). El documento, el nombre y el teléfono no se guardan en claro ni se devuelven. ' +
      '`fecha_expedicion` (`AAAA-MM-DD`) sólo se guarda como HMAC atado al documento: sin ella la persona no puede consultar sus ayudas por WhatsApp, porque la consulta exige que cuadren documento, fecha de expedición y teléfono.',
    security: bearer,
    request: cuerpo(beneficiarioSchema),
    responses: {
      201: json(
        z.object({
          id_protegido: z.string(),
          posibles_duplicados: z.number().int().openapi({ description: 'Duplicados pendientes de revisión.' })
        }),
        'Beneficiario nuevo.'
      ),
      200: json(
        z.object({ id_protegido: z.string(), posibles_duplicados: z.number().int() }),
        'Ya existía.'
      ),
      400: solicitudInvalida('Cuerpo inválido (`solicitud_invalida`).'),
      ...erroresToken
    }
  })

  registro.registerPath({
    method: 'get',
    path: '/beneficiarios/{id}/estado',
    tags: tagInterno,
    summary: 'Estado de un beneficiario',
    description: 'Municipio, comuna, ayudas y semáforo. Nunca devuelve el nombre ni el teléfono.',
    security: bearer,
    request: { params: idProtegido },
    responses: {
      200: json(
        z.object({
          id_protegido: z.string(),
          municipio: z.string(),
          comuna: z.string().nullable(),
          ayudas: z.array(
            z.object({
              id: z.string(),
              entidad_id: z.string(),
              programa_id: z.string().nullable(),
              monto: z.number().nullable(),
              fecha: z.string().nullable(),
              estado: z.string()
            })
          ),
          semaforo: Semaforo
        })
      ),
      400: solicitudInvalida('`id_protegido` mal formado (`solicitud_invalida`).'),
      ...erroresToken,
      404: error('No existe el beneficiario (`no_encontrado`).')
    }
  })

  registro.registerPath({
    method: 'post',
    path: '/entregas',
    tags: tagInterno,
    summary: 'Registrar una entrega de ayuda',
    description:
      'Crea una ayuda en estado `reportada`. Una ayuda individual (`es_agregada` 0) exige `id_protegido` y no admite `n_beneficiarios`; una agregada (`es_agregada` 1) exige `n_beneficiarios` y no admite `id_protegido`. Las referencias se validan antes de insertar.',
    security: bearer,
    request: cuerpo(entregaSchema),
    responses: {
      201: json(z.object({ id: z.string().openapi({ example: 'ayu_…' }) }), 'Ayuda creada.'),
      400: solicitudInvalida(
        'Cuerpo inválido (`solicitud_invalida`) o la entidad, el programa o el beneficiario no existen (`referencia_invalida`).'
      ),
      ...erroresToken
    }
  })

  registro.registerPath({
    method: 'get',
    path: '/semaforo/{id_protegido}',
    tags: tagInterno,
    summary: 'Semáforo de un beneficiario',
    description:
      'Solo `{ color, razones }`, sin montos ni nombres. Rojo: alerta alta abierta o confirmación "nada"; amarillo: confirmación "menos", ayuda en disputa, duplicados pendientes o ayuda reportada hace más de 30 días sin confirmar; verde: el resto.',
    security: bearer,
    request: {
      params: z.object({
        id_protegido: z.string().openapi({
          param: { name: 'id_protegido', in: 'path' },
          example: 'a'.repeat(64),
          description: '64 caracteres hexadecimales en minúscula.'
        })
      })
    },
    responses: {
      200: json(Semaforo),
      400: solicitudInvalida('`id_protegido` mal formado (`solicitud_invalida`).'),
      ...erroresToken,
      404: error('No existe el beneficiario (`no_encontrado`).')
    }
  })

  registro.registerPath({
    method: 'post',
    path: '/alertas/contratos/{id}/evaluar',
    tags: tagInterno,
    summary: 'Evaluar las alertas de un contrato',
    description:
      'Evalúa las reglas del contrato e inserta las alertas nuevas. Idempotente: repetirla no duplica alertas. Sin cuerpo.',
    security: bearer,
    request: {
      params: z.object({
        id: z.string().openapi({
          param: { name: 'id', in: 'path' },
          example: 'CO1.PCCNTR.123456',
          description: 'Id del contrato: 1 a 100 caracteres (letras, dígitos, `.`, `_` y `-`).'
        })
      })
    },
    responses: {
      200: json(z.object({ nuevas: z.number().int().openapi({ description: 'Alertas insertadas en esta evaluación.' }) })),
      400: solicitudInvalida('Id con formato no válido (`solicitud_invalida`).'),
      ...erroresToken,
      404: error('No existe el contrato (`no_encontrado`).')
    }
  })

  registro.registerPath({
    method: 'post',
    path: '/reportes',
    tags: tagInterno,
    summary: 'Crear un reporte ciudadano',
    description: `Crea un reporte \`nuevo\` (canal: ${CANALES_REPORTE.join(', ')}). El teléfono solo se guarda como hash y el texto no se devuelve ni se registra. Las referencias se validan antes de insertar.`,
    security: bearer,
    request: cuerpo(reporteSchema),
    responses: {
      201: json(z.object({ id: z.number().int().openapi({ description: 'Id del reporte.' }) }), 'Reporte creado.'),
      400: solicitudInvalida(
        'Cuerpo inválido (`solicitud_invalida`) o el programa o la ayuda no existen (`referencia_invalida`).'
      ),
      ...erroresToken
    }
  })

  // ------------------------------------------------------------ Webhooks
  const tagWebhooks = ['Webhooks']

  registro.registerPath({
    method: 'get',
    path: '/webhook/whatsapp',
    tags: tagWebhooks,
    summary: 'Verificación del webhook (Meta)',
    description:
      'Verificación que hace Meta al registrar el webhook. Sin token `vrd_`: se autentica con `hub.verify_token`, que debe coincidir con `WHATSAPP_VERIFY_TOKEN` (comparación en tiempo constante), y `hub.mode=subscribe`. Devuelve `hub.challenge` como texto plano.',
    request: {
      query: z.object({
        'hub.mode': z.literal('subscribe'),
        'hub.verify_token': z.string().openapi({ description: 'Debe ser igual a `WHATSAPP_VERIFY_TOKEN`.' }),
        'hub.challenge': z.string().openapi({ example: '1158201444', description: 'Texto que se devuelve tal cual.' })
      })
    },
    responses: {
      200: {
        description: 'Verificación aceptada: el valor de `hub.challenge`.',
        content: { 'text/plain': { schema: z.string().openapi({ example: '1158201444' }) } }
      },
      400: error('`hub.challenge` ausente o con formato no válido (`solicitud_invalida`).'),
      403: error('Modo o token de verificación incorrectos, o `WHATSAPP_VERIFY_TOKEN` sin configurar (`prohibido`).'),
      429: limiteIp
    }
  })

  registro.registerPath({
    method: 'post',
    path: '/webhook/whatsapp',
    tags: tagWebhooks,
    summary: 'Recibir mensajes de WhatsApp (Meta)',
    description:
      'Notificaciones de Meta. Sin token `vrd_`: se autentica con la firma HMAC-SHA256 del cuerpo crudo en el header `X-Hub-Signature-256` (`sha256=<hex>`), calculada con `WHATSAPP_APP_SECRET`. Tope de 256 KB. Responde 200 de inmediato; el procesamiento sigue en segundo plano y un fallo allí no cambia la respuesta.',
    request: {
      headers: z.object({
        'x-hub-signature-256': z.string().openapi({ example: 'sha256=…', description: 'Firma del cuerpo crudo.' })
      }),
      body: {
        required: true,
        content: {
          'application/json': {
            schema: z
              .object({})
              .passthrough()
              .openapi({ description: 'Payload de la API de WhatsApp Cloud (objeto `whatsapp_business_account`); se pasa tal cual al procesador.' })
          }
        }
      }
    },
    responses: {
      200: json(z.object({ ok: z.literal(true) }), 'Recibido.'),
      400: error('El cuerpo no es UTF-8 ni JSON válido (`solicitud_invalida`).'),
      401: error('Firma ausente o inválida (`firma_invalida`).'),
      413: error('Cuerpo de más de 256 KB (`cuerpo_demasiado_grande`).'),
      429: limiteIp
    }
  })

  // ------------------------------------------------------------ Servicio
  registro.registerPath({
    method: 'get',
    path: '/health',
    tags: ['Servicio'],
    summary: 'Estado del servicio',
    description: 'Comprobación de vida. Sin token ni límite por IP.',
    responses: {
      200: json(z.object({ servicio: z.literal('Verídia'), ok: z.literal(true) }))
    }
  })
}
