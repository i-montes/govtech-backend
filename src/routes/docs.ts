import { Scalar } from '@scalar/hono-api-reference'
import { Hono } from 'hono'
import type { AppEnv } from '../types.ts'
import { datos } from './datos.ts'
import { registrarDocsInternas } from './docs-internas.ts'
import { registrarDocsOperador } from './docs-operador.ts'
import { registrarDocsPanel } from './docs-panel.ts'

/** `GET /v1/openapi.json` (sin token ni límite por IP) y `GET /docs` (UI de Scalar). */
export const docs = new Hono<AppEnv>()

const registro = datos.openAPIRegistry

registro.registerComponent('securitySchemes', 'bearer', {
  type: 'http',
  scheme: 'bearer',
  description: 'Token `vrd_…` obtenido al verificar el correo. Ver /docs y docs/api.md.'
})

registrarDocsOperador(registro)
registrarDocsPanel(registro)
registrarDocsInternas(registro)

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
