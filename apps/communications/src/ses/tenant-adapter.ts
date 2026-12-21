import type { SESv2ClientConfig } from "@aws-sdk/client-sesv2";
import {
  classifyConfigurationSet,
  tenantConfigurationSetName,
  tenantProfileForWorkload,
} from "../../../../packages/communication-contracts/src/configuration-sets";
import { isPlatformDomain, isPlatformSesName, sesTenantNameFor, SES_TENANT_OPAQUE_ID } from "../../../../packages/communication-contracts/src/provisioning";
import { CommConfigError } from "../errors";
import type { Logger } from "../log";
import type { SecretFs } from "../secrets";
import { DEFAULT_CALL_DEADLINE_MS, SES_TAG_SAFE, type SesApi, type SesSendEmailInput, type SesSendResult } from "./adapter";
import { classifySesError, sesFailure, SES_CONFIGURATION_HOLD_SECONDS, sesPausedHoldSeconds, type SesAlert, type SesFailure, CONFIGURATION_RELATCH_WINDOW_MS, configurationRetryWaitMs } from "./errors";
import { DEFAULT_ACCOUNT_MAX_AGE_MS, evaluateSendGuard, type GuardRefusal, type SesAccountSnapshot } from "./guard";
import { createSesSdkClients } from "./sdk-client";
import { assertSesSettings, normalizeAddress, SES_PRODUCTION_REGION, type SesSettings } from "./settings";
import { checkTenantSenderCredentialsFile, createTenantSenderCredentials, TENANT_SENDER_SECRET } from "./tenant-credentials";
import type { TenantSendSettings } from "./tenant-settings";

// P2 WP-F: the tenant-business SES adapter (E9, approval A3; P2_PLAN §7.6 "the SES adapter gains
// tenant scope"). A separate adapter, so the P1 platform adapter (adapter.ts) and its behaviour stay
// exactly as they are: the platform adapter keeps refusing TENANT scope, and this one refuses
// everything that is not TENANT scope.
//
// Rules, all checked before any network call:
//   1. COMM_TENANT_SEND_ENABLED=false (default)  -> held: TRANSIENT TENANT_SEND_DISABLED
//   2. COMM_SES_SEND_MODE=off                     -> held: TRANSIENT SES_SEND_MODE_OFF
//   3. only scope TENANT                           -> REJECTED TENANT_SCOPE_REQUIRED
//   4. only with the tenant credential: the API must come from createTenantSesApi (the
//      comm_aws_sender_tenant file); any other API (e.g. the platform sender's) is refused when the
//      adapter is built (TENANT_CREDENTIAL_REQUIRED)
//   5. the binding comes from the CRM claim (never from a request body): the SES tenant name must be
//      unnatify-prod-tenant-<opaque> for that opaque id and never a platform name
//   6. only the workspace's OWN configuration set: unnatify-prod-tenant-<same opaque>-tx for
//      interactive/transactional, -mkt for campaign (REJECTED TENANT_CONFIGURATION_SET_NOT_OWN)
//   7. only from one of the workspace's VERIFIED domains (the From domain itself, exactly) and never
//      from unnatify.com or under it (REJECTED DOMAIN_UNVERIFIED / TENANT_FROM_PLATFORM_DOMAIN)
//   8. Reply-To, when given, a single valid address not under unnatify.com
//   9. the P1 send-mode guard (simulator / allowlist / live) exactly as for platform mail
//  10. account and region (STS, on the tenant credential) before the first send
// Every SendEmail carries TenantName = the workspace's SES tenant and ConfigurationSetName = its own
// set. The IAM policy of A3 independently refuses platform identities, platform sets, the platform
// tenant and platform From addresses.

export type TenantSendWorkload = "interactive" | "transactional" | "campaign";

/** What the CRM's tenant claim states about the workspace (WP-J), never the caller. */
export type TenantSendBinding = Readonly<{
  /** The workspace's SES tenant opaque id ("CommunicationSesTenant"."opaqueId"). */
  tenantOpaqueId: string;
  /** unnatify-prod-tenant-<opaque>. */
  sesTenantName: string;
  /** The workspace's domains whose state allows sending (A-labels, lowercase). */
  verifiedDomains: readonly string[];
}>;

