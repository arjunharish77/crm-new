import type { CommAttemptOutcome } from "../../../../packages/communication-contracts/src/index";

// WP-7 failure taxonomy (p1-3 Task P1-3.1; spec §3 "SES has no general idempotency token").
// Five classes, mapped from SDK error names/codes explicitly:
//   RETRYABLE           nothing was accepted; safe to retry with backoff (throttling, network
//                       failures before a connection existed, TLS handshake failures)
//   PERMANENT           SES refused this message; do not retry (rejected content, invalid request)
//   ACCOUNT_PAUSED      SES refuses sending for the whole account (AccountSuspended, SendingPaused).
//                       Not this message's fault, so it is HELD like CONFIGURATION: outcome TRANSIENT
//                       with its own code (SES_ACCOUNT_SUSPENDED / SES_SENDING_PAUSED, both in the
//                       CRM's COMM_HOLD_ERROR_CODES), pauseSending + the SES_ACCOUNT_PAUSED alert
//                       (coordinator note 2026-12-13: auth emails must not be lost during a pause)
//   CONFIGURATION       our setup is wrong (IAM AccessDenied, credentials, tenant / identity /
//                       configuration-set association). SES definitively did not accept the message,
//                       so the message is HELD: outcome TRANSIENT (coordinator decision 2026-12-13,
//                       LEDGER WP-7 Q1), with pauseSending + an alert. The adapter latches itself
//                       paused, so no retry reaches the network until an operator fixes the setup and
//                       resumes (or restarts) the sender; the held intent expires per its own expiry.
//   UNKNOWN_ACCEPTANCE  the request may have reached SES (timeout or reset after connecting, ANY 5xx
//                       — modelled InternalServiceError/ServiceUnavailable included, coordinator
//                       decision 2026-12-13, LEDGER WP-7 Q2 — an unparseable or incomplete 2xx,
//                       anything unclassified); never retried automatically and never sent through
//                       SMTP instead: a lost auth email can be re-requested, a duplicate can't be undone
// Results carry stable codes and the provider error NAME only, never the provider's message text
// (it can echo addresses).

export type SesFailureClass = "RETRYABLE" | "PERMANENT" | "ACCOUNT_PAUSED" | "CONFIGURATION" | "UNKNOWN_ACCEPTANCE";

export type SesAlertCode = "SES_CONFIGURATION" | "SES_ACCOUNT_PAUSED";

export type SesAlert = Readonly<{ code: SesAlertCode; errorCode: string; providerErrorName: string | null }>;

export type SesFailure = Readonly<{
  failureClass: SesFailureClass;
  /**
   * Outcome in the contract vocabulary (OutcomeReport). CONFIGURATION and ACCOUNT_PAUSED report
   * TRANSIENT (the message is held while the adapter is paused), UNKNOWN_ACCEPTANCE reports
   * UNKNOWN_ACCEPTANCE.
   */
  outcome: Exclude<CommAttemptOutcome, "ACCEPTED">;
  errorCode: string;
  /**
   * true for RETRYABLE (retry with backoff) and for CONFIGURATION / ACCOUNT_PAUSED (held: the adapter's pause latch
   * refuses every later send locally until resume(), so a retry never reaches SES blindly; an account pause is
   * resumed automatically when GetAccount reports SendingEnabled again, WP-3P F7). Never
   * true for PERMANENT or UNKNOWN_ACCEPTANCE.
   */
  retryable: boolean;
  retryAfterSeconds?: number;
  /** The dispatcher must stop sending (account- or configuration-level failure). */
  pauseSending: boolean;
  alert: SesAlert | null;
  providerErrorName: string | null;
  httpStatus: number | null;
}>;

type Rule = Readonly<{ failureClass: SesFailureClass; errorCode: string; retryAfterSeconds?: number; pause?: boolean; alert?: SesAlertCode }>;

