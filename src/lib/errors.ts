// Structured error codes. Every code is a public contract the agent recovers on.

export const ErrorCodes = {
  INVALID_INPUT: 'INVALID_INPUT',
  CONFIG_MISSING: 'CONFIG_MISSING',
  CONFIG_INVALID: 'CONFIG_INVALID',
  TOKEN_MISSING: 'TOKEN_MISSING',
  HA_UNREACHABLE: 'HA_UNREACHABLE',
  HA_ERROR: 'HA_ERROR',
  // The HA call requires an admin user but the token in use is non-admin.
  // Distinct from HA_ERROR so the agent (and doctor) can recover specifically:
  // "catalog refresh needs an admin token".
  HA_ADMIN_REQUIRED: 'HA_ADMIN_REQUIRED',
  CATALOG_MISSING: 'CATALOG_MISSING',
  ENTITY_UNKNOWN: 'ENTITY_UNKNOWN',
  AREA_UNKNOWN: 'AREA_UNKNOWN',
  READ_NOT_ALLOWED: 'READ_NOT_ALLOWED',
  WRITE_NOT_ALLOWED: 'WRITE_NOT_ALLOWED',
  WRITE_DENIED: 'WRITE_DENIED',
  NOT_EXPOSED: 'NOT_EXPOSED',
  SCRIPT_UNKNOWN: 'SCRIPT_UNKNOWN',
  // A script call was sent and Home Assistant did not confirm it finished (no answer in
  // time, or an error). The script may have run, in full or in part. Never retryable:
  // re-sending is how a script runs twice.
  RUN_OUTCOME_UNKNOWN: 'RUN_OUTCOME_UNKNOWN',
  // A script was about to be sent and the audit record could not be written first, so it
  // was not sent. Nothing happened in the house.
  AUDIT_FAILED: 'AUDIT_FAILED',
  VIEW_ERROR: 'VIEW_ERROR',
} as const

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes]

/**
 * Produce a legible description of a network error. Node's Happy-Eyeballs
 * (autoSelectFamily) raises an AggregateError whose `.message` is empty when
 * every candidate address fails; undici wraps the real cause under `.cause`.
 * Both produce a useless "" message, so we unwrap sub-errors / codes / cause.
 */
export function describeNetError(err: unknown, depth = 0): string {
  // biome-ignore lint/suspicious/noExplicitAny: probing heterogeneous error shapes
  const e = err as any
  if (e && Array.isArray(e.errors) && e.errors.length) {
    const parts = e.errors.map(
      (s: { code?: string; address?: string; port?: number; message?: string }) => {
        const code = s?.code ?? s?.message ?? 'error'
        return s?.address ? `${code} ${s.address}${s.port ? `:${s.port}` : ''}` : `${code}`
      },
    )
    return `all connection attempts failed: ${[...new Set(parts)].join(', ')}`
  }
  if (e?.code) return `${e.code}${e.address ? ` (${e.address}${e.port ? `:${e.port}` : ''})` : ''}`
  // Unwrap undici/ws nested causes, but cap the chain depth: a cyclic or
  // pathologically-deep `cause` graph must not blow the stack. Past the cap we
  // fall through to the message/name below rather than recursing further.
  if (e?.cause && depth < 8) return describeNetError(e.cause, depth + 1)
  if (e?.message) return e.message
  return e?.constructor?.name ?? String(e)
}

/** Thrown across the codebase; the CLI boundary maps it onto incur's c.error. */
export class CasitaError extends Error {
  code: ErrorCode
  retryable: boolean
  constructor(code: ErrorCode, message: string, opts: { retryable?: boolean } = {}) {
    super(message)
    this.name = 'CasitaError'
    this.code = code
    this.retryable = opts.retryable ?? false
  }
}
