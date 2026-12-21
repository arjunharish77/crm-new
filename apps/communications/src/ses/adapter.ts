import type { CommAttemptOutcome } from "../../../../packages/communication-contracts/src/index";
import type { Logger } from "../log";
import { classifySesError, CONFIGURATION_RELATCH_WINDOW_MS, configurationRetryWaitMs, SES_CONFIGURATION_HOLD_SECONDS, sesPausedHoldSeconds, sesFailure, type SesAlert, type SesFailure, type SesFailureClass } from "./errors";
import { DEFAULT_ACCOUNT_MAX_AGE_MS, evaluateSendGuard, type GuardRecipientKind, type GuardRefusal, type SesAccountSnapshot } from "./guard";
import { assertSesSettings, normalizeAddress, SES_PRODUCTION_REGION, type SesSettings } from "./settings";

/**
 * Review M-4: guard refusals that mean "this service's send mode is behind the CRM's routing", held
 * (TRANSIENT, the refusal reason as the error code, in the CRM's COMM_HOLD_ERROR_CODES) instead of
 * rejected. SES_RECIPIENT_INVALID (a bad address) and SES_TEST_SET_RECIPIENT_NOT_ALLOWED (the test set
 * for an external recipient, which the CRM never asks for) stay REJECTED.
 */
export const SES_GUARD_HOLD_REASONS: ReadonlySet<GuardRefusal> = new Set<GuardRefusal>(["SES_RECIPIENT_NOT_ALLOWED", "SES_LIVE_NOT_CONFIRMED", "SES_LIVE_BLOCKED"]);
const GUARD_HOLDS = SES_GUARD_HOLD_REASONS;
/** Review M-4: CRM/service settings disagreements, held the same way. */
export const SES_SETTINGS_MISMATCH_HOLD_CODES = ["SES_FROM_NOT_APPROVED", "SES_REPLY_TO_NOT_APPROVED", "SES_CONFIGURATION_SET_MISMATCH"] as const;

// WP-7 SES adapter (p1-3 Task P1-3.1; spec §7 Step 6, §8 "SES send implementation"; D02, D03, T08).
// The only code that talks to SES. It is SDK-free: `api` is the thin binding in sdk-client.ts (the
// real SESv2/STS clients) or a fake in tests.
//
// Every SendEmail request carries TenantName and ConfigurationSetName from configuration, a From
// address that is one of the two configured platform addresses (chosen by category, never by the
// caller), simple UTF-8 content (no raw MIME, no custom headers, no ConfigurationOverrides: the
// platform configuration sets have no open/click tracking and the adapter cannot add any), and
// correlation tags. The send-mode guard runs inside `send` before any network call.

export type SesCategory = "AUTHENTICATION" | "SYSTEM";
/** P1 workloads that send platform mail (E17): AUTHENTICATION → auth, SYSTEM → transactional. */
export type SesWorkload = "auth" | "transactional";

export type SesSendRequest = Readonly<{
  /** Only PLATFORM in P1. TENANT is refused with DOMAIN_UNVERIFIED (D03: never business mail from platform identities). */
  scope: "PLATFORM" | "TENANT";
  category: SesCategory;
  workload: SesWorkload;
  /** Opaque intent reference and attempt id: tag-safe, [A-Za-z0-9_-]{1,128}. */
  intentRef: string;
  attemptId: string;
  /** Exactly one recipient. */
  to: string;
  subject: string;
  text: string;
  html?: string;
  /** Optional cross-checks against what the CRM claimed; a mismatch refuses the send. */
  from?: string;
  replyTo?: string;
  configurationSet?: string;
  /** Use the test configuration set (simulator or staff recipients only). */
  test?: boolean;
}>;

