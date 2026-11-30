// `--view <expr|@file|:alias>` — JMESPath projection over the whole envelope.
// The projection REPLACES the envelope, so a view has full control over the
// rendered shape.
//
// Two steps on purpose. prepareView() resolves and compiles the expression and is called
// BEFORE a command does anything, so a typo or an unknown alias stops the command with
// nothing done. The projector it returns runs afterwards, on the result. That order
// matters for `run`: applied only after the fact, a broken view turned a script that had
// already run into an error.

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile, search } from '@jmespath-community/jmespath'
import { CasitaError, ErrorCodes } from '../lib/errors.js'

export function findViewsDir(): string | null {
  // Walk up from this module looking for the top-level `views/` dir (works from
  // both bundled dist/ and src/ during tests). Views are plain .sql/.jmespath
  // files shipped alongside the code, not compiled in.
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 6; i++) {
    const candidate = join(dir, 'views')
    if (existsSync(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

function resolveExpression(raw: string): string {
  if (raw === '-') {
    throw new CasitaError(
      ErrorCodes.VIEW_ERROR,
      '--view: stdin is not supported; use an inline expression, @<path>, or :<alias>',
    )
  }
  if (raw.startsWith(':')) {
    const alias = raw.slice(1)
    if (!/^[a-z][a-z0-9_.-]*$/i.test(alias)) {
      throw new CasitaError(ErrorCodes.VIEW_ERROR, `--view: invalid alias "${alias}"`)
    }
    const dir = findViewsDir()
    if (!dir)
      throw new CasitaError(ErrorCodes.VIEW_ERROR, '--view: package views directory not found')
    const file = join(dir, `${alias}.jmespath`)
    if (!existsSync(file)) {
      throw new CasitaError(
        ErrorCodes.VIEW_ERROR,
        `--view: unknown alias :${alias} (no ${alias}.jmespath)`,
      )
    }
    return readFileSync(file, 'utf-8').trim()
  }
  if (raw.startsWith('@')) {
    const p = raw.slice(1)
    const full = p.startsWith('~/') ? join(homedir(), p.slice(2)) : resolve(p)
    if (!existsSync(full))
      throw new CasitaError(ErrorCodes.VIEW_ERROR, `--view: file not found: ${full}`)
    return readFileSync(full, 'utf-8').trim()
  }
  return raw
}

/**
 * Resolve and compile a `--view` expression now; return the function that applies it.
 * Throws VIEW_ERROR for anything knowable without data: bad syntax, an unknown alias, a
 * missing file. The returned projector can still throw VIEW_ERROR when a valid expression
 * meets data it cannot handle (`length()` of a boolean).
 */
export function prepareView(raw: string | undefined): (envelope: unknown) => unknown {
  if (raw === undefined) return (envelope) => envelope
  const expr = resolveExpression(raw)
  const fail = (err: unknown) =>
    new CasitaError(ErrorCodes.VIEW_ERROR, `--view: ${(err as Error).message}`)
  try {
    compile(expr)
  } catch (err) {
    throw fail(err)
  }
  return (envelope) => {
    try {
      return search(envelope as never, expr)
    } catch (err) {
      throw fail(err)
    }
  }
}
