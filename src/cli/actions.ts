// Action path — deliberately narrow. A write target must (1) be a script matching a
// write allow-prefix, (2) not hit a deny rule, (3) EXIST in HA, and (4) be EXPOSED to
// Assist, all judged against Home Assistant as it is at the moment of the call.
// Exposure is the master gate (the invariant): Casita never acts on anything the owner
// hasn't exposed.

import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { HaRegistrySnapshot } from '../core/ha-ws.js'
import { evaluateWrite, isReadAllowed, SCRIPT_PREFIX } from '../core/policy.js'
import { CasitaError, ErrorCodes } from '../lib/errors.js'
import { buildInput } from './input.js'
import { type Runtime, readEnvelope } from './runtime.js'

/**
 * Normalize the action argument to an entity_id.
 * - Bare object_id ("casita_foo") → "script.casita_foo" (the common case).
 * - Already-qualified id ("script.casita_foo", "light.x") → verbatim, so a
 *   non-script target yields an honest denial ("light.x ..."), not "script.light.x".
 */
function normalizeScript(name: string): string {
  return name.includes('.') ? name : `${SCRIPT_PREFIX}${name}`
}

const isMapping = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

const describeError = (err: unknown) => (err instanceof Error ? err.message : String(err))

/**
 * Home Assistant's own description of the per-script services: name -> {fields, ...}.
 * What a script accepts is decided from this answer, so one that is not the documented
 * shape is refused, never read loosely: an array where a mapping should be has own keys
 * ("0", "length") that would otherwise pass as declared fields.
 */
async function scriptServices(rt: Runtime): Promise<Record<string, unknown>> {
  const all: unknown = await rt.rest.services()
  if (!Array.isArray(all)) {
    throw new CasitaError(
      ErrorCodes.HA_ERROR,
      'Home Assistant returned a service catalog casita cannot read, so scripts cannot be checked.',
    )
  }
  const script = all.find((s) => isMapping(s) && s.domain === 'script') as
    | { services?: unknown }
    | undefined
  return isMapping(script?.services) ? script.services : {}
}

interface ScriptService {
  /** Service name under the `script` domain. */
  service: string
  name: string | null
  description: string | null
  /** Names of the fields the script declares. */
  fields: Record<string, unknown>
}

/**
 * The service Home Assistant runs for a script entity, or null when it has none (the
 * script is disabled or failed to load).
 *
 * The name comes from the registry entry's unique id, NOT from the entity id. Home
 * Assistant registers each script's service under the script's key in the scripts config
 * and keeps it there when the entity is renamed. Deriving the service from the entity id
 * calls nothing after a rename, or calls whichever OTHER script happens to own that name:
 * a script nobody checked. Looking it up through the entry that was checked makes the
 * script that runs the script that was checked.
 */
function serviceOf(
  entry: HaRegistrySnapshot['entities'][number],
  services: Record<string, unknown>,
): ScriptService | null {
  const service = entry.unique_id
  if (typeof service !== 'string' || service === '' || !Object.hasOwn(services, service)) {
    return null
  }
  const desc = services[service]
  if (!isMapping(desc)) return null
  return {
    service,
    name: typeof desc.name === 'string' ? desc.name : (entry.name ?? entry.original_name ?? null),
    description: typeof desc.description === 'string' ? desc.description : null,
    fields: isMapping(desc.fields) ? desc.fields : {},
  }
}

/**
 * Does the registry fail to name exactly ONE script for this entry? The registry is the
 * only link between the entity that was checked and the service that runs, so it has to
 * be unambiguous: one entry per entity id, and one script entity per service. A healthy
 * Home Assistant keeps both; if an answer breaks either, casita refuses to pick.
 *
 * Home Assistant keeps unique ids unique per (domain, platform, unique_id), so the same
 * id on a light or a sensor is normal and is not counted. Script SERVICES, though, share
 * one namespace (`script.<unique_id>`), so two script entities with one unique id would
 * be two entities for one service, whatever their platform.
 */
function isAmbiguous(
  entities: HaRegistrySnapshot['entities'],
  entry: HaRegistrySnapshot['entities'][number],
): boolean {
  let sameEntity = 0
  let sameService = 0
  for (const e of entities) {
    if (e.entity_id === entry.entity_id) sameEntity++
    if (
      typeof entry.unique_id === 'string' &&
      e.unique_id === entry.unique_id &&
      e.entity_id.startsWith(SCRIPT_PREFIX)
    ) {
      sameService++
    }
  }
  return sameEntity > 1 || sameService > 1
}

/**
 * List callable actions = scripts matching a write allow-prefix, not caught by a deny
 * rule, loaded, and exposed, as Home Assistant describes them at the moment this is
 * called (the same read `run` makes). Exposure can change afterwards, so `run` checks
 * again. Scripts that would be callable but for exposure are surfaced separately as
 * `unexposed_candidates`.
 */