export type TenantSesSendRequest = Readonly<{
  scope: "TENANT";
  workload: TenantSendWorkload;
  /** Opaque outbox reference and attempt id: tag-safe, [A-Za-z0-9_-]{1,128}. */
  intentRef: string;
  attemptId: string;
  /** Exactly one recipient. */
  to: string;
  subject: string;
  text: string;
  html?: string;
  /** Bare From address on one of the binding's verified domains. */
  from: string;
  fromName?: string;
  replyTo?: string;
  /** The set the CRM claimed; must be the workspace's own set for the workload. */
  configurationSet: string;
  binding: TenantSendBinding;
  /**
   * P2 WP-J: the RFC 8058 pair from the snapshot (marketing). Sent as message headers exactly as
   * snapshotted: List-Unsubscribe must be one `<https://...>` URI, List-Unsubscribe-Post exactly
   * `List-Unsubscribe=One-Click`, and the Post header only together with the URI.
   */
  listUnsubscribe?: string;
  listUnsubscribePost?: string;
}>;

export type TenantSesAdapter = Readonly<{
  send(request: TenantSesSendRequest): Promise<SesSendResult>;
  verifyIdentity(): Promise<{ ok: true } | { ok: false; failure: SesFailure }>;
  /** The whole tenant sender's pause (credentials, account, region); null when sending. */
  pausedReason(): string | null;
  resume(): void;
  /** Workspaces paused on their own (review fix 22 Dec 2026): how many SES tenants are held right now. */
  tenantPauses(): number;
}>;

// Review fix (22 Dec 2026, finding 2): one workspace's SES configuration problem must not stop every
// workspace. These codes are about ONE workspace's SES resources (its SES tenant, configuration set or
// MAIL FROM domain), so they pause only that SES tenant; its messages are held (SES_TENANT_PAUSED, a CRM
// hold code: no attempt budget spent) and everyone else keeps sending. An account-pause code while the
// account's own GetAccount still says SendingEnabled is treated the same way (one paused SES tenant).
// Every configuration pause, whole-sender or per workspace, is retried by itself after a wait (5 min,
// doubling to 60 min while it keeps failing): one message probes, so a transient credential read during
// key rotation heals without a restart. Account pauses keep the account-pause watch (pause-watch.ts).
export const SES_TENANT_SCOPED_PAUSE_CODES: ReadonlySet<string> = new Set(["SES_RESOURCE_NOT_FOUND", "SES_MAIL_FROM_NOT_VERIFIED", "SES_TENANT_CONFIGURATION"]);
const RELATCH_WINDOW_MS = CONFIGURATION_RELATCH_WINDOW_MS;
const retryWait = configurationRetryWaitMs;

// The credential binding: only APIs built by createTenantSesApi (from the tenant key file) are accepted.
const TENANT_APIS = new WeakSet<object>();

/** The tenant credential's API. Refuses to build when the key file is not usable (codes only). */
export function createTenantSesApi(options: {
  settings: SesSettings;
  secretsDir: string;
  env?: Record<string, string | undefined>;
  fs?: SecretFs;
  /** Tests only: builds the API from the tenant credential provider instead of the real SDK clients. */
  sdk?: (credentials: NonNullable<SESv2ClientConfig["credentials"]>) => SesApi;
}): SesApi {
  const file = checkTenantSenderCredentialsFile({ secretsDir: options.secretsDir, strictPermissions: options.settings.commEnv === "production", fs: options.fs });
  if (!file.ok) throw new CommConfigError(file.code, TENANT_SENDER_SECRET);
  const credentials = createTenantSenderCredentials({ secretsDir: options.secretsDir, env: options.env });
  const api = options.sdk ? options.sdk(credentials) : createSesSdkClients({ settings: options.settings, credentials }).api;
  const bound: SesApi = Object.freeze({ ...api });
  TENANT_APIS.add(bound);
  return bound;
}

/** True only for an API built by createTenantSesApi. */
export function isTenantSesApi(api: unknown): boolean {
  return typeof api === "object" && api !== null && TENANT_APIS.has(api);
}

const MAX_SUBJECT = 998;
const MAX_BODY_BYTES = 9 * 1024 * 1024;
const CONTROL = /[\r\n\0]/;
const PLAIN_DISPLAY_NAME = /^[A-Za-z0-9 _-]{1,100}$/;
// eslint-disable-next-line no-control-regex
const DISPLAY_NAME_FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029<>"\\]/;
const LIST_UNSUBSCRIBE = /^<https:\/\/[^\s<>]{1,1990}>$/;
const ONE_CLICK = "List-Unsubscribe=One-Click";

