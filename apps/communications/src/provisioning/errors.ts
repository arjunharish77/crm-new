// SES management error taxonomy for the provisioner (p2-1 §7.2 "Error handling"): every SDK or
// network failure becomes a stable code and one of three handlings. Provider text never leaves this
// function (it may contain account details); only the error NAME is inspected.
//
//   transient  throttling, 5xx, network, concurrent modification -> retried with backoff, then TRANSIENT
//   permanent  access denied, validation, quota, missing credentials -> FAILED with the code
//   known      NotFound / AlreadyExists are handled by the "ensure" steps themselves

export type SesErrorKind = "TRANSIENT" | "PERMANENT" | "NOT_FOUND" | "ALREADY_EXISTS";
export type MappedSesError = Readonly<{ kind: SesErrorKind; code: string }>;

const TRANSIENT_NAMES: Record<string, string> = {
  TooManyRequestsException: "SES_THROTTLED",
  ThrottlingException: "SES_THROTTLED",
  Throttling: "SES_THROTTLED",
  ConcurrentModificationException: "SES_CONCURRENT_MODIFICATION",
  InternalFailure: "SES_UNAVAILABLE",
  ServiceUnavailable: "SES_UNAVAILABLE",
  TimeoutError: "SES_TIMEOUT",
  RequestTimeout: "SES_TIMEOUT",
  AbortError: "SES_TIMEOUT",
};
const PERMANENT_NAMES: Record<string, string> = {
  AccessDeniedException: "SES_ACCESS_DENIED",
  AccessDenied: "SES_ACCESS_DENIED",
  UnrecognizedClientException: "SES_CREDENTIALS_REJECTED",
  InvalidClientTokenId: "SES_CREDENTIALS_REJECTED",
  SignatureDoesNotMatch: "SES_CREDENTIALS_REJECTED",
  BadRequestException: "SES_BAD_REQUEST",
  ValidationException: "SES_BAD_REQUEST",
  LimitExceededException: "SES_QUOTA_EXCEEDED",
  AccountSuspendedException: "SES_ACCOUNT_SUSPENDED",
  SendingPausedException: "SES_ACCOUNT_SUSPENDED",
  CredentialsProviderError: "CREDENTIALS_UNAVAILABLE",
};
const NETWORK_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"]);

export function mapSesError(error: unknown): MappedSesError {
  const value = (error ?? {}) as { name?: string; code?: string; $metadata?: { httpStatusCode?: number }; $fault?: string };
  const name = typeof value.name === "string" ? value.name : "";
  if (name === "NotFoundException") return { kind: "NOT_FOUND", code: "SES_NOT_FOUND" };
  if (name === "AlreadyExistsException") return { kind: "ALREADY_EXISTS", code: "SES_ALREADY_EXISTS" };
  if (PERMANENT_NAMES[name]) return { kind: "PERMANENT", code: PERMANENT_NAMES[name] };
  if (TRANSIENT_NAMES[name]) return { kind: "TRANSIENT", code: TRANSIENT_NAMES[name] };
  if (typeof value.code === "string" && NETWORK_CODES.has(value.code)) return { kind: "TRANSIENT", code: "SES_NETWORK_ERROR" };
  const status = value.$metadata?.httpStatusCode;
  if (typeof status === "number" && status >= 500) return { kind: "TRANSIENT", code: "SES_UNAVAILABLE" };
  if (typeof status === "number" && status === 429) return { kind: "TRANSIENT", code: "SES_THROTTLED" };
  if (typeof status === "number" && status === 403) return { kind: "PERMANENT", code: "SES_ACCESS_DENIED" };
  if (typeof status === "number" && status >= 400) return { kind: "PERMANENT", code: "SES_BAD_REQUEST" };
  // Unknown and not clearly the caller's fault: bounded retries, then TRANSIENT to the CRM.
  return { kind: "TRANSIENT", code: "SES_UNKNOWN_ERROR" };
}

/** A step stopped: TRANSIENT (retry later), FAILED (permanent) or REVIEW_REQUIRED (not ours; nothing changed). */
export class ProvisioningStepError extends Error {
  constructor(readonly code: string, readonly outcome: "TRANSIENT" | "FAILED" | "REVIEW_REQUIRED", readonly retryAfterSeconds?: number) {
    super(code);
    this.name = "ProvisioningStepError";
  }
}

/** Exponential backoff with full jitter for in-cycle retries of a transient call (bounded). */
export function backoffMs(attempt: number, random: () => number = Math.random, baseMs = 500, capMs = 8_000): number {
  const ceiling = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt));
  return Math.round(random() * ceiling);
}
