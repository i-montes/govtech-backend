import { bindings, defineConfig, exports } from 'cf/config'
import * as entrypoint from './src/index.ts' with { type: 'cf-worker' }

export default defineConfig({
  worker: {
    name: 'veridia',
    compatibilityDate: '2026-12-08',
    entrypoint,
    exports: {
      default: exports.worker(),
      CuotaToken: exports.durableObject({ storage: 'sqlite' })
    },
    env: {
      DB: bindings.d1(),
      CACHE: bindings.kv(),
      ARCHIVOS: bindings.r2(),
      RL_IP: bindings.rateLimit({ namespace: '1001', simple: { limit: 100, period: 60 } }),
      RL_TOKEN: bindings.rateLimit({ namespace: '1002', simple: { limit: 300, period: 60 } }),
      RL_REGISTRO: bindings.rateLimit({ namespace: '1003', simple: { limit: 5, period: 60 } }),
      CORREO: bindings.sendEmail(),
      HMAC_SECRET: bindings.secret(),
      TOKEN_PEPPER: bindings.secret(),
      TURNSTILE_SECRET: bindings.secret(),
      ADMIN_TOKEN: bindings.secret(),
      WHATSAPP_TOKEN: bindings.secret(),
      WHATSAPP_VERIFY_TOKEN: bindings.secret(),
      CORREO_REMITENTE: bindings.text('no-responder@veridia.example'),
      BASE_URL: bindings.text('http://localhost:5173'),
      CUOTA_DIARIA_DEFAULT: bindings.text('10000')
    }
  }
})
