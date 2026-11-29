import vue from '@vitejs/plugin-vue'
import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vite'

// Isolated acceptance runs need the donor frontend to point /api and /static at
// a non-default donor backend port. The default stays unchanged; anything that
// is not an explicit loopback http origin is rejected instead of falling back.
export const PROXY_ORIGIN_ENV = 'LOCALMINIDRAMA_PROXY_ORIGIN'
export const DEFAULT_PROXY_ORIGIN = 'http://127.0.0.1:5679'

const LOOPBACK_PROXY_ORIGIN = /^http:\/\/(?:127\.0\.0\.1|localhost):([1-9][0-9]{0,4})$/

export function resolveProxyOrigin(rawValue = process.env[PROXY_ORIGIN_ENV]) {
  if (rawValue === undefined) return DEFAULT_PROXY_ORIGIN

  const match = LOOPBACK_PROXY_ORIGIN.exec(rawValue)
  const port = match ? Number(match[1]) : NaN
  if (!match || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `Invalid ${PROXY_ORIGIN_ENV}="${rawValue}": expected exactly ` +
        'http://127.0.0.1:<1-65535> or http://localhost:<1-65535>; refusing to start.'
    )
  }
  return rawValue
}

const proxyOrigin = resolveProxyOrigin()

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url))
    }
  },
  server: {
    host: '0.0.0.0',
    port: 3013,
    proxy: {
      '/api': {
        target: proxyOrigin,
        changeOrigin: true,
        proxyTimeout: 600000,
        timeout: 600000
      },
      '/static': {
        target: proxyOrigin,
        changeOrigin: true
      }
    }
  }
})
