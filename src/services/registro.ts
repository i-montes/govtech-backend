import { randomToken, sha256Hex } from '../lib/crypto.ts'
import { ApiError, resumenError } from '../lib/errors.ts'
import { codigoValido } from '../lib/validators.ts'
import {
  activarConsumidor,
  consumirCodigo,
  idsTokensDeConsumidor,
  obtenerConsumidorPorCorreo,
  prepararRegistro
} from '../db/queries.ts'
import { enviarCorreo } from './correo.ts'
import { emitirToken } from './tokens.ts'

export const MENSAJE_REGISTRO = 'Si el correo es válido, recibirás un enlace de verificación.'
export const AVISO_TOKEN = 'Guárdalo: no se volverá a mostrar.'

export type DatosRegistro = {
  nombre: string
  correo: string // ya normalizado por el schema
  organizacion?: string
  uso: string
}

/**
 * Alta o reenvío. Hace el mismo trabajo (1 SELECT, 1 batch de 3 sentencias, 1 correo) tanto si
 * el correo es nuevo, como si está pendiente o ya tiene acceso, para no revelar cuál es el caso.
 */
export async function registrar(env: Env, d: DatosRegistro): Promise<void> {
  const existente = await obtenerConsumidorPorCorreo(env, d.correo)
  const yaTieneAcceso = existente !== null && existente.estado !== 'pendiente'

  const codigo = randomToken(24)
  await prepararRegistro(env, {
    idNuevo: `cons_${crypto.randomUUID()}`,
    nombre: d.nombre,
    correo: d.correo,
    organizacion: d.organizacion,
    uso: d.uso,
    codigoHash: await sha256Hex(codigo),
    codigoInerte: yaTieneAcceso
  })

  const base = env.BASE_URL.replace(/\/+$/, '')
  const correo = yaTieneAcceso
    ? {
        asunto: 'Tu acceso a la API de Verídia',
        texto:
          'Recibimos una solicitud de registro para este correo, pero ya existe una cuenta de la ' +
          'API de Verídia asociada a él, así que no se generó un token nuevo.\n\n' +
          'Si no fuiste tú, ignora este mensaje.'
      }
    : {
        asunto: 'Verifica tu correo para la API de Verídia',
        texto:
          'Para activar tu acceso a la API de Verídia abre este enlace y confirma (vence en 30 minutos):\n\n' +
          `${base}/v1/registro/verificar?codigo=${codigo}\n\n` +
          'Si no fuiste tú, ignora este mensaje.'
      }

  try {
    await enviarCorreo(env, { para: d.correo, ...correo })
  } catch (err) {
    // La respuesta no debe cambiar si el envío falla. Solo nombre y código del error: su mensaje
    // podría traer el destinatario o el texto del correo, que lleva el enlace con el código.
    console.error('registro: no se pudo enviar el correo:', resumenError(err))
  }
}

const codigoInvalido = () =>
  new ApiError(400, 'codigo_invalido', 'El código de verificación no es válido o ya venció.')

/** Consume el código, activa al consumidor y le emite su primer token `publico`. */
export async function verificarCodigo(
  env: Env,
  codigo: string | undefined
): Promise<{ token: string }> {
  if (!codigoValido(codigo)) throw codigoInvalido()
  const consumidorId = await consumirCodigo(env, await sha256Hex(codigo))
  if (!consumidorId) throw codigoInvalido()
  if (!(await activarConsumidor(env, consumidorId))) throw codigoInvalido()

  // Ningún token de este consumidor debe seguir en caché con el estado anterior.
  const ids = await idsTokensDeConsumidor(env, consumidorId)
  await Promise.all(ids.map((id) => env.CACHE.delete(`tok:${id}`)))

  const { token } = await emitirToken(env, consumidorId, ['publico'], 'token inicial')
  return { token }
}