const retry = (errorCode: string, retryAfterSeconds: number): Rule => ({ failureClass: "RETRYABLE", errorCode, retryAfterSeconds });
const permanent = (errorCode: string): Rule => ({ failureClass: "PERMANENT", errorCode });
/** Held messages are offered again after this long; the pause latch refuses them locally until resume(). */
export const SES_CONFIGURATION_HOLD_SECONDS = 300;
/**
 * WP-3P F7: an ACCOUNT-level pause (SendingPausedException / AccountSuspendedException) holds a message for
 * only this long. The sender resumes by itself once GetAccount reports SendingEnabled again (sender-dispatch.ts
 * account-pause watch), so held messages are offered again within seconds of the recovery instead of 5 min.
 * While the account stays paused nothing is claimed (the limiter has no safe capacity: SENDING_DISABLED), so a
 * short hold does not churn. CONFIGURATION failures keep the 300 s hold (an operator fixes and restarts).
 */
export const SES_ACCOUNT_PAUSE_HOLD_SECONDS = 20;
/** The account-level pause codes (latch reasons the sender may clear itself on SendingEnabled = true). */
export const SES_ACCOUNT_PAUSE_CODES: ReadonlySet<string> = new Set(["SES_SENDING_PAUSED", "SES_ACCOUNT_SUSPENDED"]);
/**
 * Review fix (22 Dec 2026, finding 2): a CONFIGURATION pause is retried by itself after this wait (5 min,
 * doubling while it keeps failing, at most 60 min); one message probes. Used by both SES adapters.
 */
export const CONFIGURATION_RETRY_MIN_MS = 5 * 60_000;
export const CONFIGURATION_RETRY_MAX_MS = 60 * 60_000;
/** A pause set again within this long after its retry counts as "still failing" (the wait doubles). */
export const CONFIGURATION_RELATCH_WINDOW_MS = 60 * 60_000;
export function configurationRetryWaitMs(strikes: number): number {
  return Math.min(CONFIGURATION_RETRY_MAX_MS, CONFIGURATION_RETRY_MIN_MS * 2 ** Math.min(Math.max(strikes, 0), 10));
}
export function isSesAccountPauseCode(code: string | null | undefined): boolean {
  return typeof code === "string" && SES_ACCOUNT_PAUSE_CODES.has(code);
}
/** How long a message refused by a latched (paused) adapter is held: short for an account pause (WP-3P F7). */
export function sesPausedHoldSeconds(pausedReason: string | null): number {
  return isSesAccountPauseCode(pausedReason) ? SES_ACCOUNT_PAUSE_HOLD_SECONDS : SES_CONFIGURATION_HOLD_SECONDS;
}
const configuration = (errorCode: string): Rule => ({
  failureClass: "CONFIGURATION",
  errorCode,
  retryAfterSeconds: SES_CONFIGURATION_HOLD_SECONDS,
  pause: true,
  alert: "SES_CONFIGURATION",
});
const unknown = (errorCode: string): Rule => ({ failureClass: "UNKNOWN_ACCEPTANCE", errorCode });
const accountPaused = (errorCode: string): Rule => ({
  failureClass: "ACCOUNT_PAUSED",
  errorCode,
  retryAfterSeconds: SES_ACCOUNT_PAUSE_HOLD_SECONDS,
  pause: true,
  alert: "SES_ACCOUNT_PAUSED",
});

