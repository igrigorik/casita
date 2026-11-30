// Logbook sanitizer: the one place Home Assistant's logbook output is cut down to the
// readable universe before it leaves casita.
//
// HA's /api/logbook does no exposure or per-user filtering, with or without an `entity`
// filter: it returns entries for every recorded entity, plus `context_*` fields naming
// whatever caused each change. Passed through as-is, that hands the caller the live
// activity of entities the owner withheld (presence, locks, cameras) -- the one read path
// that used to bypass the gate every other command applies.
//
// Fail closed, three rules:
//   1. An entry is kept only if it is ABOUT a readable entity. Entries tied to no entity
//      (integration events, free-form `logbook.log` calls) are dropped: there is nothing to
//      check them against.
//   2. Fields are an allowlist. Integrations attach arbitrary keys to the entries they
//      describe, so an unknown key is dropped rather than trusted.
//   3. The cause (`context_*`) is kept in full only when it names a readable entity. With no
//      entity it is reduced to its structural part (event type / service). Free text survives
//      only if every entity id it mentions is readable -- an automation's "triggered by state
//      of binary_sensor.x" would otherwise report a withheld sensor's activity.
//
// Known limit: text is screened for entity IDS, which is how Home Assistant itself writes
// trigger descriptions. Text that names a withheld entity some other way (a friendly name in
// a message the owner's own automation logged against a readable entity) is not caught.
// Dropping all text would close that and would also remove "why did this happen", which is
// what `log` is for.
// An id is recognized by its domain being one the catalog has seen, so an entity in a domain
// that first appeared in Home Assistant after the last catalog refresh is not recognized
// until the next one.

export interface LogbookScope {
  /** True when the entity is in the catalog, exposed, and not read-denied. */
  isReadable: (entityId: string) => boolean
  /** Entity domains present in the catalog. Tells an entity id in free text
   *  (`binary_sensor.x`) from a lookalike (`v1.2`, a hostname). */
  domains: ReadonlySet<string>
}

const ENTRY_FIELDS = [
  'when',
  'name',
  'entity_id',
  'state',
  'domain',
  'message',
  'source',
  'icon',
  'attributes',
  // Opaque account id of the user who caused the change. Kept because "a person did this,
  // not an automation" is the first thing a forensic read needs; casita has no way to turn
  // the id into a name.
  'context_user_id',
] as const
// Which event type / service caused the change: no entity, no integration-authored text.
const CAUSE_STRUCTURAL_FIELDS = ['context_event_type', 'context_domain', 'context_service'] as const
// Describe the causing entity, or carry text an integration wrote about it.
const CAUSE_ENTITY_FIELDS = [
  'context_entity_id',
  'context_entity_id_name',
  'context_state',
  'context_name',
  'context_message',
  'context_source',
] as const
const TEXT_FIELDS = ['message', 'source', 'context_message', 'context_source'] as const

// A run of dot-joined identifier segments. Wider than one `domain.object_id` pair on
// purpose: templates write ids inside longer chains (`states.person.alex.state`).
const DOTTED_RE = /[a-z0-9_]+(?:\.[a-z0-9_]+)+/g

/** Does free text name an entity the caller may not read? Entity ids are lowercase in
 *  Home Assistant, so the text is folded first: an id written in another case is still
 *  the same entity. Every adjacent pair of segments in a dotted chain is tested, so an id
 *  is found wherever it sits in the chain. */
function mentionsWithheld(text: string, scope: LogbookScope): boolean {
  for (const chain of text.toLowerCase().match(DOTTED_RE) ?? []) {
    const segments = chain.split('.')
    for (let i = 0; i < segments.length - 1; i++) {
      const domain = segments[i] as string
      if (scope.domains.has(domain) && !scope.isReadable(`${domain}.${segments[i + 1]}`))
        return true
    }
  }
  return false
}

/** Reduce raw HA logbook entries to what the caller is allowed to see. */
export function sanitizeLogbook(
  entries: unknown[],
  scope: LogbookScope,
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  for (const raw of entries) {
    if (raw === null || typeof raw !== 'object') continue
    const entry = raw as Record<string, unknown>
    if (typeof entry.entity_id !== 'string' || !scope.isReadable(entry.entity_id)) continue

    const kept: Record<string, unknown> = {}
    const copy = (keys: readonly string[]) => {
      for (const k of keys) if (entry[k] !== undefined && entry[k] !== null) kept[k] = entry[k]
    }
    copy(ENTRY_FIELDS)
    const cause = entry.context_entity_id
    if (cause === undefined || cause === null) copy(CAUSE_STRUCTURAL_FIELDS)
    else if (typeof cause === 'string' && scope.isReadable(cause)) {
      copy(CAUSE_STRUCTURAL_FIELDS)
      copy(CAUSE_ENTITY_FIELDS)
    }
    for (const k of TEXT_FIELDS) {
      const v = kept[k]
      if (v !== undefined && (typeof v !== 'string' || mentionsWithheld(v, scope))) delete kept[k]
    }
    out.push(kept)
  }
  return out
}
