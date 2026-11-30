// Public exports (for tests and embedding).

export { buildRuntime } from './cli/runtime.js'
export { createCasitaCli } from './cli.js'
export { buildCatalog, catalogAgeS, ensureCatalogFresh, isStale } from './core/catalog.js'
export { resolveConfig, resolveConfigNoToken } from './core/config.js'
export { find, ftsRank, materialize, openDb, runView } from './core/db.js'
export { HaRest } from './core/ha-rest.js'
export { fetchRegistrySnapshot } from './core/ha-ws.js'
export {
  EMPTY_POLICY,
  evaluateWrite,
  isReadAllowed,
  parsePolicy,
  STARTER_POLICY,
  starterConfigYaml,
} from './core/policy.js'
export { searchCatalog } from './core/search.js'
export { CasitaError, ErrorCodes } from './lib/errors.js'
export * from './lib/types.js'
