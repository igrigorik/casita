// CLI wiring (incur). Each handler builds an envelope, applies --view, and
// returns it; CasitaError is mapped onto incur's structured error envelope.

import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { Cli, z } from 'incur'
import { runActions, runDo } from './cli/actions.js'
import {
  runArea,
  runCatalogDump,
  runCatalogRefresh,
  runDoctor,
  runFind,
  runInit,
  runLog,
  runOverview,
  runState,
  runStats,
  runViewCmd,
  runViewList,
} from './cli/commands.js'
import {
  buildRuntime,
  type CommonOptions,
  type Runtime,
  type RuntimeOverrides,
} from './cli/runtime.js'
import { parseParamFlags } from './cli/sql-view.js'
import { prepareView } from './cli/view.js'
import { CasitaError } from './lib/errors.js'

// The version is read from package.json, which sits one level up from this file both in a
// checkout (src/) and in an install (dist/). It is the one place a release changes it; the
// constant that used to live here had to be edited by hand to match.
const VERSION: string = createRequire(import.meta.url)('../package.json').version

// Over MCP the framework offers two ways to call a command: one for tools marked
// read-only, one for everything else. A command with no marker counts as a write, so a
// host that asks its user before every write asked before every `find`, and a host
// limited to read-only tools could not use casita at all. Every command but `run` carries
// this. "Read-only" is about the house: these commands change nothing in Home Assistant.
// They do refresh casita's own cache, which is not something a caller needs to approve.
const READ_ONLY = { annotations: { readOnlyHint: true } } as const
// `run` is the one command that can change the house. Said outright, so a host that treats
// a missing annotation loosely does not take it for a harmless tool.
const CHANGES_THE_HOUSE = { annotations: { readOnlyHint: false, destructiveHint: true } } as const

const viewOpt = {
  view: z
    .string()
    .optional()
    .describe('JMESPath projection over the envelope: inline expression, @<file>, or :<alias>.'),
}
// For reads that serve state: force a fast-clock re-pull, bypassing the snapshot TTL.
const freshOpt = {
  fresh: z
    .boolean()
    .default(false)
    .describe('Force a fresh state re-pull before serving (bypass the state-cache TTL).'),
}

type ErrFn = (o: { code: string; message: string; retryable?: boolean }) => never

/** Map CasitaError → structured c.error; rethrow the rest for incur to format. */
async function guard<T>(error: ErrFn, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    if (err instanceof CasitaError) {
      return error({ code: err.code, message: err.message, retryable: err.retryable })
    }
    throw err
  }
}

export interface CliSurface {
  /**
   * True when this process serves an agent over MCP. Every registered command becomes
   * a tool the agent can call, so the commands that exist for the operator setting
   * casita up are left out: over MCP there is no way to create a config.
   */
  mcp?: boolean
}

