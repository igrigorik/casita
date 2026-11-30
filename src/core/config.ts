// Configuration + token resolution.
//
// Precedence (highest wins): explicit override (flag) > env > config.yaml > default.
// The token is "just a token" — how it is provisioned (Keychain, age, vault) is
// out of scope for the CLI. We read it from CASITA_HA_TOKEN (or an override) and
// never persist, log, or print it.

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { CasitaError, ErrorCodes } from '../lib/errors.js'
import { FAIL_CLOSED_POLICY, type Policy, parsePolicy } from './policy.js'

export interface ResolvedConfig {
  haUrl: string
  token: string
  /**
   * Optional admin token, used ONLY to read the registries and the exposure list
   * (the admin-gated WS reads). Three commands make that read: `catalog refresh`,
   * and `actions` and `run`, which check exposure live. Undefined ⇒ that read
   * falls back to `token` (single-token mode). The entire data plane — states,
   * logbook, history, and the service call a write makes — always uses `token`.
   */
  adminToken?: string | undefined
  homeDir: string
  catalogTtlS: number
  /** TTL for the fast-clock state snapshot; reads re-pull /api/states when older. */
  stateTtlS: number
  /** Path to the per-entity context annotations file (default ~/.casita/context.yaml). */
  contextPath: string
  /** Parsed policy. EMPTY_POLICY if absent; FAIL_CLOSED_POLICY (deny all) if invalid. */
  policy: Policy
  /** Set when the policy block failed validation; commands run fail-closed and report this. */
  policyError?: string | undefined
}

export interface ConfigOverrides {
  url?: string | undefined
  token?: string | undefined
  /** Override the env source (test injection). */
  env?: Record<string, string | undefined>
  /** Override the home dir (test injection); defaults to ~/.casita. */
  homeDir?: string | undefined
  /** Override the admin token (test injection). */
  adminToken?: string | undefined
}

interface ConfigFile {
  ha_url?: string
  token_env?: string
  admin_token_env?: string
  catalog_ttl_s?: number
  state_ttl_s?: number
  /** Override the context annotations path (e.g. point at the agent workspace repo). */
  context_path?: string
  policy?: unknown
}

/**
 * Parse the policy block. A VALID-but-absent policy ⇒ EMPTY_POLICY (reads via
 * exposure, no writes). A PRESENT-but-INVALID policy ⇒ FAIL_CLOSED_POLICY: deny
 * all reads AND writes, with a recorded error. Fail closed BOTH ways on a broken
 * policy — never silently drop the owner's intended read denies. `doctor`
 * surfaces the error. A config file that exists but could not be read or parsed
 * (`fileError`) is the same case: whatever policy it holds is one we cannot see.
 */
function resolvePolicy(
  file: ConfigFile,
  fileError?: string,
): { policy: Policy; policyError?: string } {
  if (fileError) return { policy: FAIL_CLOSED_POLICY, policyError: fileError }
  try {
    return { policy: parsePolicy(file.policy) }
  } catch (err) {
    return { policy: FAIL_CLOSED_POLICY, policyError: (err as Error).message }
  }
}

/**
 * Read config.yaml. No file is a normal state (env can fully drive the CLI) and so
 * is an empty one. A file that EXISTS but cannot be read, is not valid YAML, or is
 * not a mapping is reported through `error` and must not be treated as absent: with
 * the URL coming from the environment, "absent" would quietly run with no read-denies
 * after a single stray character in the file.
 */
function readConfigFile(homeDir: string): { file: ConfigFile; error?: string } {
  let raw: string
  try {
    raw = readFileSync(join(homeDir, 'config.yaml'), 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { file: {} }
    return { file: {}, error: `config.yaml could not be read: ${(err as Error).message}` }
  }
  let parsed: unknown
  try {
    parsed = parseYaml(raw)
  } catch (err) {
    return { file: {}, error: `config.yaml is not valid YAML: ${(err as Error).message}` }
  }
  if (parsed === null || parsed === undefined) return { file: {} }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { file: {}, error: 'config.yaml must be a mapping of settings' }
  }
  return { file: parsed as ConfigFile }
}

