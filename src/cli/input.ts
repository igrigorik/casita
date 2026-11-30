// Input for a script call: --input '<json object>' with --set /field=value overlays.
//
// --set sets ONE top-level field and deliberately does not walk a path. It used to build
// nested objects and arrays from a JSON-Pointer-like path, and the caller of this CLI may be
// the agent it constrains, running inside a long-lived MCP server. Walking a caller-chosen
// path let one argument reach shared state: `/__proto__/x=1` wrote to Object.prototype,
// `/hasOwnProperty/call=1` overwrote a builtin every later call depends on, and
// `/a/4294967294=1` made a sparse array that serializes to gigabytes. Each of those took
// the server down for every later request. A script's fields are a flat map of names, so a
// single level is all --set needs; nested values go through --input, where JSON.parse
// only ever creates own properties.

import { CasitaError, ErrorCodes } from '../lib/errors.js'

// The most a caller may type as script input in one call: --input plus every --set.
// Script variables are small (a brightness, a duration, a line of text). Without a bound
// the caller decides how much reaches Home Assistant and how much is written to the audit
// log, and a preview, which sends nothing, wrote its input to the log in full.
// Cost: a script that takes a long text is limited to this much.
export const MAX_INPUT_CHARS = 16_384

function coerce(value: string): unknown {
  if (value === 'true') return true
  if (value === 'false') return false
  if (value === 'null') return null
  if (value !== '' && !Number.isNaN(Number(value)) && /^-?\d+(\.\d+)?$/.test(value)) {
    return Number(value)
  }
  return value
}

export function buildInput(opts: {
  input?: string | undefined
  set?: string[] | undefined
}): Record<string, unknown> {
  const typed =
    (opts.input?.length ?? 0) + (opts.set ?? []).reduce((total, pair) => total + pair.length, 0)
  if (typed > MAX_INPUT_CHARS) {
    throw new CasitaError(
      ErrorCodes.INVALID_INPUT,
      `--input/--set: ${typed} characters of script input; the limit is ${MAX_INPUT_CHARS}.`,
    )
  }
  let base: Record<string, unknown> = {}
  // `!== undefined`, not truthiness: an --input that was given as "" is not "no input".
  if (opts.input !== undefined) {
    try {
      const parsed = JSON.parse(opts.input)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) base = parsed
      else throw new Error('must be a JSON object')
    } catch (err) {
      throw new CasitaError(ErrorCodes.INVALID_INPUT, `--input: ${(err as Error).message}`)
    }
  }
  for (const pair of opts.set ?? []) {
    const eq = pair.indexOf('=')
    if (eq < 0)
      throw new CasitaError(ErrorCodes.INVALID_INPUT, `--set must be /field=value: ${pair}`)
    const path = pair.slice(0, eq)
    if (!path.startsWith('/') || path.length < 2) {
      throw new CasitaError(ErrorCodes.INVALID_INPUT, `--set must be /field=value: ${pair}`)
    }
    const field = path.slice(1)
    if (field.includes('/')) {
      throw new CasitaError(
        ErrorCodes.INVALID_INPUT,
        `--set sets one top-level field; "${path}" is a nested path. Pass nested values with --input '<json>'.`,
      )
    }
    // defineProperty, not assignment: every name becomes an ordinary own property, so a
    // field called "__proto__" is data like any other (assignment would run the prototype
    // setter) and is then refused as an undeclared field.
    Object.defineProperty(base, field, {
      value: coerce(pair.slice(eq + 1)),
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return base
}