export type SesSendResult =
  | Readonly<{
      outcome: "ACCEPTED";
      failureClass: null;
      providerMessageId: string;
      configurationSet: string;
      tenantName: string;
      recipientKind: GuardRecipientKind;
      networkCallMade: true;
      pauseSending: false;
      alert: null;
    }>
  | Readonly<{
      outcome: Exclude<CommAttemptOutcome, "ACCEPTED">;
      /** GUARD / INVALID_REQUEST / PAUSED: refused before any network call. */
      failureClass: SesFailureClass | "GUARD" | "INVALID_REQUEST" | "PAUSED";
      errorCode: string;
      guardReason?: GuardRefusal;
      retryable: boolean;
      retryAfterSeconds?: number;
      networkCallMade: boolean;
      pauseSending: boolean;
      alert: SesAlert | null;
      providerErrorName: string | null;
      configurationSet: string | null;
    }>;

export type SesAccountStatus = Readonly<{
  productionAccessEnabled: boolean;
  sendingEnabled: boolean;
  enforcementStatus: string | null;
  maxSendRate: number | null;
  max24HourSend: number | null;
  sentLast24Hours: number | null;
  readAt: number;
}>;

/** The subset of SESv2 SendEmailRequest the adapter builds (structurally compatible with the SDK). */
export type SesSendEmailInput = {
  FromEmailAddress: string;
  Destination: { ToAddresses: string[] };
  ReplyToAddresses?: string[];
  Content: {
    Simple: {
      Subject: { Data: string; Charset: "UTF-8" };
      Body: { Text: { Data: string; Charset: "UTF-8" }; Html?: { Data: string; Charset: "UTF-8" } };
      /** P2 WP-J: tenant sends only (the RFC 8058 List-Unsubscribe pair); the platform adapter never sets it. */
      Headers?: Array<{ Name: string; Value: string }>;
    };
  };
  EmailTags: Array<{ Name: string; Value: string }>;
  ConfigurationSetName: string;
  TenantName: string;
};

export type SesGetAccountOutput = {
  ProductionAccessEnabled?: boolean;
  SendingEnabled?: boolean;
  EnforcementStatus?: string;
  SendQuota?: { Max24HourSend?: number; MaxSendRate?: number; SentLast24Hours?: number };
};

/** What the adapter needs from AWS. sdk-client.ts binds it to the real clients. */
export type SesApi = Readonly<{
  region: string;
  sendEmail(input: SesSendEmailInput, options: { abortSignal: AbortSignal }): Promise<{ MessageId?: string }>;
  getAccount(options: { abortSignal: AbortSignal }): Promise<SesGetAccountOutput>;
  /** STS GetCallerIdentity → Account (needs no IAM permission). */
  getCallerAccount(options: { abortSignal: AbortSignal }): Promise<string | undefined>;
}>;

export type SesAdapterOptions = Readonly<{
  settings: SesSettings;
  api: SesApi;
  log: Logger;
  /** Called for every alert intent (configuration failure, account paused). Default: an error log line. */
  onAlert?: (alert: SesAlert) => void;
  now?: () => number;
  /** Overall deadline per AWS call; backstop above the SDK's own connect/request timeouts. */
  callDeadlineMs?: number;
  accountMaxAgeMs?: number;
}>;

export type SesAdapter = Readonly<{
  send(request: SesSendRequest): Promise<SesSendResult>;
  /** GetAccount, returned to the caller (the limiter is WP-6). Also authorises live sends. */
  accountStatus(): Promise<{ ok: true; status: SesAccountStatus } | { ok: false; failure: SesFailure }>;
  /** STS identity check against COMM_SES_EXPECTED_ACCOUNT_ID; sends run it lazily once. */
  verifyIdentity(): Promise<{ ok: true } | { ok: false; failure: SesFailure }>;
  /** Why the adapter latched itself paused, or null. Cleared by resume() (after an account-level pause the sender calls it when GetAccount reports SendingEnabled again, WP-3P F7: ses/pause-watch.ts) or a restart. */
  pausedReason(): string | null;
  resume(): void;
  lastAccountStatus(): SesAccountStatus | null;
}>;

export const SES_TAG_SAFE = /^[A-Za-z0-9_-]{1,128}$/;
/** Default overall deadline: connect 3 s + request 10 s + margin (sdk-client.ts timeouts). */
export const DEFAULT_CALL_DEADLINE_MS = 15_000;
const MAX_SUBJECT = 998;
const MAX_BODY_BYTES = 9 * 1024 * 1024; // SES message limit is 10 MB including headers
const CONTROL = /[\r\n\0]/;