export function createCasitaCli(overrides: RuntimeOverrides = {}, surface: CliSurface = {}) {
  const cli = Cli.create('casita', {
    description:
      'The missing Home Assistant CLI for AI agents: structured answers, built-in and custom views.',
    format: 'json',
    version: VERSION,
    // Over MCP, list each command as its own tool. The framework's default hides them behind
    // four generic tools (search, inspect, call-read, call-write), which suits a CLI with
    // hundreds of commands. casita has twelve. Listed by name, a host can show its user
    // which command is being called, allow the reads, and ask only before `run`; behind the
    // generic tools its prompt can only say "call_write_tool". Cost: twelve tool
    // descriptions in the agent's context instead of four.
    mcp: { tools: { discovery: 'direct' } },
    // `casita skills add` is built into the CLI framework, which generates skills from the
    // command list: by default one per command. `include` adds the hand-written skill in
    // skills/, the one with the guidance. `depth: 0` makes the framework generate a single
    // skill named after the CLI instead of one per command; the hand-written skill has the
    // same name and replaces it, so exactly one skill is installed. Without `depth: 0` an
    // agent got thirteen: the real one plus twelve one-paragraph stubs that each cost
    // context in every session. The path is resolved from this file: one level up from
    // src/ in a checkout, from dist/ in an install.
    sync: { cwd: fileURLToPath(new URL('..', import.meta.url)), depth: 0, include: ['skills/*'] },
  })

  // Check --view, build the runtime, run the command, apply --view, and ALWAYS close
  // the DB handle (one writable connection per invocation).
  //
  // --view is checked first, so a typo stops the command before it does anything. A view
  // can still fail on the result itself; `keepResultIfViewFails` is for a command whose
  // work cannot be taken back (`run`): the result is returned whole with a `view_error`
  // beside it, because an error there would say "failed" about something that happened.
  const handle = (
    c: { options: Record<string, unknown>; error: ErrFn },
    fn: (rt: Runtime) => Promise<unknown>,
    opts: { keepResultIfViewFails?: boolean } = {},
  ) =>
    guard(c.error, async () => {
      const project = prepareView(c.options.view as string | undefined)
      const rt = buildRuntime(c.options as CommonOptions, overrides)
      try {
        const envelope = await fn(rt)
        try {
          return project(envelope)
        } catch (err) {
          if (!opts.keepResultIfViewFails || !(err instanceof CasitaError)) throw err
          return { ...(envelope as Record<string, unknown>), view_error: err.message }
        }
      } finally {
        rt.close()
      }
    })

  // ── init ────────────────────────────────────────────────────────────
  if (!surface.mcp) {
    cli.command('init', {
      description:
        'Scaffold ~/.casita/config.yaml with a starter policy. Never writes the token, never replaces a config.',
      args: z.object({}),
      options: z.object({
        url: z.string().optional().describe('HA base URL to seed into the config.'),
      }),
      async run(c) {
        return guard(c.error, async () => runInit({ url: c.options.url }))
      },
    })
  }

  // ── catalog ──────────────────────────────────────────────────────────
  const catalog = Cli.create('catalog', {
    description: 'Build and inspect the cached house structure.',
  })
    .command('refresh', {
      mcp: READ_ONLY,
      description: 'Re-import registries + exposure into the local catalog (blocking).',
      args: z.object({}),
      options: z.object({ ...viewOpt }),
      async run(c) {
        return handle(c, (rt) => runCatalogRefresh(rt))
      },
    })
    .command('show', {
      mcp: READ_ONLY,
      description: 'Dump the readable catalog (compact); refreshes if stale.',
      args: z.object({}),
      options: z.object({ ...viewOpt, ...freshOpt }),
      async run(c) {
        return handle(c, (rt) => runCatalogDump(rt))
      },
    })
  cli.command(catalog)

  // ── find ─────────────────────────────────────────────────────────────
  cli.command('find', {
    mcp: READ_ONLY,
    description: 'Search readable entities by text, structure, and live state.',
    args: z.object({
      query: z.string().optional().describe('Free-text query (name/id/alias/area).'),
    }),
    options: z.object({
      ...viewOpt,
      area: z.string().optional().describe('Filter by area name.'),
      domain: z.string().optional().describe('Filter by domain (sensor, light, ...).'),
      deviceClass: z
        .string()
        .optional()
        .describe('Filter by device_class (battery, temperature, ...).'),
      state: z.string().optional().describe('Exact live-state match, e.g. on.'),
      below: z.coerce.number().optional().describe('Numeric live state below N.'),
      above: z.coerce.number().optional().describe('Numeric live state above N.'),
      limit: z.coerce.number().optional().describe('Cap results.'),
      ...freshOpt,
    }),
    async run(c) {
      return handle(c, (rt) =>
        runFind(rt, {
          query: c.args.query,
          area: c.options.area,
          domain: c.options.domain,
          deviceClass: c.options.deviceClass,
          state: c.options.state,
          below: c.options.below,
          above: c.options.above,
          limit: c.options.limit,
          fresh: c.options.fresh,
        }),
      )
    },
  })

  // ── state ────────────────────────────────────────────────────────────
  cli.command('state', {
    mcp: READ_ONLY,
    description: 'Full state + attributes for one entity.',
    args: z.object({
      entity_id: z.string().describe('Entity id, e.g. sensor.kitchen_temperature.'),
    }),
    options: z.object({ ...viewOpt, ...freshOpt }),
    async run(c) {
      return handle(c, (rt) => runState(rt, c.args.entity_id))
    },
  })

  // ── area ─────────────────────────────────────────────────────────────
  cli.command('area', {
    mcp: READ_ONLY,
    description: 'List readable entities in an area.',
    args: z.object({ name: z.string().describe('Area name, e.g. Garage.') }),
    options: z.object({ ...viewOpt, ...freshOpt }),
    async run(c) {
      return handle(c, (rt) => runArea(rt, c.args.name))
    },
  })

  // ── overview ─────────────────────────────────────────────────────────
  cli.command('overview', {
    mcp: READ_ONLY,
    description: 'Whole-house rollup by area: counts, active, anomalies.',
    args: z.object({}),
    options: z.object({ ...viewOpt, ...freshOpt }),
    async run(c) {
      return handle(c, (rt) => runOverview(rt))
    },
  })

  // ── view (read-only SQL) ────────────────────────────────────────────
  cli.command('view', {
    mcp: READ_ONLY,
    description:
      'Run a view: read-only SQL over the house DB (SELECT only). No arg lists the built-in views. ' +
      'Pair with --view to JMESPath-project the rows.',
    args: z.object({
      source: z
        .string()
        .optional()
        .describe('Inline SQL, @<file>, or :<alias>. Omit to list the built-in views.'),
    }),
    options: z.object({
      ...viewOpt,
      ...freshOpt,
      param: z
        .array(z.string())
        .default([])
        .describe('Bind a SQL named param: name=value (repeatable).'),
      limit: z.coerce.number().optional().describe('Cap rows (default 500).'),
    }),
    async run(c) {
      if (!c.args.source) {
        return guard(c.error, async () => {
          // Checked before the listing reads the views directory, like every other command.
          const project = prepareView(c.options.view)
          return project(runViewList())
        })
      }
      const source = c.args.source
      return handle(c, (rt) =>
        runViewCmd(rt, {
          source,
          params: parseParamFlags(c.options.param),
          fresh: c.options.fresh,
          limit: c.options.limit,
        }),
      )
    },
  })

  // ── stats ────────────────────────────────────────────────────────────
  cli.command('stats', {
    mcp: READ_ONLY,
    description:
      'Numeric anomaly/trend over recorder history. Default: current vs same-hour-of-day baseline. --trend: recent vs prior window + attribution.',
    args: z.object({}),
    options: z.object({
      ...viewOpt,
      id: z
        .array(z.string())
        .default([])
        .describe('Entity id to include (repeatable). Or select with --device-class/--platform.'),
      deviceClass: z
        .string()
        .optional()
        .describe('Select all readable entities with this device_class (e.g. power, temperature).'),
      platform: z
        .string()
        .optional()
        .describe(
          'Select all readable entities from this integration platform (e.g. emporia_vue).',
        ),
      trend: z
        .boolean()
        .default(false)
        .describe(
          'Trend mode: trailing window vs prior window + attribution. Default: point anomaly.',
        ),
      days: z.coerce
        .number()
        .default(7)
        .describe('Window size in days (default 7). Trend compares trailing N vs the prior N.'),
      period: z
        .enum(['hour', '5minute', 'day'])
        .default('hour')
        .describe('Recorder period granularity (default hour).'),
    }),
    async run(c) {
      return handle(c, (rt) =>
        runStats(rt, {
          ids: c.options.id,
          deviceClass: c.options.deviceClass,
          platform: c.options.platform,
          days: c.options.days,
          period: c.options.period,
          trend: c.options.trend,
        }),
      )
    },
  })

  // ── log ──────────────────────────────────────────────────────────────
  cli.command('log', {
    mcp: READ_ONLY,
    description:
      'Recent activity. No target: house-wide. With an entity: its history + logbook. --since tunes depth.',
    args: z.object({
      target: z
        .string()
        .optional()
        .describe('Optional entity id to investigate. Omit for house-wide activity.'),
    }),
    options: z.object({
      ...viewOpt,
      since: z.coerce.number().default(24).describe('Lookback window in hours (default 24).'),
    }),
    async run(c) {
      return handle(c, (rt) => runLog(rt, c.args.target, c.options.since))
    },
  })

  // ── doctor ───────────────────────────────────────────────────────────
  cli.command('doctor', {
    mcp: READ_ONLY,
    description: 'Health + access scope: config, token, catalog, reachability, policy ∩ exposure.',
    args: z.object({}),
    options: z.object({
      skipNetwork: z.boolean().default(false).describe('Skip the HA reachability probe.'),
    }),
    async run(c) {
      return runDoctor({ skipNetwork: c.options.skipNetwork })
    },
  })

  // ── actions ──────────────────────────────────────────────────────────
  cli.command('actions', {
    mcp: READ_ONLY,
    description: 'List allowed actions with their input schemas.',
    args: z.object({}),
    options: z.object({ ...viewOpt }),
    async run(c) {
      return handle(c, (rt) => runActions(rt))
    },
  })

  // ── run ───────────────────────────────────────────────────────────
  cli.command('run', {
    mcp: CHANGES_THE_HOUSE,
    description:
      'Run an allowed script by name. Previews by default; --execute fires. If the outcome comes back unknown, check its effect before sending it again.',
    args: z.object({
      script: z.string().describe('Action to run (script name; `script.` prefix optional).'),
      // Not a real argument: a slot that catches anything typed after the script name so
      // it can be refused (see runDo). Without it the parser drops such a word silently.
      unexpected: z
        .string()
        .optional()
        .describe('Not accepted. `run` takes one script name; `--execute` takes no value.'),
    }),
    options: z.object({
      ...viewOpt,
      input: z.string().optional().describe('JSON object of script variables.'),
      set: z
        .array(z.string())
        .default([])
        .describe('Set one script field: /field=value (repeatable). Nested values: --input.'),
      execute: z.boolean().default(false).describe('Actually fire. Omitted = dry-run preview.'),
    }),
    async run(c) {
      return handle(
        c,
        (rt) =>
          runDo(rt, {
            script: c.args.script,
            input: c.options.input,
            set: c.options.set,
            unexpected: c.args.unexpected,
            dryRun: !c.options.execute,
          }),
        { keepResultIfViewFails: true },
      )
    },
  })

  return cli
}
