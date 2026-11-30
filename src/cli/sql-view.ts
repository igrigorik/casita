// SQL "view" resolution: source (inline | @file | :alias), `-- @param` defaults,
// referenced-param validation, and numeric coercion. The SELECT itself runs on
// a READ-ONLY connection (see runViewCmd) — that connection, not this module, is
// the mutation boundary. This module only shapes a safe, well-formed query +
// param set and surfaces friendly errors before any SQL executes.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { SQLInputValue } from 'node:sqlite'
import { CasitaError, ErrorCodes } from '../lib/errors.js'
import { findViewsDir } from './view.js'

const ALIAS_RE = /^[a-z][a-z0-9_-]*$/i

export interface ResolvedSql {
  sql: string
  /** Human-readable provenance for the envelope: ':maintenance', '@/path', 'inline'. */
  source: string
}

/** Resolve a view argument to SQL text. Mirrors the `--view` JMESPath resolver. */
export function resolveSqlSource(raw: string): ResolvedSql {
  if (raw === '-') {
    throw new CasitaError(
      ErrorCodes.VIEW_ERROR,
      'view: stdin not supported; pass SQL, @<path>, or :<alias>',
    )
  }
  if (raw.startsWith(':')) {
    const alias = raw.slice(1)
    if (!ALIAS_RE.test(alias)) {
      throw new CasitaError(ErrorCodes.VIEW_ERROR, `view: invalid alias "${alias}"`)
    }
    const dir = findViewsDir()
    if (!dir)
      throw new CasitaError(ErrorCodes.VIEW_ERROR, 'view: package views directory not found')
    const file = join(dir, `${alias}.sql`)
    if (!existsSync(file)) {
      throw new CasitaError(
        ErrorCodes.VIEW_ERROR,
        `view: unknown alias :${alias} (no ${alias}.sql)`,
      )
    }
    return { sql: readFileSync(file, 'utf-8'), source: `:${alias}` }
  }
  if (raw.startsWith('@')) {
    const p = raw.slice(1)
    const full = p.startsWith('~/') ? join(homedir(), p.slice(2)) : resolve(p)
    if (!existsSync(full))
      throw new CasitaError(ErrorCodes.VIEW_ERROR, `view: file not found: ${full}`)
    return { sql: readFileSync(full, 'utf-8'), source: `@${full}` }
  }
  return { sql: raw, source: 'inline' }
}

/**
 * `-- @param name=default` header lines → default params, colocated with the
 * view so prebaked lenses are runnable with zero flags. `--param` overrides.
 */
export function parseParamDefaults(sql: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of sql.split('\n')) {
    const m = line.match(/^\s*--\s*@param\s+(\w+)\s*=\s*(.+?)\s*$/)
    if (m?.[1]) out[m[1]] = m[2] ?? ''
  }
  return out
}

/**
 * Named params the SQL actually binds. Comments are stripped FIRST (a doc-comment
 * apostrophe like "HA's" would otherwise unbalance the string scanner and swallow
 * a real `:param`), then string literals (incl. '' escapes) so a literal like
 * '12:30' can't masquerade as a `:30` param. SQLite uses `:name` exclusively for
 * binding (no `::` casts), so a bare scan is safe post-strip. Missing a real param
 * here is dangerous: node:sqlite binds an unreferenced `:name` as NULL silently,
 * turning `x < :bat` into a no-op rather than an error.
 */
export function referencedParams(sql: string): string[] {
  const noComments = sql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
  const noStrings = noComments.replace(/'(?:[^']|'')*'/g, "''")
  const set = new Set<string>()
  for (const m of noStrings.matchAll(/:(\w+)/g)) if (m[1]) set.add(m[1])
  return [...set]
}

/** Coerce a CLI string param to a number when it looks numeric (for `< :bat`). */
export function coerceParam(v: string): SQLInputValue {
  if (/^-?\d+$/.test(v)) return Number.parseInt(v, 10)
  if (/^-?(?:\d+\.\d*|\.\d+|\d+)$/.test(v) && v.includes('.')) return Number.parseFloat(v)
  return v
}

/**
 * Merge `-- @param` defaults with user `--param` overrides, validate that every
 * SQL-referenced param has a value, and bind ONLY referenced params (node:sqlite
 * rejects unknown named params). Throws a friendly error listing any missing.
 */
export function bindParams(
  sql: string,
  userParams: Record<string, string>,
): Record<string, SQLInputValue> {
  const merged: Record<string, string> = { ...parseParamDefaults(sql), ...userParams }
  const bound: Record<string, SQLInputValue> = {}
  const missing: string[] = []
  for (const name of referencedParams(sql)) {
    if (!(name in merged)) missing.push(name)
    else bound[name] = coerceParam(merged[name] ?? '')
  }
  if (missing.length) {
    throw new CasitaError(
      ErrorCodes.VIEW_ERROR,
      `view: missing --param ${missing.map((m) => `${m}=<value>`).join(', ')}`,
    )
  }
  return bound
}

export interface ViewInfo {
  alias: string
  doc: string
  params: Record<string, string>
}

/** Enumerate prebaked SQL views with their doc line + default params (discovery). */
export function listViews(): ViewInfo[] {
  const dir = findViewsDir()
  if (!dir) return []
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => {
      const sql = readFileSync(join(dir, f), 'utf-8')
      const doc =
        sql
          .split('\n')
          .find((l) => l.trim().startsWith('--') && !l.includes('@param'))
          ?.replace(/^\s*--\s?/, '')
          .trim() ?? ''
      return { alias: f.replace(/\.sql$/, ''), doc, params: parseParamDefaults(sql) }
    })
}

/** Parse repeatable `--param k=v` flags into a record (first `=` splits). */
export function parseParamFlags(pairs: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const p of pairs) {
    const eq = p.indexOf('=')
    if (eq < 1) throw new CasitaError(ErrorCodes.VIEW_ERROR, `view: bad --param "${p}" (want k=v)`)
    out[p.slice(0, eq)] = p.slice(eq + 1)
  }
  return out
}
