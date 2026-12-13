import { bindings, defineConfig, exports, triggers } from 'cf/config'
import * as entrypoint from './src/index.ts' with { type: 'cf-worker' }

// IDs de los recursos remotos (cuenta de Cloudflare). Solo se usan al construir para producción:
// en desarrollo y en pruebas, Vite usa las simulaciones locales con los IDs por defecto
// (`DB-govtech-backend`, `ARCHIVOS-govtech-backend`), que es lo que espera scripts/db-local.ts.
const D1_ID = '4d7624ce-b41c-4266-b70a-675b660af9c2'
const KV_ID = '01885ea23a11429aa58aeb265e242e87'
const R2_BUCKET = 'veridia-archivos'

export default defineConfig(({ mode }) => {
  const produccion = mode === 'production'
  return {
  worker: {
    name: 'govtech-backend',
    compatibilityDate: '2026-12-08',
    entrypoint,
    exports: {
      default: exports.worker(),
      CuotaToken: exports.durableObject({ storage: 'sqlite' }),
      // Límite exacto por IP en login, registro y /admin (src/durable/limite-estricto.ts).
      LimiteEstricto: exports.durableObject({ storage: 'sqlite' })
    },
    // Logs del Worker en el panel de Cloudflare (Workers Logs): sin ellos no se ven los errores en producción.
    observability: { enabled: true },
    // Dos crons diarios (src/index.ts los distingue por `controller.cron`):
    // - 05:05 UTC (00:05 de Colombia): jornada de ejemplo del operador y limpieza de contadores;
    // - 10:00 UTC (5:00 a. m. de Colombia): workers de seguimiento (src/workers/seguimiento.ts). SECOP actualiza sus
    //   datos abiertos una vez al día; correr más seguido no trae nada nuevo.
    // - cada 15 minutos: avisos y recordatorios de WhatsApp que ya tocan (src/services/avisos.ts).
    triggers: [
      triggers.scheduled({ schedule: '5 5 * * *' }),
      triggers.scheduled({ schedule: '0 10 * * *' }),
      triggers.scheduled({ schedule: '*/15 * * * *' })
    ],
    env: {
      DB: produccion ? bindings.d1({ id: D1_ID }) : bindings.d1(),
      CACHE: produccion ? bindings.kv({ id: KV_ID }) : bindings.kv(),
      ARCHIVOS: produccion ? bindings.r2({ name: R2_BUCKET }) : bindings.r2(),
      RL_IP: bindings.rateLimit({ namespace: '1001', simple: { limit: 100, period: 60 } }),
      RL_TOKEN: bindings.rateLimit({ namespace: '1002', simple: { limit: 300, period: 60 } }),
      RL_REGISTRO: bindings.rateLimit({ namespace: '1003', simple: { limit: 5, period: 60 } }),
      CORREO: bindings.sendEmail(),
      HMAC_SECRET: bindings.secret(),
      TOKEN_PEPPER: bindings.secret(),
      TURNSTILE_SECRET: bindings.secret(),
      ADMIN_TOKEN: bindings.secret(),
      // Solo para enviar mensajes (Graph API). La firma del webhook usa WHATSAPP_APP_SECRET.
      WHATSAPP_TOKEN: bindings.secret(),
      WHATSAPP_VERIFY_TOKEN: bindings.secret(),
      // App secret de Meta: verifica X-Hub-Signature-256 del webhook.
      WHATSAPP_APP_SECRET: bindings.secret(),
      // Llave de TypeSafe (Jev) para clasificar contratos nuevos. Vacía: los contratos quedan `dudoso` y los
      // clasifica el pipeline histórico.
      TYPESAFE_API_KEY: bindings.secret(),
      // Llave de Claude para el agente Verídia (contrasta cifras con fuentes oficiales). Vacía: la tarea no corre.
      ANTHROPIC_API_KEY: bindings.secret(),
      // WhatsApp por Twilio (docs/superpowers/specs/2026-12-13-whatsapp-twilio-design.md). Sin API Key no se envía
      // nada: los avisos quedan como SIMULADO-… (local y pruebas).
      TWILIO_ACCOUNT_SID: bindings.secret(),
      TWILIO_API_KEY_SID: bindings.secret(),
      TWILIO_API_KEY_SECRET: bindings.secret(),
      // Clave del HTTP Basic con que Twilio llama a /webhook/twilio (va en la URL configurada en Twilio).
      TWILIO_WEBHOOK_CLAVE: bindings.secret(),
      // AES-256 (32 bytes en base64) del teléfono de los beneficiarios. Cambiarla deja ilegibles los guardados.
      TELEFONO_CLAVE: bindings.secret(),
      TWILIO_WHATSAPP_FROM: bindings.text('whatsapp:+18555077533'),
      // Plantillas de la Content API de Twilio (HX…). Pago y recordatorio: aprobación de Meta (utility); sin ella el
      // envío falla y se reintenta cada hora. Tipo de documento y menú: sólo van dentro de la conversación.
      TWILIO_PLANTILLA_PAGO: bindings.text('HX5832e15b530d68291ae850f9aee3abda'),
      TWILIO_PLANTILLA_RECORDATORIO: bindings.text('HX5e1a375751d62749f98a2dc36fd897b9'),
      TWILIO_PLANTILLA_TIPO_DOC: bindings.text('HX3136a5883c8a03d69289b31fcea1ad2f'),
      // Menú de inicio (botones «Consultar mis ayudas» / «No recibí una ayuda»); sólo dentro de la conversación.
      TWILIO_PLANTILLA_MENU: bindings.text('HXa150fc44e4f3f05c2fe24beaacb33488'),
      // Bienvenida al inscribirse («Reportar un error» / «Ver opciones»): aprobación de Meta (utility), como el pago.
      TWILIO_PLANTILLA_BIENVENIDA: bindings.text('HX5efc347b685cc812f01eee1d8f65890c'),
      // «No encontramos registros {{1}}…» con «Intentar de nuevo» / «Reportar un error» / «Volver al menú»; sólo dentro
      // de la conversación.
      TWILIO_PLANTILLA_NO_COINCIDE: bindings.text('HXbbcc8744d9b65405f5bd678e9827bc30'),
      TWILIO_PLANTILLA_CONFIRMAR: bindings.text('HX0e6c654560376df642e0670da64ceebf'),
      TWILIO_PLANTILLA_RECIBIO_ALGO: bindings.text('HXc0e1ab39235ac70d2eb211226225930e'),
      TWILIO_PLANTILLA_QUE_PASO: bindings.text('HXe0515ea58ee681409de60a34a27535f1'),
      MAX_RECORDATORIOS: bindings.text('3'),
      // phone_number_id de la Graph API; vacío = no se envían mensajes (enviarTexto lanza).
      WHATSAPP_PHONE_ID: bindings.text(''),
      CORREO_REMITENTE: bindings.text('no-responder@veridia.example'),
      BASE_URL: bindings.text('https://govtech-backend.i-montes.workers.dev'),
      CUOTA_DIARIA_DEFAULT: bindings.text('10000'),
      // Orígenes del navegador que pueden llamar a /panel y /operador (CORS), separados por comas.
      CORS_ORIGENES: bindings.text('http://localhost:4321,https://govtech-frontend-users.i-montes.workers.dev,https://govtech-frontend-admin.i-montes.workers.dev'),
      // En local los enlaces de verificación se escriben en el log en vez de enviarse.
      ...(produccion ? {} : { BASE_URL: bindings.text('http://localhost:5173') })
    }
  }
  }
})