export async function runActions(rt: Runtime) {
  if (rt.policy.write.allowPrefixes.length === 0) {
    // Writes are off: nothing can be listed, so don't spend the admin-gated registry read.
    return readEnvelope(rt.config, null, { count: 0, actions: [], unexposed_candidates: [] })
  }
  const [snapshot, services] = await Promise.all([rt.fetchSnapshot(), scriptServices(rt)])
  const actions: Array<Record<string, unknown>> = []
  const unexposedCandidates: string[] = []
  const entries = [...snapshot.entities].sort((a, b) => a.entity_id.localeCompare(b.entity_id))
  for (const entry of entries) {
    if (!evaluateWrite(entry.entity_id, rt.policy).allowed) continue
    if (isAmbiguous(snapshot.entities, entry)) continue // `run` would refuse it
    const svc = serviceOf(entry, services)
    if (!svc) continue // disabled or not loaded: nothing to call, exposed or not
    if (snapshot.exposed[entry.entity_id] !== true) {
      unexposedCandidates.push(entry.entity_id)
      continue
    }
    actions.push({
      action: entry.entity_id,
      name: svc.name,
      description: svc.description,
      fields: svc.fields,
    })
  }
  return readEnvelope(rt.config, null, {
    count: actions.length,
    actions,
    unexposed_candidates: unexposedCandidates,
  })
}

export interface DoArgs {
  script: string
  /** `--input` as typed: a JSON object of script variables. */
  input?: string | undefined
  /** `--set /field=value` overlays, as typed. */
  set?: string[] | undefined
  /** A positional argument after the script name. There is no use for one, so it is refused. */
  unexpected?: string | undefined
  dryRun: boolean
}

export interface DoResult {
  ha: { url: string; ts: string }
  policy: { write_allowed: boolean; exposed: boolean; matched_script: string }
  preview: { service: string; data: Record<string, unknown> }
  audit_id: string
  result:
    | { dry_run: true; fired: false }
    | {
        dry_run: false
        fired: true
        outcome: 'completed'
        /** Entities Home Assistant saw change while the script ran, readable ones only,
         *  and not the script itself. A device that reports its new state later is not in
         *  it, so an empty list does not mean nothing happened. */
        changed: { entity_id: string; state: string }[]
      }
}

// How long `run` waits for Home Assistant to say the script has finished. The call
// returns when the script does, so a script with a delay in it takes that long. Giving up
// does not stop the script (the server keeps running it), it only ends the wait, and the
// outcome is then reported as unknown.
const RUN_TIMEOUT_MS = 60_000

/** Append one record to this month's audit log. Throws if it cannot be written. */
function appendAudit(homeDir: string, record: Record<string, unknown>): void {
  const dir = join(homeDir, 'audit')
  mkdirSync(dir, { recursive: true })
  const month = new Date().toISOString().slice(0, 7)
  appendFileSync(join(dir, `${month}.ndjson`), `${JSON.stringify(record)}\n`)
}

