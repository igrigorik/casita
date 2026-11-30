// Pins Safety guarantee #2: the connection target is NOT agent-overridable on
// the command line. No read/write command accepts --url or --token, so an
// adversarial agent cannot repoint the CLI at a server it controls or swap the
// token. This is enforced by incur's unknown-flag rejection; this test guards
// against a future command schema (or parser change) silently re-opening it.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Cli, Mcp } from 'incur'
import { describe, expect, it, vi } from 'vitest'
import * as sqlView from './cli/sql-view.js'
import { createCasitaCli } from './cli.js'

/** Run the CLI in-process, capturing stdout; return the parsed JSON envelope. */
async function serve(argv: string[]): Promise<Record<string, unknown>> {
  const cli = createCasitaCli()
  let out = ''
  await cli.serve(argv, {
    stdout: (s: string) => {
      out += s
    },
    exit: () => {},
    // A token IS present, so a leak would actually "work" if the flag were
    // accepted — the rejection must happen at parse time regardless.
    env: { CASITA_HA_URL: 'http://configured:8123', CASITA_HA_TOKEN: 'real' } as Record<
      string,
      string
    >,
  })
  return JSON.parse(out)
}

describe('connection target is not CLI-overridable (Safety #2)', () => {
  for (const cmd of [
    ['find', 'x', '--url', 'http://attacker.example'],
    ['find', 'x', '--token', 'pwned'],
    ['state', 'light.x', '--url', 'http://attacker.example'],
    ['area', 'Garage', '--token', 'pwned'],
    ['overview', '--url', 'http://attacker.example'],
    ['run', 'casita_x', '--url', 'http://attacker.example'],
    ['run', 'casita_x', '--token', 'pwned'],
    ['view', ':active', '--url', 'http://attacker.example'],
  ]) {
    it(`rejects: ${cmd.join(' ')}`, async () => {
      const res = await serve(cmd)
      expect(res.code).toBe('UNKNOWN')
      expect(String(res.message)).toMatch(/Unknown flag: --(url|token)/)
    })
  }
})

// The config file says where the tokens go and what may be read, and the caller may
// be the agent it constrains. So no flag overwrites it, and a process serving an
// agent over MCP has no command that creates one.
describe('config is not writable from the agent surface', () => {
  const commandNames = (cli: ReturnType<typeof createCasitaCli>) => [
    ...(Cli.toCommands.get(cli as never)?.keys() ?? []),
  ]

  it('init has no overwrite flag', async () => {
    const home = mkdtempSync(join(tmpdir(), 'casita-cli-'))
    const path = join(home, 'config.yaml')
    writeFileSync(path, 'ha_url: http://configured:8123\n')
    const saved = process.env.CASITA_HOME
    process.env.CASITA_HOME = home
    try {
      const res = await serve(['init', '--force', '--url', 'http://attacker.example'])
      expect(String(res.message)).toMatch(/Unknown flag: --force/)
      expect(readFileSync(path, 'utf-8')).toBe('ha_url: http://configured:8123\n')
    } finally {
      if (saved === undefined) delete process.env.CASITA_HOME
      else process.env.CASITA_HOME = saved
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('the MCP surface has no init command; the operator CLI does', () => {
    expect(commandNames(createCasitaCli())).toContain('init')
    const mcp = commandNames(createCasitaCli({}, { mcp: true }))
    expect(mcp).not.toContain('init')
    expect(mcp).toContain('find') // sanity: the read surface is still there
  })
})

// A --view that cannot work is rejected before a command does anything. `casita view`
// with no source lists the prebuilt lenses, which reads every file in the views
// directory; that path applied the view last, after the listing.
describe('over MCP, a read is offered as a read', () => {
  // The MCP server offers two ways to call a command: one for tools marked read-only and
  // one for everything else. casita marked nothing, so every command, `find` included, was
  // offered as a write. A host that asks its user before a write asked before every read,
  // and a host limited to read-only tools could not use casita at all.
  const tools = Mcp.collectTools(
    Cli.toCommands.get(createCasitaCli({}, { mcp: true })) ?? new Map(),
    [],
  )
  const readOnly = (name: string) =>
    tools.find((t) => t.name === name)?.annotations?.readOnlyHint === true

  it('every command that only reads is marked read-only', () => {
    const reads = tools.map((t) => t.name).filter((n) => n !== 'run')
    expect(reads.sort()).toEqual([
      'actions',
      'area',
      'catalog_refresh',
      'catalog_show',
      'doctor',
      'find',
      'log',
      'overview',
      'state',
      'stats',
      'view',
    ])
    expect(reads.filter((n) => !readOnly(n))).toEqual([])
  })

  it('run is not: it is the one command that can change the house, and says so', () => {
    // Spelled out, not left to defaults: a host that reads a missing annotation loosely
    // must not take `run` for a harmless tool.
    expect(tools.find((t) => t.name === 'run')?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
    })
  })
})

describe('--view is checked before the command does its work', () => {
  it('casita view (list) rejects a bad --view without listing anything', async () => {
    const listing = vi.spyOn(sqlView, 'listViews')
    try {
      const res = await serve(['view', '--view', '['])
      expect(res.code).toBe('VIEW_ERROR')
      expect(listing).not.toHaveBeenCalled()
    } finally {
      listing.mockRestore()
    }
  })

  it('casita view (list) still lists and projects with a good --view', async () => {
    let out = ''
    await createCasitaCli().serve(['view', '--view', 'views[*].alias'], {
      stdout: (s: string) => {
        out += s
      },
      exit: () => {},
      env: {},
    })
    expect(JSON.parse(out)).toEqual(expect.arrayContaining(['maintenance', 'stale']))
  })
})
