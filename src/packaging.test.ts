// What an agent installing casita depends on, pinned.
//
// None of this is exercised by running the CLI: it is metadata other tools read. OpenClaw
// decides from the skill's frontmatter whether the skill is usable and how to install the
// binary; Hermes reads its own keys from the same file; npm reads package.json. A wrong
// value here fails quietly on someone else's machine (the skill showed as "Ready" on
// OpenClaw with no binary installed, because the key it carried was one nothing reads).

import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { createCasitaCli } from './cli.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = (path: string) => readFileSync(join(root, path), 'utf-8')
const pkg = JSON.parse(read('package.json'))
const skillText = read('skills/casita/SKILL.md')
const frontmatter = parseYaml(skillText.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? '') as Record<
  string,
  // biome-ignore lint/suspicious/noExplicitAny: free-form metadata read by other tools
  any
>

async function serve(argv: string[]): Promise<string> {
  let out = ''
  await createCasitaCli().serve(argv, {
    stdout: (s: string) => {
      out += s
    },
    exit: () => {},
    env: {},
  })
  return out
}

describe('the skill, as other tools read it', () => {
  it('uses the Agent Skills keys, plus the two Hermes reads at the top level', () => {
    const spec = ['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools']
    const hermes = ['prerequisites', 'required_environment_variables']
    expect(Object.keys(frontmatter).filter((k) => ![...spec, ...hermes].includes(k))).toEqual([])
    expect(frontmatter.name).toBe('casita') // must equal the directory name
    expect(frontmatter.description.length).toBeGreaterThan(40)
    expect(frontmatter.description.length).toBeLessThanOrEqual(1024)
    expect(frontmatter.compatibility.length).toBeLessThanOrEqual(500)
  })

  it('tells OpenClaw which binary it needs and how to install it', () => {
    const oc = frontmatter.metadata.openclaw
    expect(oc.requires.bins).toEqual(['casita'])
    expect(oc.primaryEnv).toBe('CASITA_HA_TOKEN')
    expect(oc.install).toEqual([
      { id: 'node', kind: 'node', package: pkg.name, bins: ['casita'], label: expect.any(String) },
    ])
    expect(Object.keys(pkg.bin)).toEqual(oc.requires.bins)
  })

  it('tells Hermes the same two things', () => {
    expect(frontmatter.prerequisites.commands).toEqual(['casita'])
    expect(frontmatter.required_environment_variables.map((v: { name: string }) => v.name)).toEqual(
      ['CASITA_HA_TOKEN'],
    )
  })

  it('names the token variable the CLI actually reads', () => {
    expect(read('src/core/config.ts')).toContain("?? 'CASITA_HA_TOKEN'")
  })

  it('carries the same version as the package and the CLI', async () => {
    expect(frontmatter.metadata.version).toBe(pkg.version)
    expect((await serve(['--version'])).trim()).toBe(pkg.version)
  })

  it('tells the agent how to install and check the CLI', () => {
    expect(skillText).toMatch(/^## Setup$/m)
    expect(skillText).toContain(`npm install -g ${pkg.name}`)
    expect(skillText).toContain('casita doctor')
  })
})

describe('the package', () => {
  it('can be published, and builds before it is packed', () => {
    expect(pkg.private).toBeUndefined()
    expect(pkg.scripts.prepack).toBe('tsup')
    for (const path of ['bin', 'dist', 'skills', 'views']) expect(pkg.files).toContain(path)
  })

  it('the command is the shim, and the shim says so when the CLI was never built', () => {
    // No leading "./": npm rewrites that form when it publishes, with a warning that says
    // the entry "was invalid and removed". It is not removed, but nobody should have to know.
    expect(pkg.bin.casita).toBe('bin/casita.js')
    const dir = mkdtempSync(join(tmpdir(), 'casita-shim-'))
    try {
      mkdirSync(join(dir, 'bin'))
      copyFileSync(join(root, 'bin/casita.js'), join(dir, 'bin/casita.js'))
      writeFileSync(join(dir, 'package.json'), '{"type":"module"}')
      const run = spawnSync(process.execPath, [join(dir, 'bin/casita.js'), '--version'], {
        encoding: 'utf-8',
      })
      expect(run.status).toBe(1)
      expect(run.stderr).toMatch(/has not been built/)
      expect(run.stderr).toContain(`npm install -g ${pkg.name}`)
      expect(run.stdout).toBe('')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('what the skill says about output', () => {
  /** Every command the CLI offers, found from its own help so a new one is covered. */
  async function commands(prefix: string[] = []): Promise<string[][]> {
    const help = await serve([...prefix, '--help'])
    const section = help.match(/\nCommands:\n([\s\S]*?)\n\n/)?.[1]
    if (!section) return [prefix]
    const names = [...section.matchAll(/^ {2}(\S+)/gm)].map((m) => m[1] as string)
    return (await Promise.all(names.map((name) => commands([...prefix, name])))).flat()
  }

  it('names the answers that are not the { ha, result } envelope', async () => {
    // The skill told an agent that every command returns { ha, result } and takes --view.
    // `doctor` and `init` do neither, and `doctor --view` is an error: two evaluation runs
    // ended a health check on "Unknown flag: --view".
    const all = await commands()
    expect(all.map((c) => c.join(' '))).toEqual(expect.arrayContaining(['find', 'catalog show']))
    const without: string[] = []
    for (const command of all) {
      const help = await serve([...command, '--help'])
      if (!help.includes('--view')) without.push(command.join(' '))
    }
    expect(without.sort()).toEqual(['doctor', 'init'])

    const said =
      skillText.match(/\*\*Casita reads via structured JSON[\s\S]*?(?=\n- \*\*)/)?.[0] ?? ''
    for (const name of without) expect(said, name).toContain(`\`${name}\``)

    // A bare `casita view` lists the views at the top level, not under `result`.
    const listing = JSON.parse(await serve(['view', '--format', 'json']))
    expect(Object.keys(listing)).toEqual(['views'])
    expect(said).toContain('{ views }')
  })
})

describe('the other ways the skill gets installed', () => {
  it('the Claude Code plugin manifest points at the skill', () => {
    const manifest = JSON.parse(read('.claude-plugin/marketplace.json'))
    expect(manifest.plugins).toHaveLength(1)
    const [plugin] = manifest.plugins
    // Skill paths are relative to the plugin's folder, not to the repository.
    for (const skill of plugin.skills) {
      expect(existsSync(join(root, plugin.source, skill, 'SKILL.md')), skill).toBe(true)
    }
  })

  it("the Claude Code plugin's folder holds no package.json", () => {
    // Claude Code copies the plugin's folder on install and, if it finds a package.json
    // there, tries to install what it lists. With the repository root as the folder it
    // copied the whole source tree, declined the pnpm lockfile, and showed every user
    // "The packages it lists were not installed". The plugin is the skill and nothing else.
    const [plugin] = JSON.parse(read('.claude-plugin/marketplace.json')).plugins
    expect(existsSync(join(root, plugin.source, 'package.json'))).toBe(false)
  })

  it('`casita skills add` offers one skill: the hand-written one', async () => {
    // The CLI framework generates a one-paragraph skill per command. Installed next to the
    // real skill they made thirteen entries in an agent's skill list where one is wanted,
    // each costing context in every session and none saying anything the real one does not.
    const listed = await serve(['skills', 'list'])
    //
    // This checks the list. That the one installed file is the hand-written skill is
    // checked in CI, on the packed install and in a throwaway home: installing from a
    // test would write into the agent folders of whoever runs the suite.
    const names = [...listed.matchAll(/^\s*[✓✗]\s+(\S+)/gm)].map((m) => m[1])
    expect(names).toEqual(['casita'])
  })
})
