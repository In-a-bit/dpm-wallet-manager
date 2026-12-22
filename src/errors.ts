/**
 * The complete set of error codes a caller can receive, with the HTTP status each maps to.
 *
 * Codes are part of the API contract — the backoffice UI and any trading backend branch on them
 * (`WALLET_NOT_READY` is retried, `EXTERNAL_TRANSFER_FORBIDDEN` never is) — so neither the string
 * nor the status may change without a version bump. The envelope shape matches dpm-wallet's, so a
 * caller sitting in front of both services sees one contract.
 */
export const ERROR_STATUS = {
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  VALIDATION_FAILED: 400,
  INVALID_CURSOR: 400,
  WALLET_NOT_FOUND: 404,
  WALLET_NOT_READY: 409,
  WALLET_DISABLED: 409,
  WALLET_NOT_REGISTERED: 409,
  EXTERNAL_ID_TAKEN: 409,
  MASTER_WALLET_EXISTS: 409,
  OPERATIONS_WALLET_REQUIRED: 409,
  OPERATIONS_WALLET_EXISTS: 409,
  EXTERNAL_TRANSFER_FORBIDDEN: 403,
  MASTER_ALLOWANCE_FORBIDDEN: 403,
  MASTER_WALLET_CANNOT_TRADE: 403,
  TRANSFER_NOT_FOUND: 404,
  TRANSFER_REJECTED: 422,
  API_KEY_NOT_FOUND: 404,
  API_KEY_REVOKED: 409,
  LAST_ADMIN_KEY: 409,
  UI_USER_NOT_FOUND: 404,
  USERNAME_TAKEN: 409,
  LAST_OWNER: 409,
  CSRF_HEADER_REQUIRED: 403,
  RATE_LIMITED: 429,
  IDEMPOTENCY_CONFLICT: 409,
  UPSTREAM_UNAVAILABLE: 502,
  UPSTREAM_REJECTED: 502,
  // Turnkey's rate limit, reported by dpm-wallet as TURNKEY_RATE_LIMITED after its own retries.
  // Distinct from RATE_LIMITED (this service's own limits) and from UPSTREAM_UNAVAILABLE (an
  // outage): the caller should slow down, and may resend after the Retry-After header.
  UPSTREAM_RATE_LIMITED: 429,
  BALANCES_UNAVAILABLE: 503,
  ARCHIVE_IN_PROGRESS: 409,
  ARCHIVE_NOT_READY: 409,
  ARCHIVE_CODE_MISMATCH: 400,
  ARCHIVE_NOT_FOUND: 404,
  ARCHIVE_NOT_CANCELLABLE: 409,
  ARCHIVE_SCOPE_CHANGED: 409,
  INTERNAL_ERROR: 500,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

/**
 * One sentence per code, for the OpenAPI document.
 *
 * Kept beside the status map rather than written into each `@ApiErrors(...)` call so a code has
 * exactly one description wherever it appears, and adding a code to `ERROR_STATUS` without
 * explaining it is a compile error.
 */
export const ERROR_DESCRIPTIONS: Record<ErrorCode, string> = {
  UNAUTHORIZED:
    "No valid credential: the X-API-Key header is missing, malformed, revoked or expired, and " +
    "there is no signed-in admin UI session.",
  FORBIDDEN: "The caller authenticated but its role does not reach this endpoint.",
  VALIDATION_FAILED:
    "The body, query or path failed validation. `details.issues` lists each offending path.",
  INVALID_CURSOR:
    "The `cursor` query parameter is malformed. Pass back a `nextCursor` exactly as received.",
  WALLET_NOT_FOUND: "No wallet with that id or external id.",
  WALLET_NOT_READY:
    "The wallet row exists but dpm-wallet has not confirmed an address for it. Retry after " +
    "POST /v1/wallets/{id}/reconcile.",
  WALLET_DISABLED: "The wallet has been disabled and may not sign.",
  WALLET_NOT_REGISTERED:
    "The wallet's EOA is not registered with the DPM platform, so no relay payload is " +
    "available. Register it first — see POST /v1/wallets/{id}/dpm-attestation.",
  EXTERNAL_ID_TAKEN: "Another wallet already uses that external id, case-insensitively.",
  MASTER_WALLET_EXISTS: "A master wallet already exists; there can only be one.",
  OPERATIONS_WALLET_REQUIRED:
    "This install runs in shared mode, which needs an operations wallet before it can route " +
    "an order. Create one with POST /v1/platform/operations-wallet.",
  OPERATIONS_WALLET_EXISTS: "An operations wallet already exists; there can only be one.",
  EXTERNAL_TRANSFER_FORBIDDEN:
    "Funds may leave the platform only from the master wallet and only with an admin key.",
  MASTER_ALLOWANCE_FORBIDDEN:
    "The master wallet is deliberately left without an allowance, so it cannot be spent by the " +
    "exchange or the proxy.",
  MASTER_WALLET_CANNOT_TRADE:
    "The master wallet holds funds for withdrawal only and does not trade.",
  TRANSFER_NOT_FOUND:
    "No transfer with that relayer transaction id was relayed through this service, or the " +
    "relayer no longer knows it.",
  TRANSFER_REJECTED:
    "The relayer refused the signed transfer (for example a bad nonce, signature or balance). " +
    "This is a refusal, not an outage: retrying the same request unchanged will be refused " +
    "again. `details.upstream` is RELAY_REJECTED and the message carries the relayer's reason.",
  API_KEY_NOT_FOUND: "No API key with that id.",
  API_KEY_REVOKED: "That key has been revoked and cannot be rotated.",
  LAST_ADMIN_KEY:
    "That is the last usable admin key; revoking it would lock this install out of its own " +
    "administration. Create another first.",
  UI_USER_NOT_FOUND: "No admin UI user with that id.",
  USERNAME_TAKEN: "Another admin UI user already has that username, case-insensitively.",
  LAST_OWNER:
    "That is the last active owner; disabling or demoting it would leave nobody able to manage " +
    "this install from the admin UI. Make another user an owner first.",
  CSRF_HEADER_REQUIRED:
    "A request authenticated by the admin UI session cookie must carry " +
    "`X-Requested-With: dpmm-admin` to change anything.",
  RATE_LIMITED: "Too many requests for this resource in the current window.",
  IDEMPOTENCY_CONFLICT:
    "This Idempotency-Key was already used for a different request: another route, another " +
    "wallet, or a different body.",
  UPSTREAM_UNAVAILABLE:
    "dpm-wallet could not be reached, answered with a server error, or is still executing an " +
    "earlier attempt with this key. Safe to retry.",
  UPSTREAM_REJECTED:
    "dpm-wallet refused the request. `details.upstream` carries its own error code.",
  UPSTREAM_RATE_LIMITED:
    "The custody provider (Turnkey) refused for its rate limit, after dpm-wallet's own short " +
    "retries. Nothing was signed or created: send the same request (same Idempotency-Key) again " +
    "after the Retry-After header, in seconds (also in `details.retryAfterSeconds`).",
  BALANCES_UNAVAILABLE:
    "dpm-wallet has no data-api configured, so it cannot report balances. Not retryable until " +
    "the install is given one.",
  ARCHIVE_IN_PROGRESS:
    "Another archive is still pending, downloaded or deleting. Finish it (download, then " +
    "confirm the delete) before creating a new one.",
  ARCHIVE_NOT_READY:
    "The archive is not in a state that allows this: it must be downloaded completely before " +
    "its rows can be deleted, and it cannot be downloaded once its rows are being deleted.",
  ARCHIVE_CODE_MISMATCH:
    "The code does not match the 6-character code in the archive's file name. Nothing was " +
    "deleted.",
  ARCHIVE_NOT_FOUND: "No archive with that id.",
  ARCHIVE_NOT_CANCELLABLE:
    "Only a pending or downloaded archive can be cancelled. One that is deleting has started " +
    "removing rows and must finish; done and cancelled are final.",
  ARCHIVE_SCOPE_CHANGED:
    "The rows in the archive's scope no longer match the count fixed when it was created, so " +
    "the downloaded file is not a record of what a delete would remove. Nothing was deleted; " +
    "cancel this archive and create a new one.",
  INTERNAL_ERROR: "An unexpected failure. The message is withheld.",
};

export type ErrorEnvelope = {
  error: { code: ErrorCode; message: string; details?: Record<string, unknown> };
};

/**
 * An error carrying a code the client is expected to act on. Anything thrown that is not a
 * ManagerError is treated as a bug and reported as INTERNAL_ERROR with its message withheld, so
 * an unexpected failure cannot leak internals through the envelope.
 */
export class ManagerError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details?: Record<string, unknown>;
  /** Sent as the `Retry-After` header (seconds) when set. */
  readonly retryAfterSeconds?: number;

  constructor(
    code: ErrorCode,
    message: string,
    options?: { details?: Record<string, unknown>; cause?: unknown; retryAfterSeconds?: number },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "ManagerError";
    this.code = code;
    this.status = ERROR_STATUS[code];
    if (options?.details) this.details = options.details;
    if (options?.retryAfterSeconds !== undefined)
      this.retryAfterSeconds = options.retryAfterSeconds;
  }

  toEnvelope(): ErrorEnvelope {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details ? { details: this.details } : {}),
      },
    };
  }
}