/** Bound what a refused attempt can write into the log: the text is the caller's. */
const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max)}... (${text.length} chars)` : text

/**
 * What Home Assistant says changed, cut down to what the caller may read. The service
 * call answers with the FULL state (attributes included) of every entity the script
 * touched, readable or not; returned as-is, running an approved script would hand back
 * the state of a lock or a person the read side withholds. Keeps the last state per
 * entity and nothing but id + state.
 *
 * The script that was run is left out. Home Assistant always lists it, back at "off"
 * once it has finished, which tells the caller nothing `outcome` has not already said
 * and reads as if the script had been switched off. Other scripts stay: one that this
 * script called is an effect like any other.
 */
function changedStates(
  response: unknown,
  isReadable: (entityId: string) => boolean,
  ran: string,
): { entity_id: string; state: string }[] {
  const last = new Map<string, string>()
  for (const item of Array.isArray(response) ? response : []) {
    if (item === null || typeof item !== 'object') continue
    const { entity_id, state } = item as { entity_id?: unknown; state?: unknown }
    if (typeof entity_id !== 'string' || typeof state !== 'string') continue
    if (entity_id !== ran && isReadable(entity_id)) last.set(entity_id, state)
  }
  return [...last].map(([entity_id, state]) => ({ entity_id, state }))
}

/**
 * Everything that must hold before a script may be sent. Throws CasitaError on the
 * first thing that does not, in the order that gives the most useful error: policy,
 * then the input as typed, then what Home Assistant says about the script right now.
 */
async function prepare(rt: Runtime, args: DoArgs) {
  if (args.unexpected !== undefined) {
    // The CLI parser silently drops positionals it has no slot for, and `--execute` is a
    // bare flag. So `run x --execute false` used to fire with the "false" thrown away:
    // the opposite of what was typed. The stray argument is captured and refused.
    throw new CasitaError(
      ErrorCodes.INVALID_INPUT,
      `Unexpected argument "${clip(args.unexpected, 80)}". casita run takes one script name, and --execute takes no value: pass --execute to fire, leave it out to preview. Nothing was sent.`,
    )
  }
  const entityId = normalizeScript(args.script)
  const decision = evaluateWrite(entityId, rt.policy)
  if (!decision.allowed) {
    throw new CasitaError(
      decision.code ?? ErrorCodes.WRITE_NOT_ALLOWED,
      decision.reason ?? 'write denied',
    )
  }
  const data = buildInput({ input: args.input, set: args.set })

  // Decide on what Home Assistant says in THIS call, never on the cached catalog: that
  // cache can be up to 2x catalog_ttl_s old, and acting on it fired scripts the owner had
  // since un-exposed. One registry + exposure read and one service-catalog read per call,
  // for a preview too, so a preview shows what the fire would do. Cost: `run` needs what
  // `catalog refresh` needs (the admin token), and is refused if either read fails.
  //
  // This is a read followed by a send, not one atomic step. A script un-exposed in the
  // moment between the two is still sent, and `changed` is filtered by the exposure read
  // here, before the script ran.
  const [snapshot, services] = await Promise.all([rt.fetchSnapshot(), scriptServices(rt)])
  const entry = snapshot.entities.find((e) => e.entity_id === entityId)
  if (!entry) {
    throw new CasitaError(
      ErrorCodes.SCRIPT_UNKNOWN,
      `${entityId} is allowlisted but does not exist in Home Assistant. Create + expose it first.`,
    )
  }
  if (isAmbiguous(snapshot.entities, entry)) {
    throw new CasitaError(
      ErrorCodes.HA_ERROR,
      `Home Assistant's registry is ambiguous about ${entityId}: it lists more than one entry for it, or another script under the same service. Nothing was sent.`,
    )
  }
  if (snapshot.exposed[entityId] !== true) {
    throw new CasitaError(
      ErrorCodes.NOT_EXPOSED,
      `${entityId} exists and is allowlisted but is not exposed to Assist. Expose it in HA to enable.`,
    )
  }
  const target = serviceOf(entry, services)
  if (!target) {
    throw new CasitaError(
      ErrorCodes.SCRIPT_UNKNOWN,
      `${entityId} has no service in Home Assistant (the script is disabled or failed to load), so it cannot be run.`,
    )
  }
  // Home Assistant turns EVERY key of the call's data into a script variable, declared
  // or not, and does not check it against the script's fields. Left unchecked, the caller
  // picks variables the script's author never offered (`entity_id`, `service`, a template
  // name), and a script that reads one becomes something other than what was approved.
  // So only declared fields go through. This limits the NAMES; the value of a declared
  // field is still the caller's choice, which is why a field that selects a target or a
  // service makes the script a general remote.
  const undeclared = Object.keys(data).filter((k) => !Object.hasOwn(target.fields, k))
  if (undeclared.length > 0) {
    throw new CasitaError(
      ErrorCodes.INVALID_INPUT,
      `${entityId} does not declare ${undeclared.map((k) => `"${k}"`).join(', ')}. Declared fields: ${
        Object.keys(target.fields)
          .map((k) => `"${k}"`)
          .join(', ') || '(none)'
      }.`,
    )
  }
  // A field the script marks `required: true` must come with a value. Home Assistant does
  // not enforce this: it starts the script, which fails at the step that needs the value,
  // after any earlier steps have run, and the caller is left with an outcome it cannot
  // know. Refusing here sends nothing. `null` is not a value. Cost: casita is stricter
  // than Home Assistant, so a script whose author marked a field required but handles
  // its absence is refused where Home Assistant would have run it.
  // (Own properties only: a required field named `toString` is not given by inheritance.)
  const given = (name: string) => Object.hasOwn(data, name) && data[name] != null
  const missing = Object.entries(target.fields)
    .filter(([name, spec]) => isMapping(spec) && spec.required === true && !given(name))
    .map(([name]) => `"${name}"`)
  if (missing.length > 0) {
    throw new CasitaError(
      ErrorCodes.INVALID_INPUT,
      `${entityId} needs a value for ${missing.join(', ')}. Nothing was sent.`,
    )
  }
  const isReadable = (id: string) =>
    isReadAllowed({ exposed: snapshot.exposed[id] === true, entityId: id, policy: rt.policy })
  return { entityId, target, data, isReadable }
}

