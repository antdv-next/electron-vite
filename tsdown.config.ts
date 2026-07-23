import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/index.ts', 'src/cli.ts'],
  outDir: 'dist',
  format: 'es',
  platform: 'node',
  target: 'node20.19',
  dts: true,
  clean: true,
  treeshake: true,
  outExtensions: () => ({ js: '.js' }),
  outputOptions: {
    chunkFileNames: 'chunks/lib-[hash].js'
  }
})
