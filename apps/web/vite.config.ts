import { defineConfig } from 'vite'

function proxy(service: string, port: number) {
  const prefix = '/api/' + service
  return {
    target: 'http://' + service + ':' + port,
    changeOrigin: true,
    rewrite: (path: string) => path.slice(prefix.length) || '/',
  }
}

export default defineConfig({
  esbuild: { jsx: 'automatic' },
  server: {
    host: '0.0.0.0',
    port: 5173,
    strictPort: true,
    proxy: {
      '^/api/applications(?:/|$)': proxy('applications', 4101),
      '^/api/examinations(?:/|$)': proxy('examinations', 4102),
      '^/api/results(?:/|$)': proxy('results', 4103),
    },
  },
})
