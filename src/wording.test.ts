// One name for one thing.
//
// The command is `view`, and the README and the help call what it runs a "view". An earlier
// name for the same thing, "lens", survived in the skill, in the comments of the shipped view
// files (`casita view` prints the first of those as each view's `doc`) and in the source. An
// agent reading the skill met two words and had to work out that they meant one thing.

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('..', import.meta.url))
const THIS_FILE = 'src/wording.test.ts'

/** Everything a person or an agent reads: the docs, the skill, the view files and the source. */
function textFiles(): string[] {
  const files = ['README.md', 'AGENTS.md']
  for (const dir of ['skills', 'views', 'src']) {
    for (const entry of readdirSync(join(root, dir), { recursive: true }) as string[]) {
      if (/\.(md|sql|ts)$/.test(entry)) files.push(join(dir, entry))
    }
  }
  return files.filter((file) => file !== THIS_FILE)
}

describe('wording', () => {
  it('calls a view a view, never a lens', () => {
    const found: string[] = []
    for (const file of textFiles()) {
      readFileSync(join(root, file), 'utf-8')
        .split('\n')
        .forEach((line, i) => {
          if (/\blens(es)?\b/i.test(line)) found.push(`${file}:${i + 1}`)
        })
    }
    expect(found).toEqual([])
  })
})
