#!/usr/bin/env node
// Entry point for the `casita` command. Plain JavaScript, committed, no build step, so it
// can say what is wrong in the two cases where the built CLI cannot load at all: a Node
// that is too old, and an install from source that was never built. Before this file the
// command was dist/bin.js itself: on an old Node it died with "bad option:
// --experimental-sqlite", and an install from a git URL produced no command and no error.
import { existsSync } from 'node:fs'

const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 22 || (major === 22 && minor < 16)) {
  console.error(
    `casita needs Node 22.16 or newer (this is ${process.version}). It uses the built-in node:sqlite with full-text search.`,
  )
  process.exit(1)
}

const entry = new URL('../dist/bin.js', import.meta.url)
if (!existsSync(entry)) {
  console.error(
    'casita is installed from source and has not been built. Install the published package (npm install -g casita), or run `pnpm install && pnpm build` in the checkout.',
  )
  process.exit(1)
}

// On Node 22, node:sqlite prints an ExperimentalWarning to stderr on every run. Callers
// parse the output, so drop that one warning. Every other warning passes through.
const emitWarning = process.emitWarning
process.emitWarning = function (warning, ...rest) {
  const type = typeof rest[0] === 'string' ? rest[0] : rest[0]?.type
  if (type === 'ExperimentalWarning' && /sqlite/i.test(String(warning?.message ?? warning))) return
  return emitWarning.call(this, warning, ...rest)
}

await import(entry.href)