/** SDK / AWS error names (exception `name`, or the parsed `Code`) → rule. */
export const SES_ERROR_NAME_RULES: Readonly<Record<string, Rule>> = Object.freeze({
  // Retryable: SES says it did not process the request (throttling only).
  TooManyRequestsException: retry("SES_THROTTLED", 1),
  ThrottlingException: retry("SES_THROTTLED", 1),
  Throttling: retry("SES_THROTTLED", 1),
  LimitExceededException: retry("SES_THROTTLED", 1),
  // Modelled 5xx: a server-side failure does not prove the message was not accepted, so it is
  // ambiguous (coordinator decision 2026-12-13: no retry, no SMTP fallback).
  InternalServiceErrorException: unknown("SES_SERVICE_ERROR"),
  InternalFailure: unknown("SES_SERVICE_ERROR"),
  ServiceUnavailable: unknown("SES_SERVICE_ERROR"),
  ServiceUnavailableException: unknown("SES_SERVICE_ERROR"),
  // Permanent: SES refused this message.
  MessageRejected: permanent("SES_MESSAGE_REJECTED"),
  BadRequestException: permanent("SES_INVALID_REQUEST"),
  ValidationException: permanent("SES_INVALID_REQUEST"),
  InvalidParameterValue: permanent("SES_INVALID_REQUEST"),
  SerializationException: permanent("SES_INVALID_REQUEST"),
  // Account-level pause: held, not rejected (the message itself is fine).
  AccountSuspendedException: accountPaused("SES_ACCOUNT_SUSPENDED"),
  SendingPausedException: accountPaused("SES_SENDING_PAUSED"),
  // Configuration: never retried blindly.
  AccessDeniedException: configuration("SES_ACCESS_DENIED"),
  AccessDenied: configuration("SES_ACCESS_DENIED"),
  UnrecognizedClientException: configuration("SES_AUTH_FAILED"),
  InvalidClientTokenId: configuration("SES_AUTH_FAILED"),
  InvalidSignatureException: configuration("SES_AUTH_FAILED"),
  SignatureDoesNotMatch: configuration("SES_AUTH_FAILED"),
  IncompleteSignature: configuration("SES_AUTH_FAILED"),
  MissingAuthenticationToken: configuration("SES_AUTH_FAILED"),
  ExpiredTokenException: configuration("SES_AUTH_FAILED"),
  CredentialsProviderError: configuration("SES_CREDENTIALS_UNAVAILABLE"),
  NotFoundException: configuration("SES_RESOURCE_NOT_FOUND"),
  MailFromDomainNotVerifiedException: configuration("SES_MAIL_FROM_NOT_VERIFIED"),
  // Explicitly ambiguous.
  AbortError: unknown("SES_ABORTED"),
});

/** Node network codes raised before a TCP connection existed: nothing can have reached SES. */
const PRE_CONNECTION_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "EADDRNOTAVAIL"]);
/** TLS handshake failures: the HTTP request is written only after the handshake. */
const TLS_CODES = new Set([
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "ERR_TLS_HANDSHAKE_TIMEOUT",
]);
/** Raised after a connection existed: the request may have been written. */
const POST_CONNECTION_CODES: Readonly<Record<string, string>> = Object.freeze({
  ECONNRESET: "SES_CONNECTION_RESET",
  EPIPE: "SES_CONNECTION_RESET",
  ECONNABORTED: "SES_CONNECTION_RESET",
  ETIMEDOUT: "SES_REQUEST_TIMEOUT",
  ESOCKETTIMEDOUT: "SES_REQUEST_TIMEOUT",
  ERR_STREAM_PREMATURE_CLOSE: "SES_CONNECTION_RESET",
});
/** Message of @smithy/node-http-handler's connection timeout (socket never connected). */
const CONNECT_TIMEOUT_MESSAGE = /did not establish a connection/i;
const SAFE_NAME = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
/** BadRequest messages that point at our setup rather than the message (tenant / config set). */
const CONFIGURATION_HINT = /\btenant\b|configuration set|configurationset/i;

type ErrorLike = {
  name?: unknown;
  code?: unknown;
  Code?: unknown;
  syscall?: unknown;
  message?: unknown;
  $fault?: unknown;
  $metadata?: { httpStatusCode?: unknown } | undefined;
  $response?: { statusCode?: unknown } | undefined;
  $retryable?: unknown;
  cause?: unknown;
};

function safeName(value: unknown): string | null {
  return typeof value === "string" && SAFE_NAME.test(value) ? value : null;
}

function statusOf(error: ErrorLike): number | null {
  const candidates = [error.$metadata?.httpStatusCode, error.$response?.statusCode];
  for (const value of candidates) if (typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599) return value;
  return null;
}

const OUTCOME_BY_CLASS: Readonly<Record<SesFailureClass, SesFailure["outcome"]>> = Object.freeze({
  RETRYABLE: "TRANSIENT",
  // Held, not rejected: SES did not accept it and the adapter is paused (see the header).
  CONFIGURATION: "TRANSIENT",
  ACCOUNT_PAUSED: "TRANSIENT",
  PERMANENT: "REJECTED",
  UNKNOWN_ACCEPTANCE: "UNKNOWN_ACCEPTANCE",
});

