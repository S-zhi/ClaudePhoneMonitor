/** Allowlisted monitor error codes. Never copy raw upstream error text. */
export const FAILURE_ERROR_CODES = [
  "rate_limit",
  "quota_exceeded",
  "context_limit",
  "auth_error",
  "server_overloaded",
  "request_error",
  "unknown",
] as const;

export type FailureErrorCode = (typeof FAILURE_ERROR_CODES)[number];

export const MAX_RETRY_AFTER_SEC = 604_800;

const FAILURE_ERROR_CODE_SET = new Set<string>(FAILURE_ERROR_CODES);

const CLAUDE_ERROR_MAP: Readonly<Record<string, FailureErrorCode>> = {
  rate_limit: "rate_limit",
  billing_error: "quota_exceeded",
  account_on_hold: "quota_exceeded",
  max_output_tokens: "context_limit",
  authentication_failed: "auth_error",
  oauth_org_not_allowed: "auth_error",
  cloud_credential_error: "auth_error",
  server_error: "server_overloaded",
  overloaded: "server_overloaded",
  invalid_request: "request_error",
  model_not_found: "request_error",
  unknown: "unknown",
};

const CODEX_ERROR_MAP: Readonly<Record<string, FailureErrorCode>> = {
  rate_limit_exceeded: "rate_limit",
  rate_limit: "rate_limit",
  usage_limit_exceeded: "quota_exceeded",
  usage_limit_reached: "quota_exceeded",
  quota_exceeded: "quota_exceeded",
  context_window_exceeded: "context_limit",
  unauthorized: "auth_error",
  server_overloaded: "server_overloaded",
  bad_request: "request_error",
  invalid_request: "request_error",
};

export function isFailureErrorCode(value: unknown): value is FailureErrorCode {
  return typeof value === "string" && FAILURE_ERROR_CODE_SET.has(value);
}

export function isRetryAfterSec(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_RETRY_AFTER_SEC;
}

/** Map a Claude StopFailure `error` enum. Unrecognized or missing values become unknown. */
export function mapClaudeFailureCode(value: unknown): FailureErrorCode {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) return "unknown";
  return CLAUDE_ERROR_MAP[value] ?? "unknown";
}

/** Map a Codex `codex_error_info` enum. Objects and free text become unknown. */
export function mapCodexFailureCode(value: unknown): FailureErrorCode {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) return "unknown";
  return CODEX_ERROR_MAP[value] ?? "unknown";
}

export function safeRetryAfterSec(value: unknown): number | undefined {
  if (typeof value === "number" && isRetryAfterSec(value)) return value;
  if (typeof value === "string" && /^[0-9]{1,6}$/.test(value)) {
    const parsed = Number(value);
    if (isRetryAfterSec(parsed)) return parsed;
  }
  return undefined;
}