function encodeFrom(displayName: string, address: string): string {
  return `${displayName} <${address}>`;
}

export function createSesAdapter(options: SesAdapterOptions): SesAdapter {
  const { settings, api, log } = options;
  assertSesSettings(settings);
  const now = options.now ?? (() => Date.now());
  const deadlineMs = options.callDeadlineMs ?? DEFAULT_CALL_DEADLINE_MS;
  const accountMaxAgeMs = options.accountMaxAgeMs ?? DEFAULT_ACCOUNT_MAX_AGE_MS;
  const onAlert =
    options.onAlert ??
    ((alert: SesAlert) => log.error("ses_alert", { alert: alert.code, errorCode: alert.errorCode, providerErrorName: alert.providerErrorName }));

  let paused: string | null = null;
  // Review fix (22 Dec 2026, finding 2): a CONFIGURATION pause (e.g. one bad read of the credential file during a
  // key rotation) is retried by itself after a growing wait, so sign-in and reset mail don't stop until a restart.
  let pausedUntil = Number.POSITIVE_INFINITY;
  let strikes = 0;
  let lastRetryAt = Number.NEGATIVE_INFINITY;
  let identityVerified = false;
  let account: SesAccountStatus | null = null;

  const raise = (alert: SesAlert | null) => {
    if (!alert) return;
    try {
      onAlert(alert);
    } catch {
      log.error("ses_alert_hook_failed", { alert: alert.code });
    }
  };

  const latch = (failure: SesFailure) => {
    if (!failure.pauseSending) return;
    if (paused === null) log.error("ses_sender_paused", { errorCode: failure.errorCode });
    paused = failure.errorCode;
    if (failure.failureClass === "CONFIGURATION") {
      strikes = now() - lastRetryAt < CONFIGURATION_RELATCH_WINDOW_MS ? strikes + 1 : 0;
      pausedUntil = now() + configurationRetryWaitMs(strikes);
    } else {
      pausedUntil = Number.POSITIVE_INFINITY; // account pause: the account-pause watch resumes it
    }
  };

  const currentPause = (): string | null => {
    if (paused !== null && now() >= pausedUntil) {
      log.warn("ses_sender_auto_retry", { previous: paused, strikes });
      paused = null;
      pausedUntil = Number.POSITIVE_INFINITY;
      identityVerified = false;
      lastRetryAt = now();
    }
    return paused;
  };

  async function withDeadline<T>(call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), deadlineMs);
    try {
      return await Promise.race([
        call(controller.signal),
        new Promise<never>((_, reject) => {
          controller.signal.addEventListener("abort", () => reject(Object.assign(new Error("deadline exceeded"), { name: "AbortError" })), { once: true });
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  const refusal = (
    failureClass: "GUARD" | "INVALID_REQUEST" | "PAUSED",
    outcome: "REJECTED" | "TRANSIENT",
    errorCode: string,
    extra: { guardReason?: GuardRefusal; retryAfterSeconds?: number; pauseSending?: boolean; configurationSet?: string | null } = {},
  ): SesSendResult =>
    Object.freeze({
      outcome,
      failureClass,
      errorCode,
      ...(extra.guardReason ? { guardReason: extra.guardReason } : {}),
      retryable: outcome === "TRANSIENT",
      ...(extra.retryAfterSeconds !== undefined ? { retryAfterSeconds: extra.retryAfterSeconds } : {}),
      networkCallMade: false,
      pauseSending: extra.pauseSending ?? false,
      alert: null,
      providerErrorName: null,
      configurationSet: extra.configurationSet ?? null,
    });

  const fromFailure = (failure: SesFailure, networkCallMade: boolean, configurationSet: string | null): SesSendResult =>
    Object.freeze({
      outcome: failure.outcome,
      failureClass: failure.failureClass,
      errorCode: failure.errorCode,
      retryable: failure.retryable,
      ...(failure.retryAfterSeconds !== undefined ? { retryAfterSeconds: failure.retryAfterSeconds } : {}),
      networkCallMade,
      pauseSending: failure.pauseSending,
      alert: failure.alert,
      providerErrorName: failure.providerErrorName,
      configurationSet,
    });

  async function verifyIdentity(): Promise<{ ok: true } | { ok: false; failure: SesFailure }> {
    if (identityVerified) return { ok: true };
    if (!settings.expectedAccountId) return { ok: false, failure: sesFailure("CONFIGURATION", "SES_ACCOUNT_NOT_CONFIGURED", { pause: true, alert: "SES_CONFIGURATION" }) };
    let accountId: string | undefined;
    try {
      accountId = await withDeadline(signal => api.getCallerAccount({ abortSignal: signal }));
    } catch (error) {
      const failure = classifySesError(error);
      log.warn("ses_identity_check_failed", { errorCode: failure.errorCode, failureClass: failure.failureClass });
      return { ok: false, failure };
    }
    if (accountId !== settings.expectedAccountId) {
      const failure = sesFailure("CONFIGURATION", "SES_ACCOUNT_MISMATCH", { pause: true, alert: "SES_CONFIGURATION" });
      log.error("ses_identity_mismatch", { errorCode: failure.errorCode });
      return { ok: false, failure };
    }
    identityVerified = true;
    log.info("ses_identity_verified", { region: api.region });
    return { ok: true };
  }

  async function accountStatus(): Promise<{ ok: true; status: SesAccountStatus } | { ok: false; failure: SesFailure }> {
    try {
      const output = await withDeadline(signal => api.getAccount({ abortSignal: signal }));
      const quota = output.SendQuota ?? {};
      const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);
      const status: SesAccountStatus = Object.freeze({
        productionAccessEnabled: output.ProductionAccessEnabled === true,
        sendingEnabled: output.SendingEnabled === true,
        enforcementStatus: typeof output.EnforcementStatus === "string" && /^[A-Z_]{1,32}$/.test(output.EnforcementStatus) ? output.EnforcementStatus : null,
        maxSendRate: num(quota.MaxSendRate),
        max24HourSend: num(quota.Max24HourSend),
        sentLast24Hours: num(quota.SentLast24Hours),
        readAt: now(),
      });
      account = status;
      return { ok: true, status };
    } catch (error) {
      const failure = classifySesError(error);
      raise(failure.alert);
      log.warn("ses_account_status_failed", { errorCode: failure.errorCode, failureClass: failure.failureClass });
      return { ok: false, failure };
    }
  }

  async function send(request: SesSendRequest): Promise<SesSendResult> {
    const senderPause = currentPause();
    if (senderPause !== null) return refusal("PAUSED", "TRANSIENT", "SES_SENDER_PAUSED", { retryAfterSeconds: sesPausedHoldSeconds(senderPause), pauseSending: true });
    if (settings.mode === "off") {
      return refusal("GUARD", "TRANSIENT", "SES_SEND_MODE_OFF", { guardReason: "SES_SEND_MODE_OFF", retryAfterSeconds: 300, pauseSending: true });
    }
    const sets = settings.configurationSets!;
    const from = settings.from!;
    const tenantName = settings.tenantName!;

    // Request validation (before the guard, so a malformed request never reaches the network).
    if (request.scope !== "PLATFORM") return refusal("INVALID_REQUEST", "REJECTED", "DOMAIN_UNVERIFIED");
    const expectedWorkload: Record<SesCategory, SesWorkload> = { AUTHENTICATION: "auth", SYSTEM: "transactional" };
    if (!(request.category in expectedWorkload) || expectedWorkload[request.category] !== request.workload) {
      return refusal("INVALID_REQUEST", "REJECTED", "SES_REQUEST_INVALID");
    }
    if (!SES_TAG_SAFE.test(request.intentRef) || !SES_TAG_SAFE.test(request.attemptId)) return refusal("INVALID_REQUEST", "REJECTED", "SES_TAG_INVALID");
    if (typeof request.subject !== "string" || !request.subject.trim() || request.subject.length > MAX_SUBJECT || CONTROL.test(request.subject)) {
      return refusal("INVALID_REQUEST", "REJECTED", "SES_SUBJECT_INVALID");
    }
    const bodyBytes = Buffer.byteLength(request.text ?? "", "utf8") + Buffer.byteLength(request.html ?? "", "utf8");
    if (typeof request.text !== "string" || !request.text.trim() || (request.html !== undefined && typeof request.html !== "string") || bodyBytes > MAX_BODY_BYTES) {
      return refusal("INVALID_REQUEST", "REJECTED", "SES_BODY_INVALID");
    }
    const fromAddress = request.category === "AUTHENTICATION" ? from.auth : from.system;
    const useTest = request.test === true;
    const configurationSet = useTest ? sets.test : request.category === "AUTHENTICATION" ? sets.auth : sets.system;
    if (request.from !== undefined && CONTROL.test(request.from)) return refusal("INVALID_REQUEST", "REJECTED", "SES_REQUEST_INVALID");
    // Review M-4: the CRM's claim and this service's settings disagree (From, Reply-To, configuration
    // set). That is our misconfiguration, not the message's fault: HELD (TRANSIENT with a hold code
    // the CRM keeps in COMM_HOLD_ERROR_CODES, so no attempt budget is spent) with a configuration
    // alert, until an operator aligns the settings or the intent expires. Nothing is sent. The
    // sender is not latched paused: other messages (e.g. the other category) may be configured right.
    const claimedFrom = request.from === undefined ? null : /<([^<>]+)>\s*$/.exec(request.from)?.[1] ?? request.from;
    const settingsMismatch =
      claimedFrom !== null && normalizeAddress(claimedFrom) !== fromAddress ? "SES_FROM_NOT_APPROVED"
        : request.replyTo !== undefined && (settings.replyTo === null || normalizeAddress(request.replyTo) !== settings.replyTo) ? "SES_REPLY_TO_NOT_APPROVED"
          : request.configurationSet !== undefined && request.configurationSet !== configurationSet ? "SES_CONFIGURATION_SET_MISMATCH"
            : null;
    if (settingsMismatch) {
      const failure = sesFailure("CONFIGURATION", settingsMismatch, { pause: false, alert: "SES_CONFIGURATION" });
      raise(failure.alert);
      log.warn("ses_send_held_settings_mismatch", { errorCode: settingsMismatch, intentRef: request.intentRef, attemptId: request.attemptId, configurationSet });
      return fromFailure(failure, false, configurationSet);
    }

    // Send-mode guard.
    const decision = evaluateSendGuard({
      mode: settings.mode,
      liveConfirmed: settings.liveConfirmed,
      testRecipients: settings.testRecipients,
      recipient: request.to,
      useTestConfigurationSet: useTest,
      account,
      now: now(),
      accountMaxAgeMs,
    });
    if (!decision.allowed) {
      log.warn("ses_send_refused", { reason: decision.reason, intentRef: request.intentRef, attemptId: request.attemptId, mode: settings.mode });
      if (GUARD_HOLDS.has(decision.reason)) {
        // Review M-4: the CRM routed this recipient to SES but this service's send mode does not allow
        // it yet (allowlist/simulator mode, live not confirmed, stale account snapshot). Our setup, not
        // the message: held with an alert, never sent, never FAILED; the intent expires per its own expiry.
        raise(Object.freeze({ code: "SES_CONFIGURATION", errorCode: decision.reason, providerErrorName: null }));
        return refusal("GUARD", "TRANSIENT", decision.reason, { guardReason: decision.reason, retryAfterSeconds: SES_CONFIGURATION_HOLD_SECONDS, configurationSet });
      }
      const errorCode = decision.reason === "SES_RECIPIENT_INVALID" ? "SES_RECIPIENT_INVALID" : "PROVIDER_UNSUPPORTED";
      return refusal("GUARD", "REJECTED", errorCode, { guardReason: decision.reason, configurationSet });
    }

    // Account and region (spec §7 Step 6: verify account/region on every send).
    if ((settings.commEnv === "production" && settings.region !== SES_PRODUCTION_REGION) || api.region !== settings.region) {
      const failure = sesFailure("CONFIGURATION", "SES_REGION_MISMATCH", { pause: true, alert: "SES_CONFIGURATION" });
      latch(failure);
      raise(failure.alert);
      return fromFailure(failure, false, configurationSet);
    }
    const identity = await verifyIdentity();
    if (!identity.ok) {
      // SES was not called, so even an ambiguous STS failure is safe to retry.
      const failure =
        identity.failure.failureClass === "CONFIGURATION" || identity.failure.failureClass === "ACCOUNT_PAUSED" || identity.failure.failureClass === "PERMANENT"
          ? identity.failure
          : sesFailure("RETRYABLE", "SES_IDENTITY_UNVERIFIED", { retryAfterSeconds: 30 });
      latch(failure);
      raise(failure.alert);
      return fromFailure(failure, false, configurationSet);
    }

    const input: SesSendEmailInput = {
      FromEmailAddress: encodeFrom(from.displayName, fromAddress),
      Destination: { ToAddresses: [decision.recipient] },
      ...(settings.replyTo ? { ReplyToAddresses: [settings.replyTo] } : {}),
      Content: {
        Simple: {
          Subject: { Data: request.subject, Charset: "UTF-8" },
          Body: {
            Text: { Data: request.text, Charset: "UTF-8" },
            ...(request.html ? { Html: { Data: request.html, Charset: "UTF-8" } } : {}),
          },
        },
      },
      // SES tag limits: names/values [A-Za-z0-9_-], <= 256 chars. No address, token or tenant id.
      EmailTags: [
        { Name: "crm_scope", Value: "P" },
        { Name: "crm_intent", Value: request.intentRef },
        { Name: "crm_attempt", Value: request.attemptId },
        { Name: "crm_workload", Value: request.workload },
        { Name: "crm_env", Value: settings.commEnv },
      ],
      ConfigurationSetName: configurationSet,
      TenantName: tenantName,
    };

    const started = now();
    let output: { MessageId?: string };
    try {
      output = await withDeadline(signal => api.sendEmail(input, { abortSignal: signal }));
    } catch (error) {
      const failure = classifySesError(error);
      latch(failure);
      raise(failure.alert);
      log.warn("ses_send_failed", {
        intentRef: request.intentRef,
        attemptId: request.attemptId,
        configurationSet,
        failureClass: failure.failureClass,
        errorCode: failure.errorCode,
        providerErrorName: failure.providerErrorName,
        httpStatus: failure.httpStatus,
        ms: now() - started,
      });
      return fromFailure(failure, true, configurationSet);
    }
    const messageId = output?.MessageId;
    if (typeof messageId !== "string" || !messageId || messageId.length > 256) {
      const failure = sesFailure("UNKNOWN_ACCEPTANCE", "SES_ACCEPTED_WITHOUT_MESSAGE_ID");
      log.warn("ses_send_failed", { intentRef: request.intentRef, attemptId: request.attemptId, configurationSet, failureClass: failure.failureClass, errorCode: failure.errorCode });
      return fromFailure(failure, true, configurationSet);
    }
    log.info("ses_send_accepted", { intentRef: request.intentRef, attemptId: request.attemptId, configurationSet, recipientKind: decision.kind, ms: now() - started });
    return Object.freeze({
      outcome: "ACCEPTED",
      failureClass: null,
      providerMessageId: messageId,
      configurationSet,
      tenantName,
      recipientKind: decision.kind,
      networkCallMade: true,
      pauseSending: false,
      alert: null,
    });
  }

  return Object.freeze({
    send,
    accountStatus,
    verifyIdentity,
    pausedReason: () => currentPause(),
    resume: () => {
      if (paused !== null) log.warn("ses_sender_resumed", { previous: paused });
      paused = null;
      pausedUntil = Number.POSITIVE_INFINITY;
      identityVerified = false;
    },
    lastAccountStatus: () => account,
  });
}
