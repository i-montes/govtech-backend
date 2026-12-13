import { cloudflare } from '@cloudflare/vite-plugin'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [cloudflare()],
  // Sin carpeta pública de Vite: `/public/*` son rutas de la API, no archivos estáticos.
  publicDir: false,
  // El CORS lo decide el Worker (src/index.ts). Sin esto, el servidor de desarrollo de Vite responde él
  // mismo los OPTIONS y añade Access-Control-Allow-Origin a localhost, y en local no se probaría el del Worker.
  server: { cors: false },
  build: {
    minify: true
  }
})
