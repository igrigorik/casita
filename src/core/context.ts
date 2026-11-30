// Per-entity editorial context, resolved at `catalog refresh` into the
// entities.context column. Two fields today:
//   text          — advisory. Surfaced to the model on findings / explicit reads;
//                   it informs judgment but mutes nothing on its own.
//   normal_states — deterministic. States that are NORMAL (non-alerting) for THIS
//                   entity, in the monitoring sense (normal = the opposite of alert).
//                   The attention lenses (maintenance/stale/health) treat the row as a
//                   non-issue when the entity's current state ∈ the list. E.g. a smart
//                   bulb on a switched circuit: normal_states:[unavailable] → "switch
//                   off is not a fault". Membership is precomputed at write time into
//                   the state_normal column (see isNormalState) so the lenses read a
//                   plain bool, never json_each at query time.
//   max_silence_h — optional cadence guard that makes the normal_states mute
//                   ALIVE-AWARE. Without it the mute is BLIND (a benign state hides
//                   the row forever — correct for a dormant device like a printer that
//                   may stay off for weeks). With it, the benign state is muted ONLY
//                   while the entity reported within this many hours; silent longer ⇒
//                   the row surfaces, so a dead deep-sleep sensor can't masquerade as
//                   merely asleep. Recomputed every fast-clock tick (≤30s).
//
// Design:
//   - Source of truth is a house-local YAML (default ~/.casita/context.yaml). The
//     DB column is a REGENERATED PROJECTION (rebuilt every refresh), never a second
//     source of truth — so this is a cache, and there is nothing to migrate.
//   - Structure is enforced HERE (typed + STRICT key allowlist), not in the DB. A
//     typo'd key (`normal_state`) fails the refresh LOUDLY rather than silently
//     no-op'ing a safety mute — the one real footgun of a JSON blob, fixed at the
//     parse boundary where the typo is authored.
//   - Storage is a JSON blob in one column (consistent with entities.attrs), so new
//     fields are a non-breaking add: a new YAML key + a view predicate, no schema
//     change. "Structure the contract, not the cache."

import { readFileSync } from 'node:fs'
import { parse as parseYaml } from 'yaml'
import { z } from 'zod'
import { CasitaError, ErrorCodes } from '../lib/errors.js'
import type { ContextValue } from '../lib/types.js'

export type { ContextValue }

// A single context.yaml entry: a match pattern + the value to apply. `.strict()`
// is load-bearing — it rejects unknown keys so a misspelled field fails the
// refresh instead of silently disabling the rule.
const ContextRuleSchema = z
  .object({
    /** Exact entity_id or glob (only `*` is special). */
    match: z.string().min(1),
    text: z.string().min(1).optional(),
    normal_states: z.array(z.string().min(1)).min(1).optional(),
    max_silence_h: z.number().positive().optional(),
  })
  .strict()
  .refine((r) => r.text !== undefined || r.normal_states !== undefined, {
    message: 'each context rule must set at least one of: text, normal_states',
  })
  .refine((r) => r.max_silence_h === undefined || r.normal_states !== undefined, {
    message: 'max_silence_h only applies with normal_states (it gates that mute on liveness)',
  })

const ContextFileSchema = z.object({
  context: z.array(ContextRuleSchema).default([]),
})

export type ContextRule = z.infer<typeof ContextRuleSchema>

/** Glob → anchored RegExp. Only `*` is special (any run of chars); all other
 *  regex metacharacters are escaped so `sensor.printer_*` is a literal-dot prefix. */
function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  return new RegExp(`^${escaped}$`)
}

/**
 * Load + validate context.yaml. An ABSENT file → [] (context is optional). A
 * present-but-INVALID file THROWS (fail loud): a hand-authored typo should stop
 * the refresh with a clear message, not silently drop a mute the owner intended.
 * The explicit `casita catalog refresh` surfaces this directly; a detached
 * refresh that hits it simply leaves the prior (valid) catalog in place.
 */
export function loadContextRules(path: string | undefined): ContextRule[] {
  if (!path) return []
  let raw: string
  try {
    raw = readFileSync(path, 'utf-8')
  } catch {
    return [] // absent file is fine
  }
  let parsed: unknown
  try {
    parsed = parseYaml(raw)
  } catch (err) {
    throw new CasitaError(
      ErrorCodes.CONFIG_INVALID,
      `context.yaml is not valid YAML: ${(err as Error).message}`,
    )
  }
  if (parsed == null) return [] // empty file
  const result = ContextFileSchema.safeParse(parsed)
  if (!result.success) {
    const detail = result.error.issues
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ')
    throw new CasitaError(ErrorCodes.CONFIG_INVALID, `context.yaml invalid: ${detail}`)
  }
  return result.data.context
}

/**
 * Compile rules into a resolver. LAST matching rule wins, so a specific entry
 * placed after a glob overrides it (full replace, not merge — keep specific
 * entries self-contained). Globs are compiled once here, not per entity.
 */
export function compileContextRules(
  rules: ContextRule[],
): (entityId: string) => ContextValue | null {
  const compiled = rules.map((r) => {
    const { match, ...value } = r
    return { re: globToRegExp(match), value: value as ContextValue }
  })
  return (entityId: string) => {
    let resolved: ContextValue | null = null
    for (const c of compiled) if (c.re.test(entityId)) resolved = c.value
    return resolved
  }
}

/**
 * Is the entity's CURRENT state one it declares NORMAL (non-alerting)? Pure
 * membership, computed at WRITE time (buildDb's writeEntities + the fast-clock
 * refreshStates) into the `state_normal` column, so the attention lenses filter on
 * a plain bool (`AND NOT state_normal`) instead of `json_each` at query time. This
 * is the one place the membership logic lives -- both writers call it, so it can't
 * drift the way a per-view predicate did.
 *
 * Defaults fall to false (-> the row SURFACES, the safe default): a null context, a
 * text-only annotation, or a null/redacted state all yield state_normal = 0.
 *
 * ALIVE-AWARE: when the rule sets max_silence_h, a normal_state is muted only while
 * lastReported is within that window; silent past it (or null) -> false -> surfaces,
 * so a dead deep-sleep sensor can't hide behind a benign state. Without max_silence_h
 * the mute is blind (silence is fine -- a dormant device). `now` is the write-time
 * clock (buildDb / each refreshStates tick), so the bool tracks wall-clock freshness.
 */
export function isNormalState(
  context: ContextValue | null,
  state: string | null,
  lastReported: string | null,
  now: Date,
): boolean {
  if (state == null || !(context?.normal_states?.includes(state) ?? false)) return false
  // No cadence declared → BLIND mute: the state is benign even if silent forever
  // (a printer that may stay off for weeks; a bulb on a switched circuit).
  if (context?.max_silence_h == null) return true
  // Cadence declared → ALIVE-AWARE: trust the benign state only while the entity is
  // still reporting within its window. A null last_reported can't prove liveness, so
  // it surfaces (safe default). Silent past the window ⇒ surface (likely dead).
  if (lastReported == null) return false
  const ageH = (now.getTime() - Date.parse(lastReported)) / 3_600_000
  return ageH < context.max_silence_h
}