function build(rule: Rule, providerErrorName: string | null, httpStatus: number | null): SesFailure {
  const outcome = OUTCOME_BY_CLASS[rule.failureClass];
  return Object.freeze({
    failureClass: rule.failureClass,
    outcome,
    errorCode: rule.errorCode,
    retryable: outcome === "TRANSIENT",
    ...(rule.retryAfterSeconds !== undefined ? { retryAfterSeconds: rule.retryAfterSeconds } : {}),
    pauseSending: rule.pause === true,
    alert: rule.alert ? Object.freeze({ code: rule.alert, errorCode: rule.errorCode, providerErrorName }) : null,
    providerErrorName,
    httpStatus,
  });
}

/** A failure the adapter itself decides (no SDK error object). */
export function sesFailure(failureClass: SesFailureClass, errorCode: string, extra: { pause?: boolean; alert?: SesAlertCode; retryAfterSeconds?: number } = {}): SesFailure {
  const hold = (failureClass === "CONFIGURATION" || failureClass === "ACCOUNT_PAUSED") && extra.retryAfterSeconds === undefined
    ? { retryAfterSeconds: failureClass === "ACCOUNT_PAUSED" ? SES_ACCOUNT_PAUSE_HOLD_SECONDS : SES_CONFIGURATION_HOLD_SECONDS } : {};
  return build({ failureClass, errorCode, ...hold, ...extra }, null, null);
}

/**
 * Classifies anything thrown by `SESv2Client.send` (or the STS identity read). Order: network
 * codes (they decide whether a request can have been written), then the SDK error name, then the
 * HTTP status of a parsed response. Anything else is UNKNOWN_ACCEPTANCE, never retryable.
 */
export function classifySesError(thrown: unknown): SesFailure {
  const error: ErrorLike = typeof thrown === "object" && thrown !== null ? (thrown as ErrorLike) : {};
  const name = safeName(error.name);
  const code = typeof error.code === "string" ? error.code : null;
  const status = statusOf(error);
  const message = typeof error.message === "string" ? error.message : "";

  // 1. Network level (no HTTP response was parsed).
  if (status === null) {
    if (name === "TimeoutError" && CONNECT_TIMEOUT_MESSAGE.test(message)) return build(retry("SES_CONNECT_TIMEOUT", 5), name, null);
    if (code === "ETIMEDOUT" && error.syscall === "connect") return build(retry("SES_CONNECT_TIMEOUT", 5), name, null);
    if (code && PRE_CONNECTION_CODES.has(code)) return build(retry("SES_NETWORK_UNREACHABLE", 5), code, null);
    if (code && (TLS_CODES.has(code) || code.startsWith("ERR_SSL_"))) return build(retry("SES_TLS_FAILURE", 30), code, null);
    if (code && POST_CONNECTION_CODES[code]) return build(unknown(POST_CONNECTION_CODES[code]), code, null);
    if (name === "TimeoutError") return build(unknown("SES_REQUEST_TIMEOUT"), name, null);
    if (name === "CredentialsProviderError") return build(SES_ERROR_NAME_RULES.CredentialsProviderError, name, null);
    if (name === "AbortError") return build(SES_ERROR_NAME_RULES.AbortError, name, null);
    if (/socket hang up/i.test(message)) return build(unknown("SES_CONNECTION_RESET"), name, null);
    return build(unknown("SES_UNCLASSIFIED"), name, null);
  }

  // 2. A parsed HTTP response.
  const awsName = name && SES_ERROR_NAME_RULES[name] ? name : safeName(error.Code);
  const rule = awsName ? SES_ERROR_NAME_RULES[awsName] : undefined;
  if (rule) {
    if (awsName === "BadRequestException" && CONFIGURATION_HINT.test(message)) return build(configuration("SES_TENANT_CONFIGURATION"), awsName, status);
    return build(rule, awsName, status);
  }
  if (status >= 200 && status < 300) return build(unknown("SES_UNPARSEABLE_RESPONSE"), name, status);
  if (status === 403) return build(configuration("SES_ACCESS_DENIED"), name, status);
  if (status === 429) return build(retry("SES_THROTTLED", 1), name, status);
  // Unmodelled 5xx (a gateway page, an error without a definitive SES code) and every other
  // unrecognised response: ambiguous.
  return build(unknown(status >= 500 ? "SES_UNEXPECTED_STATUS" : "SES_UNCLASSIFIED"), name, status);
}
