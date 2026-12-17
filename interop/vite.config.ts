import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

export default defineConfig({
  root: fileURLToPath(new URL('page', import.meta.url)),
  base: './',
  resolve: { alias: { vitest: fileURLToPath(new URL('page/vitest-stub.ts', import.meta.url)) } },
  build: { outDir: '../dist', emptyOutDir: true, target: 'es2022', assetsInlineLimit: 0 },
})
