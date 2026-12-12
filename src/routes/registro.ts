import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import type { Context } from 'hono'
import { html } from 'hono/html'
import { ApiError } from '../lib/errors.ts'
import { alFallar, registroSchema } from '../lib/validators.ts'
import { AVISO_TOKEN, MENSAJE_REGISTRO, registrar, verificarCodigo } from '../services/registro.ts'
import { validarTurnstile } from '../services/turnstile.ts'
import type { AppEnv } from '../types.ts'

export const registro = new Hono<AppEnv>()

registro.post(
  '/',
  async (c, next) => {
    // Solo cf-connecting-ip: X-Forwarded-For lo controla el cliente.
    const ip = c.req.header('cf-connecting-ip') ?? 'desconocida'
    const { success } = await c.env.RL_REGISTRO.limit({ key: ip })
    if (!success) {
      throw new ApiError(
        429,
        'limite_registro',
        'Demasiadas solicitudes de registro. Intenta de nuevo en un minuto.',
        { 'Retry-After': '60' }
      )
    }
    await next()
  },
  zValidator(
    'json',
    registroSchema,
    alFallar({ turnstile: ['turnstile_invalido', 'La verificación anti-bots no es válida.'] })
  ),
  async (c) => {
    const d = c.req.valid('json')
    await validarTurnstile(c.env, d.turnstile, c.req.header('cf-connecting-ip'))
    await registrar(c.env, {
      nombre: d.nombre,
      correo: d.correo,
      organizacion: d.organizacion,
      uso: d.uso
    })
    return c.json({ mensaje: MENSAJE_REGISTRO }, 202)
  }
)

const PAGINA = (titulo: string, cuerpo: unknown) => html`<!doctype html>
<html lang="es">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex" />
    <title>${titulo}</title>
  </head>
  <body>
    <h1>${titulo}</h1>
    ${cuerpo}
  </body>
</html>`

const sinCache = (c: Context<AppEnv>) => {
  c.header('Cache-Control', 'no-store')
  c.header('Referrer-Policy', 'no-referrer')
}

/**
 * Sin efectos: solo muestra un formulario que envía el código por POST. Así un escáner de
 * enlaces que siga el GET del correo no consume el código ni recibe el token.
 */
registro.get('/verificar', (c) => {
  sinCache(c)
  const codigo = c.req.query('codigo') ?? ''
  return c.html(
    PAGINA(
      'Confirmar acceso a la API de Verídia',
      html`<form method="post" action="/v1/registro/verificar">
      <input type="hidden" name="codigo" value="${codigo}" />
      <button type="submit">Confirmar y obtener mi token</button>
    </form>`
    ),
    200
  )
})

/** Lee `codigo` de un cuerpo JSON o de formulario; cualquier otra cosa → undefined. */
async function leerCodigo(c: Context<AppEnv>): Promise<string | undefined> {
  try {
    const tipo = c.req.header('content-type') ?? ''
    const cuerpo: Record<string, unknown> = tipo.includes('application/json')
      ? await c.req.json()
      : await c.req.parseBody()
    return typeof cuerpo?.codigo === 'string' ? cuerpo.codigo : undefined
  } catch {
    return undefined
  }
}

/** Consume el código (UPDATE … RETURNING atómico) y entrega el token una sola vez. */
registro.post('/verificar', async (c) => {
  sinCache(c)
  const quiereHtml = (c.req.header('accept') ?? '').includes('text/html')
  const codigo = await leerCodigo(c)
  try {
    const { token } = await verificarCodigo(c.env, codigo)
    if (quiereHtml) {
      return c.html(
        PAGINA(
          'Tu token de la API de Verídia',
          html`<p><code>${token}</code></p>
    <p>${AVISO_TOKEN}</p>`
        ),
        200
      )
    }
    return c.json({ token, aviso: AVISO_TOKEN }, 200)
  } catch (err) {
    if (quiereHtml && err instanceof ApiError) {
      return c.html(PAGINA('No se pudo confirmar el acceso', html`<p>${err.mensaje}</p>`), 400)
    }
    throw err
  }
})
