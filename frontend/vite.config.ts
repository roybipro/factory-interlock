import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// The console talks to the backend through /api (proxied in dev, so no CORS or URL config needed).
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { '/api': { target: process.env.API_URL ?? 'http://localhost:4000', changeOrigin: true } },
  },
})
