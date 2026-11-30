import { defineConfig } from 'tsup'

export default defineConfig({
  entry: {
    bin: 'src/bin.ts',
    index: 'src/index.ts',
  },
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  dts: true,
  clean: true,
  shims: false,
  splitting: false,
  sourcemap: false,
  // The `casita` command is bin/casita.js, which checks the Node version and then loads
  // this file. The shebang only makes dist/bin.js runnable on its own. It carries no node
  // flags: node:sqlite needs none from 22.16, and `env -S` is not portable.
  banner: { js: '#!/usr/bin/env node' },
})