/**
 * P2 WP-J: the From display name as WP-G allows it (1-100 characters, no control characters, no
 * `< > " \`). Plain letters, digits, spaces, `_` and `-` go as they are; anything else (punctuation,
 * non-ASCII) as one RFC 2047 encoded word, so it can't break the address syntax. Null: refused.
 */
export function encodeTenantDisplayName(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 100 || DISPLAY_NAME_FORBIDDEN.test(trimmed)) return null;
  if (PLAIN_DISPLAY_NAME.test(trimmed)) return trimmed;
  return `=?UTF-8?B?${Buffer.from(trimmed, "utf8").toString("base64")}?=`;
}
const WORKLOADS: ReadonlySet<string> = new Set(["interactive", "transactional", "campaign"]);

function domainOf(address: string): string {
  return address.slice(address.lastIndexOf("@") + 1);
}

export function createTenantSesAdapter(options: {
  ses: SesSettings;
  tenant: TenantSendSettings;
  api: SesApi;
  log: Logger;
  onAlert?: (alert: SesAlert) => void;
  now?: () => number;
  callDeadlineMs?: number;
  accountMaxAgeMs?: number;
  /** The last GetAccount snapshot the platform adapter read (live mode needs a fresh one). */
  account?: () => SesAccountSnapshot | null;
}): TenantSesAdapter {
  const { ses: settings, tenant, api, log } = options;
  assertSesSettings(settings);
  if (!isTenantSesApi(api)) throw new CommConfigError("TENANT_CREDENTIAL_REQUIRED");
  const now = options.now ?? (() => Date.now());
  const deadlineMs = options.callDeadlineMs ?? DEFAULT_CALL_DEADLINE_MS;
  const accountMaxAgeMs = options.accountMaxAgeMs ?? DEFAULT_ACCOUNT_MAX_AGE_MS;
  const onAlert = options.onAlert ?? ((alert: SesAlert) => log.error("ses_alert", { alert: alert.code, errorCode: alert.errorCode, scope: "TENANT" }));
  let paused: string | null = null;
  /** When a configuration pause of the whole sender is retried (Infinity for account pauses: the watch resumes them). */
  let pausedUntil = Number.POSITIVE_INFINITY;
  let senderStrikes = 0;
  let lastSenderRetryAt = Number.NEGATIVE_INFINITY;
  const tenantLatches = new Map<string, { code: string; until: number; strikes: number }>();
  let identityVerified = false;

  const raise = (alert: SesAlert | null) => {
    if (!alert) return;
    try {
      onAlert(alert);
    } catch {
      log.error("ses_alert_hook_failed", { alert: alert.code });
    }
  };
  const latch = (failure: SesFailure, sesTenantName?: string) => {
    if (!failure.pauseSending) return;
    const accountSendingEnabled = options.account?.()?.sendingEnabled === true;
    const workspaceOnly = !!sesTenantName
      && (SES_TENANT_SCOPED_PAUSE_CODES.has(failure.errorCode) || (failure.failureClass === "ACCOUNT_PAUSED" && accountSendingEnabled));
    if (workspaceOnly) {
      const previous = tenantLatches.get(sesTenantName!);
      const strikes = previous && now() - previous.until < RELATCH_WINDOW_MS ? previous.strikes + 1 : 0;
      const until = now() + retryWait(strikes);
      tenantLatches.set(sesTenantName!, { code: failure.errorCode, until, strikes });
      log.error("ses_tenant_workspace_paused", { errorCode: failure.errorCode, sesTenant: sesTenantName, retryInMs: until - now(), strikes });
      return;
    }
    if (paused === null) log.error("ses_tenant_sender_paused", { errorCode: failure.errorCode });
    paused = failure.errorCode;
    if (failure.failureClass === "CONFIGURATION") {
      senderStrikes = now() - lastSenderRetryAt < RELATCH_WINDOW_MS ? senderStrikes + 1 : 0;
      pausedUntil = now() + retryWait(senderStrikes);
    } else {
      pausedUntil = Number.POSITIVE_INFINITY;
    }
  };

  /** The whole sender's pause, after retrying a configuration pause whose wait has passed. */
  const currentPause = (): string | null => {
    if (paused !== null && now() >= pausedUntil) {
      log.warn("ses_tenant_sender_auto_retry", { previous: paused, strikes: senderStrikes });
      paused = null;
      pausedUntil = Number.POSITIVE_INFINITY;
      identityVerified = false;
      lastSenderRetryAt = now();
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
      return { ok: false, failure: classifySesError(error) };
    }
    if (accountId !== settings.expectedAccountId) {
      log.error("ses_identity_mismatch", { scope: "TENANT" });
      return { ok: false, failure: sesFailure("CONFIGURATION", "SES_ACCOUNT_MISMATCH", { pause: true, alert: "SES_CONFIGURATION" }) };
    }
    identityVerified = true;
    return { ok: true };
  }

  async function send(request: TenantSesSendRequest): Promise<SesSendResult> {
    // 1-2. Dark switches first: nothing about the request matters while tenant sending is off.
    if (!tenant.enabled) return refusal("GUARD", "TRANSIENT", "TENANT_SEND_DISABLED", { retryAfterSeconds: SES_CONFIGURATION_HOLD_SECONDS, pauseSending: true });
    const senderPause = currentPause();
    if (senderPause !== null) return refusal("PAUSED", "TRANSIENT", "SES_SENDER_PAUSED", { retryAfterSeconds: sesPausedHoldSeconds(senderPause), pauseSending: true });
    if (settings.mode === "off") return refusal("GUARD", "TRANSIENT", "SES_SEND_MODE_OFF", { guardReason: "SES_SEND_MODE_OFF", retryAfterSeconds: 300, pauseSending: true });

    // 3. Scope.
    if (!request || request.scope !== "TENANT") return refusal("INVALID_REQUEST", "REJECTED", "TENANT_SCOPE_REQUIRED");
    if (!WORKLOADS.has(request.workload)) return refusal("INVALID_REQUEST", "REJECTED", "SES_REQUEST_INVALID");

    // 5. Binding (from the CRM claim).
    const binding = request.binding;
    if (!binding || typeof binding.tenantOpaqueId !== "string" || !SES_TENANT_OPAQUE_ID.test(binding.tenantOpaqueId)) {
      return refusal("INVALID_REQUEST", "REJECTED", "TENANT_BINDING_INVALID");
    }
    if (binding.sesTenantName !== sesTenantNameFor(binding.tenantOpaqueId) || isPlatformSesName(binding.sesTenantName)) {
      return refusal("INVALID_REQUEST", "REJECTED", "TENANT_BINDING_INVALID");
    }
    // Review fix (finding 2): this workspace alone is paused; hold its message until the retry time.
    const workspacePause = tenantLatches.get(binding.sesTenantName);
    if (workspacePause && now() < workspacePause.until) {
      return refusal("PAUSED", "TRANSIENT", "SES_TENANT_PAUSED", { retryAfterSeconds: Math.max(30, Math.ceil((workspacePause.until - now()) / 1000)) });
    }

    // 6. The workspace's own configuration set for this workload.
    const profile = tenantProfileForWorkload(request.workload);
    if (!profile) return refusal("INVALID_REQUEST", "REJECTED", "SES_REQUEST_INVALID");
    const configurationSet = tenantConfigurationSetName(binding.tenantOpaqueId, profile);
    const claimedSet = classifyConfigurationSet(request.configurationSet);
    if (!claimedSet || claimedSet.scope !== "TENANT" || claimedSet.tenantOpaqueId !== binding.tenantOpaqueId || request.configurationSet !== configurationSet) {
      log.warn("ses_tenant_send_refused", { reason: "TENANT_CONFIGURATION_SET_NOT_OWN", intentRef: request.intentRef, attemptId: request.attemptId });
      return refusal("INVALID_REQUEST", "REJECTED", "TENANT_CONFIGURATION_SET_NOT_OWN", { configurationSet });
    }

    // 7. From: one of the workspace's verified domains, exactly; never a platform domain.
    if (typeof request.from !== "string" || CONTROL.test(request.from)) return refusal("INVALID_REQUEST", "REJECTED", "SES_FROM_INVALID", { configurationSet });
    const fromAddress = normalizeAddress(request.from);
    if (!fromAddress) return refusal("INVALID_REQUEST", "REJECTED", "SES_FROM_INVALID", { configurationSet });
    const fromDomain = domainOf(fromAddress);
    if (isPlatformDomain(fromDomain)) return refusal("INVALID_REQUEST", "REJECTED", "TENANT_FROM_PLATFORM_DOMAIN", { configurationSet });
    const verified = new Set(
      (Array.isArray(binding.verifiedDomains) ? binding.verifiedDomains : [])
        .filter((domain): domain is string => typeof domain === "string")
        .map(domain => domain.trim().toLowerCase())
        .filter(domain => domain && !isPlatformDomain(domain)),
    );
    if (!verified.has(fromDomain)) return refusal("INVALID_REQUEST", "REJECTED", "DOMAIN_UNVERIFIED", { configurationSet });
    const displayName = request.fromName === undefined ? null : typeof request.fromName === "string" ? encodeTenantDisplayName(request.fromName) : null;
    if (request.fromName !== undefined && !displayName) return refusal("INVALID_REQUEST", "REJECTED", "SES_FROM_NAME_INVALID", { configurationSet });
    // P2 WP-J: List-Unsubscribe headers (RFC 8058), exactly as snapshotted.
    const headers: Array<{ Name: string; Value: string }> = [];
    if (request.listUnsubscribe !== undefined || request.listUnsubscribePost !== undefined) {
      if (typeof request.listUnsubscribe !== "string" || !LIST_UNSUBSCRIBE.test(request.listUnsubscribe)) return refusal("INVALID_REQUEST", "REJECTED", "SES_HEADER_INVALID", { configurationSet });
      if (request.listUnsubscribePost !== undefined && request.listUnsubscribePost !== ONE_CLICK) return refusal("INVALID_REQUEST", "REJECTED", "SES_HEADER_INVALID", { configurationSet });
      headers.push({ Name: "List-Unsubscribe", Value: request.listUnsubscribe });
      if (request.listUnsubscribePost) headers.push({ Name: "List-Unsubscribe-Post", Value: ONE_CLICK });
    }

    // 8. Reply-To.
    let replyTo: string | null = null;
    if (request.replyTo !== undefined) {
      replyTo = typeof request.replyTo === "string" && !CONTROL.test(request.replyTo) ? normalizeAddress(request.replyTo) : null;
      if (!replyTo) return refusal("INVALID_REQUEST", "REJECTED", "SES_REPLY_TO_INVALID", { configurationSet });
      if (isPlatformDomain(domainOf(replyTo))) return refusal("INVALID_REQUEST", "REJECTED", "TENANT_REPLY_TO_NOT_ALLOWED", { configurationSet });
    }

    // Content.
    if (!SES_TAG_SAFE.test(request.intentRef) || !SES_TAG_SAFE.test(request.attemptId)) return refusal("INVALID_REQUEST", "REJECTED", "SES_TAG_INVALID", { configurationSet });
    if (typeof request.subject !== "string" || !request.subject.trim() || request.subject.length > MAX_SUBJECT || CONTROL.test(request.subject)) {
      return refusal("INVALID_REQUEST", "REJECTED", "SES_SUBJECT_INVALID", { configurationSet });
    }
    const bodyBytes = Buffer.byteLength(request.text ?? "", "utf8") + Buffer.byteLength(request.html ?? "", "utf8");
    if (typeof request.text !== "string" || !request.text.trim() || (request.html !== undefined && typeof request.html !== "string") || bodyBytes > MAX_BODY_BYTES) {
      return refusal("INVALID_REQUEST", "REJECTED", "SES_BODY_INVALID", { configurationSet });
    }

    // 9. The P1 send-mode guard (tenant sends never use the platform test set).
    const decision = evaluateSendGuard({
      mode: settings.mode,
      liveConfirmed: settings.liveConfirmed,
      testRecipients: settings.testRecipients,
      recipient: request.to,
      useTestConfigurationSet: false,
      account: options.account?.() ?? null,
      now: now(),
      accountMaxAgeMs,
    });
    if (!decision.allowed) {
      log.warn("ses_send_refused", { reason: decision.reason, intentRef: request.intentRef, attemptId: request.attemptId, mode: settings.mode, scope: "TENANT" });
      if (decision.reason === "SES_RECIPIENT_NOT_ALLOWED" || decision.reason === "SES_LIVE_NOT_CONFIRMED" || decision.reason === "SES_LIVE_BLOCKED") {
        return refusal("GUARD", "TRANSIENT", decision.reason, { guardReason: decision.reason, retryAfterSeconds: SES_CONFIGURATION_HOLD_SECONDS, configurationSet });
      }
      return refusal("GUARD", "REJECTED", decision.reason === "SES_RECIPIENT_INVALID" ? "SES_RECIPIENT_INVALID" : "PROVIDER_UNSUPPORTED", { guardReason: decision.reason, configurationSet });
    }

    // 10. Account and region.
    if ((settings.commEnv === "production" && settings.region !== SES_PRODUCTION_REGION) || api.region !== settings.region) {
      const failure = sesFailure("CONFIGURATION", "SES_REGION_MISMATCH", { pause: true, alert: "SES_CONFIGURATION" });
      latch(failure);
      raise(failure.alert);
      return fromFailure(failure, false, configurationSet);
    }
    const identity = await verifyIdentity();
    if (!identity.ok) {
      const failure =
        identity.failure.failureClass === "CONFIGURATION" || identity.failure.failureClass === "ACCOUNT_PAUSED" || identity.failure.failureClass === "PERMANENT"
          ? identity.failure
          : sesFailure("RETRYABLE", "SES_IDENTITY_UNVERIFIED", { retryAfterSeconds: 30 });
      latch(failure);
      raise(failure.alert);
      return fromFailure(failure, false, configurationSet);
    }

    const input: SesSendEmailInput = {
      FromEmailAddress: displayName ? `${displayName} <${fromAddress}>` : fromAddress,
      Destination: { ToAddresses: [decision.recipient] },
      ...(replyTo ? { ReplyToAddresses: [replyTo] } : {}),
      Content: {
        Simple: {
          Subject: { Data: request.subject, Charset: "UTF-8" },
          Body: {
            Text: { Data: request.text, Charset: "UTF-8" },
            ...(request.html ? { Html: { Data: request.html, Charset: "UTF-8" } } : {}),
          },
          ...(headers.length ? { Headers: headers } : {}),
        },
      },
      // No address, token or CRM tenant id in tags; the set name already carries the opaque id.
      EmailTags: [
        { Name: "crm_scope", Value: "T" },
        { Name: "crm_intent", Value: request.intentRef },
        { Name: "crm_attempt", Value: request.attemptId },
        { Name: "crm_workload", Value: request.workload },
        { Name: "crm_env", Value: settings.commEnv },
      ],
      ConfigurationSetName: configurationSet,
      TenantName: binding.sesTenantName,
    };

    let output: { MessageId?: string };
    try {
      output = await withDeadline(signal => api.sendEmail(input, { abortSignal: signal }));
    } catch (error) {
      const failure = classifySesError(error);
      latch(failure, binding.sesTenantName);
      raise(failure.alert);
      log.warn("ses_send_failed", { intentRef: request.intentRef, attemptId: request.attemptId, configurationSet, failureClass: failure.failureClass, errorCode: failure.errorCode, scope: "TENANT" });
      return fromFailure(failure, true, configurationSet);
    }
    const messageId = output?.MessageId;
    // SES took the request: this workspace's own pause (if it had one) is over.
    tenantLatches.delete(binding.sesTenantName);
    if (typeof messageId !== "string" || !messageId || messageId.length > 256) {
      return fromFailure(sesFailure("UNKNOWN_ACCEPTANCE", "SES_ACCEPTED_WITHOUT_MESSAGE_ID"), true, configurationSet);
    }
    log.info("ses_send_accepted", { intentRef: request.intentRef, attemptId: request.attemptId, configurationSet, recipientKind: decision.kind, scope: "TENANT" });
    return Object.freeze({
      outcome: "ACCEPTED",
      failureClass: null,
      providerMessageId: messageId,
      configurationSet,
      tenantName: binding.sesTenantName,
      recipientKind: decision.kind,
      networkCallMade: true,
      pauseSending: false,
      alert: null,
    });
  }

  return Object.freeze({
    send,
    verifyIdentity,
    pausedReason: () => currentPause(),
    resume: () => {
      if (paused !== null) log.warn("ses_tenant_sender_resumed", { previous: paused });
      paused = null;
      pausedUntil = Number.POSITIVE_INFINITY;
      identityVerified = false;
    },
    tenantPauses: () => {
      for (const [name, latchState] of tenantLatches) if (now() >= latchState.until + RELATCH_WINDOW_MS) tenantLatches.delete(name);
      return [...tenantLatches.values()].filter(latchState => now() < latchState.until).length;
    },
  });
}
