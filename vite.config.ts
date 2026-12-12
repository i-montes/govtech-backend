import { cloudflare } from '@cloudflare/vite-plugin'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [cloudflare()],
  // Sin carpeta pública de Vite: `/public/*` son rutas de la API, no archivos estáticos.
  publicDir: false,
  build: {
    minify: true
  }
})
