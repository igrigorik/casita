# casita

A CLI that lets an AI agent read a Home Assistant install and run the scripts its owner allows. The guide an agent follows to use it is `skills/casita/SKILL.md`.

## If you were asked to install casita

Follow "Quickstart" in `README.md`. In short: `npm install -g casita`, then `casita skills add` (for OpenClaw and Hermes: `npx skills add igrigorik/casita`), then `casita doctor`. Setup needs the Home Assistant URL and a long-lived access token from the owner. Ask for them; do not guess.

## Working on this repo

- `pnpm install`, then `pnpm test`, `pnpm typecheck`, `pnpm lint`. `pnpm test:integration` needs a live Home Assistant and is opt-in.
- Node 22.16 or newer.
- `src/fence.test.ts` and `src/run.fence.test.ts` run every command against a fake Home Assistant. A new command needs an entry in the first one, or that test fails.
- `src/packaging.test.ts` pins what an installing agent depends on: the skill's frontmatter, the versions, the `bin` entry and the plugin manifest.

## What must not get weaker

The caller of this CLI may be the agent it constrains.

- An entity is readable only if it is exposed to Assist and not read-denied. Its state and attributes are never stored or returned otherwise.
- The only thing casita asks Home Assistant to do is run a script the policy allows, checked against Home Assistant at the moment of the call.
- No command that talks to Home Assistant takes its URL or token as an argument, and `init` never replaces a config.
- A script is recorded in the audit log before it is sent.

A change that relaxes one of these is a design decision for the maintainer, not an implementation detail.
