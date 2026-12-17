import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Inlined so the mistlib-web mock also applies to mistseed's import.
    server: { deps: { inline: [/@tik-choco\/mist/] } },
  },
})