export function unauthorized(message = "Missing or invalid API key"): ManagerError {
  return new ManagerError("UNAUTHORIZED", message);
}

export function forbidden(message: string, details?: Record<string, unknown>): ManagerError {
  return new ManagerError("FORBIDDEN", message, details ? { details } : undefined);
}

export function validationFailed(message: string, details?: Record<string, unknown>): ManagerError {
  return new ManagerError("VALIDATION_FAILED", message, details ? { details } : undefined);
}

export function walletNotFound(id: string): ManagerError {
  return new ManagerError("WALLET_NOT_FOUND", `No wallet for "${id}"`, { details: { id } });
}

/**
 * A wallet whose row exists but whose upstream address has not been confirmed. Distinct from
 * "not found" because the fix is a retry (`POST /v1/wallets/:id/reconcile`), not a create.
 */
export function walletNotReady(id: string): ManagerError {
  return new ManagerError(
    "WALLET_NOT_READY",
    `Wallet "${id}" is still provisioning; reconcile it before signing`,
    { details: { id } },
  );
}

export function walletDisabled(id: string): ManagerError {
  return new ManagerError("WALLET_DISABLED", `Wallet "${id}" is disabled`, { details: { id } });
}

export function internalError(message = "Internal error", cause?: unknown): ManagerError {
  return new ManagerError("INTERNAL_ERROR", message, cause !== undefined ? { cause } : undefined);
}
