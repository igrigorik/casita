// Copies the version in package.json into the skill's frontmatter.
//
// package.json is the one place a release changes the version: the CLI reads it at run
// time, and `npm version` runs this script (see "version" in package.json) so the skill
// file says the same. The skill keeps its own copy because it is installed on its own, away
// from package.json, and a reader of an installed skill should be able to tell which
// release it came from. src/packaging.test.ts fails if the two ever disagree.
import { readFileSync, writeFileSync } from 'node:fs'

const root = new URL('..', import.meta.url)
const { version } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))
const skill = new URL('skills/casita/SKILL.md', root)
const before = readFileSync(skill, 'utf8')
// The first `version:` line inside the frontmatter's metadata block, and only that one.
const line = /^(---\n[\s\S]*?\nmetadata:\n(?: {2}.*\n)*? {2}version: )"[^"\n]*"/
if (!line.test(before)) {
  console.error('sync-skill-version: no metadata.version line in skills/casita/SKILL.md')
  process.exit(1)
}
writeFileSync(skill, before.replace(line, `$1"${version}"`))
console.log(`skills/casita/SKILL.md: metadata.version is ${version}`)