/**
 * Resolve config without requiring a token. Used by commands that may run
 * offline (e.g. catalog dump from cache). Throws only on a missing HA URL.
 */
export function resolveConfigNoToken(
  overrides: ConfigOverrides = {},
): Omit<ResolvedConfig, 'token' | 'adminToken'> {
  const env = overrides.env ?? process.env
  const homeDir = overrides.homeDir ?? env.CASITA_HOME ?? join(homedir(), '.casita')
  const { file, error: fileError } = readConfigFile(homeDir)

  const haUrl = overrides.url ?? env.CASITA_HA_URL ?? file.ha_url
  if (!haUrl) {
    throw new CasitaError(
      ErrorCodes.CONFIG_MISSING,
      'No Home Assistant URL. Set CASITA_HA_URL, pass --url, or add ha_url to config.yaml.',
    )
  }

  return {
    haUrl: haUrl.replace(/\/+$/, ''),
    homeDir,
    catalogTtlS: file.catalog_ttl_s ?? 3600,
    stateTtlS: file.state_ttl_s ?? 30,
    contextPath: file.context_path ?? join(homeDir, 'context.yaml'),
    ...resolvePolicy(file, fileError),
  }
}

/**
 * Soft token resolution honoring `token_env` indirection, without throwing.
 * Used by diagnostics (doctor) that must REPORT a missing token, not fail.
 */
export function tryResolveToken(overrides: ConfigOverrides = {}): {
  token: string | undefined
  tokenEnvName: string
} {
  const env = overrides.env ?? process.env
  const homeDir = overrides.homeDir ?? env.CASITA_HOME ?? join(homedir(), '.casita')
  const { file } = readConfigFile(homeDir)
  const tokenEnvName = file.token_env ?? 'CASITA_HA_TOKEN'
  return { token: overrides.token ?? env[tokenEnvName] ?? env.CASITA_HA_TOKEN, tokenEnvName }
}

/**
 * Soft admin-token resolution (no throw). The admin token is OPTIONAL: when
 * absent, the catalog-refresh seam falls back to the standard token. Used by
 * `doctor` to report whether a dedicated admin token is configured.
 */
export function tryResolveAdminToken(overrides: ConfigOverrides = {}): {
  adminToken: string | undefined
  adminTokenEnvName: string
} {
  const env = overrides.env ?? process.env
  const homeDir = overrides.homeDir ?? env.CASITA_HOME ?? join(homedir(), '.casita')
  const { file } = readConfigFile(homeDir)
  const adminTokenEnvName = file.admin_token_env ?? 'CASITA_HA_ADMIN_TOKEN'
  return { adminToken: overrides.adminToken ?? env[adminTokenEnvName], adminTokenEnvName }
}

/** Resolve full config including the token. Throws if the token is absent. */
export function resolveConfig(overrides: ConfigOverrides = {}): ResolvedConfig {
  const env = overrides.env ?? process.env
  const base = resolveConfigNoToken(overrides)
  const { file } = readConfigFile(base.homeDir)
  const tokenEnvName = file.token_env ?? 'CASITA_HA_TOKEN'

  const token = overrides.token ?? env[tokenEnvName] ?? env.CASITA_HA_TOKEN
  if (!token) {
    throw new CasitaError(
      ErrorCodes.TOKEN_MISSING,
      `No Home Assistant token. Set ${tokenEnvName} (or pass --token). Provisioning is out of scope for the CLI.`,
    )
  }

  // Admin token is resolved without its own indirection-default fallback to the
  // standard env: an unset admin token is undefined (NOT silently the standard
  // token here). The refresh seam in runtime.ts applies the `adminToken ?? token`
  // fallback explicitly, so single-token setups keep working without declaring
  // the same token twice.
  const adminTokenEnvName = file.admin_token_env ?? 'CASITA_HA_ADMIN_TOKEN'
  const adminToken = overrides.adminToken ?? env[adminTokenEnvName]

  return { ...base, token, adminToken }
}