/**
 * Preview or run an allowlisted script. Each call is recorded in the audit log as
 * `refused` (with the reason), `preview`, or for a fire `dispatching` followed by
 * `completed` or `outcome_unknown`.
 *
 * One of those records is a guarantee: `dispatching` is written BEFORE the script is sent,
 * and the script is not sent if it cannot be written. The call can run for as long as the
 * script does and can end with no answer; a record written only on success left a script
 * that had run with no trace at all. The others are best effort: if the log cannot be
 * written, a refusal is still returned, a preview is still shown (nothing was sent), and
 * a finished fire is still reported.
 */
export async function runDo(rt: Runtime, args: DoArgs): Promise<DoResult> {
  const auditId = `${new Date().toISOString()}-${randomUUID().slice(0, 8)}`
  const audit = (event: string, fields: Record<string, unknown>) =>
    appendAudit(rt.config.homeDir, {
      at: new Date().toISOString(),
      audit_id: auditId,
      event,
      ...fields,
    })
  // For records written when there is already an error or a result to deliver: a log that
  // cannot be written must not replace either.
  const auditQuietly = (event: string, fields: Record<string, unknown>) => {
    try {
      audit(event, fields)
    } catch {
      // nothing useful to do; the caller's error or result stands
    }
  }

  let ready: Awaited<ReturnType<typeof prepare>>
  try {
    ready = await prepare(rt, args)
  } catch (err) {
    auditQuietly('refused', {
      requested: clip(args.script, 200),
      code: err instanceof CasitaError ? err.code : 'ERROR',
      reason: clip(describeError(err), 500),
      ...(args.input !== undefined ? { input: clip(args.input, 1000) } : {}),
      ...(args.set?.length ? { set: args.set.slice(0, 20).map((v) => clip(v, 200)) } : {}),
      ...(args.unexpected !== undefined ? { unexpected: clip(args.unexpected, 200) } : {}),
    })
    throw err
  }

  const { entityId, target, data, isReadable } = ready
  const preview = { service: `${SCRIPT_PREFIX}${target.service}`, data }
  const base = {
    ha: { url: rt.config.haUrl, ts: new Date().toISOString() },
    policy: { write_allowed: true, exposed: true, matched_script: entityId },
    preview,
    audit_id: auditId,
  }

  if (args.dryRun) {
    auditQuietly('preview', { script: entityId, ...preview })
    return { ...base, result: { dry_run: true, fired: false } }
  }

  try {
    audit('dispatching', { script: entityId, ...preview })
  } catch (err) {
    // Said outright, so the caller does not read a filesystem error as "it may have run".
    throw new CasitaError(
      ErrorCodes.AUDIT_FAILED,
      `The audit log could not be written (${describeError(err)}), so ${entityId} was NOT sent.`,
    )
  }
  let response: unknown
  try {
    response = await rt.rest.callService('script', target.service, data, {
      timeoutMs: rt.runTimeoutMs ?? RUN_TIMEOUT_MS,
    })
  } catch (err) {
    // Sent, and not confirmed finished. No answer in time, a dropped connection and an
    // HTTP error all look the same from here: Home Assistant keeps running a script
    // whose caller has gone away, and an error can arrive after half the steps ran. So
    // this is never reported as retryable; the transport's own "retryable" would have a
    // well-behaved agent run the script a second time.
    //
    // The message points at the script's trace and does not quote it. Home Assistant's
    // REST API answers a step that rejected a value with a bare "400: Bad Request", so
    // there is often no reason to pass on. The reason and the failed step are in the
    // trace, but reading it is admin-only: doing so here would use the admin token for
    // more than the registry and exposure reads it is limited to, and would hand the
    // caller Home Assistant's unfiltered error text, which can name entities the caller
    // may not read. So the caller is told where the record is and can send the owner there.
    const detail = describeError(err)
    auditQuietly('outcome_unknown', { script: entityId, error: clip(detail, 500) })
    throw new CasitaError(
      ErrorCodes.RUN_OUTCOME_UNKNOWN,
      `${entityId} was sent to Home Assistant and its outcome is unknown (${detail}). It may have run, in full or in part, and may still be running. What it did is recorded in the script's trace in Home Assistant (the step it reached, and any error), which casita cannot read. Check its effect (casita state / casita log) before sending it again.`,
      { retryable: false },
    )
  }
  // The script has run. Nothing from here on may turn that into an error: saying what
  // changed is secondary to saying that it ran. (A policy value that could not be
  // matched once threw here, after the fact, and the caller saw an exception.)
  let changed: { entity_id: string; state: string }[] = []
  try {
    changed = changedStates(response, isReadable, entityId)
  } catch {
    // reported as an empty list, which already means "nothing was seen", not "nothing happened"
  }
  auditQuietly('completed', { script: entityId, changed })
  return { ...base, result: { dry_run: false, fired: true, outcome: 'completed', changed } }
}
