// Communications P1 simulator acceptance (p1-3 Task P1-3.6; release runbook Phase H, gap G-1).
// The logic behind scripts/comm-simulator-acceptance.ts, kept here so it can be unit tested and
// driven by the native check without loading any env file.
//
// What a run does (operator, on the VPS, in a one-off CRM `worker` container):
//   1. Refuses unless: `--confirm simulator-only`; `--subject-user-id` names an existing user who is an
//      active platform admin or on the canary list; the platform route setting sends THAT subject's
//      platform mail through SES (read with choosePlatformRoute, never changed: the P1-4.7 console
//      changes it, audited); no simulator address has an active platform suppression.
//   2. Creates one platform intent per scenario (purpose SYSTEM_SECURITY_NOTICE, the code-defined
//      template system.mfa_change v1, idempotency key `sim:<runId>:<scenario>`) addressed ONLY to the
//      AWS SES mailbox simulator. The recipients are a hard-coded, asserted allowlist; there is no
//      option to pass an address. All intents commit in one transaction, and the transaction rolls
//      back unless every intent came out route SES, status QUEUED.
//   3. Polls PlatformMessageIntent, comm.attempt(+_result), comm.provider_event_inbox and
//      CommunicationEventProjection until every scenario reaches its expected end state or the
//      timeout passes. Expectations follow what WP-9 actually does: simulator events move the
//      test intent's own delivery state, the projection row is IGNORED_SIMULATOR, and a simulator
//      bounce or complaint is NEVER turned into a PlatformEmailSuppression (suppressionForEvent
//      returns null for simulator rows). The run asserts exactly that.
//   4. Prints a PASS/FAIL table with timings (intent -> claimed -> accepted -> first event, and
//      event -> projection) against the owner-accepted latency targets. Codes, ids, event types and
//      the simulator local parts only: never a payload, a subject or any other address.
// `--dry-run` runs every check and prints the plan, writing nothing. `--cleanup` cancels this
// script's own still-QUEUED intents from earlier runs, matched by the `sim:` key prefix.
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import type { PoolClient } from "pg";
import type { Queryable } from "@/lib/db/query";
import { assertCommitted } from "@/lib/db/transaction-safety";
import { choosePlatformRoute, createPlatformMessageIntent, isPlatformCanarySubject } from "@/lib/server/comm-intents";
import {
  COMM_SIMULATOR_DOMAIN,
  deliveryRank,
  isSimulatorAddress,
  type CommBounceType,
  type CommDeliveryState,
  type CommProviderEventType,
} from "@/lib/server/comm-message-state";
import { readCommOperationSettings } from "@/lib/server/comm-operation-support";
import { normalizeRecipientForHash } from "@/lib/server/comm-suppression";
import { renderPlatformTemplate } from "@/lib/server/platform-email-templates";

// ---------------------------------------------------------------------------------------------
// The recipient allowlist (AWS SES mailbox simulator). WP-7's guard allows any address at exactly
// this domain in `simulator` mode; this script narrows it to these five fixed mailboxes.
// ---------------------------------------------------------------------------------------------
export const SIM_SCENARIOS = ["success", "bounce", "complaint", "suppressionlist", "ooto"] as const;
export type SimScenario = (typeof SIM_SCENARIOS)[number];

export const SIM_RECIPIENTS: Readonly<Record<SimScenario, string>> = Object.freeze({
  success: "success@simulator.amazonses.com",
  bounce: "bounce@simulator.amazonses.com",
  complaint: "complaint@simulator.amazonses.com",
  suppressionlist: "suppressionlist@simulator.amazonses.com",
  ooto: "ooto@simulator.amazonses.com",
});

const ALLOWED = new Set<string>(Object.values(SIM_RECIPIENTS));

export class SimAcceptanceError extends Error {
  constructor(readonly code: string, readonly detail?: string) {
    super(code);
    this.name = "SimAcceptanceError";
  }
}

/** The only gate an address passes before it reaches createPlatformMessageIntent. Exact match. */
export function assertSimulatorRecipient(address: string): string {
  if (typeof address !== "string" || !ALLOWED.has(address)) throw new SimAcceptanceError("RECIPIENT_NOT_ALLOWED");
  if (!address.endsWith(`@${COMM_SIMULATOR_DOMAIN}`) || !isSimulatorAddress(address)) throw new SimAcceptanceError("RECIPIENT_NOT_ALLOWED");
  return address;
}

// Integrity of the constant itself, checked at load: a typo here must never become a real address.
for (const scenario of SIM_SCENARIOS) {
  if (SIM_RECIPIENTS[scenario] !== `${scenario}@${COMM_SIMULATOR_DOMAIN}`) throw new SimAcceptanceError("ALLOWLIST_CORRUPT");
  assertSimulatorRecipient(SIM_RECIPIENTS[scenario]);
}
if (ALLOWED.size !== SIM_SCENARIOS.length) throw new SimAcceptanceError("ALLOWLIST_CORRUPT");

// ---------------------------------------------------------------------------------------------
// Expectations (WP-9 behaviour, p1-3 P1-3.6 step 3, runbook H3)
// ---------------------------------------------------------------------------------------------
export type SimExpectation = Readonly<{
  scenario: SimScenario;
  recipient: string;
  deliveryState: CommDeliveryState;
  /** Must all arrive (inbox row + IGNORED_SIMULATOR projection). */
  required: readonly CommProviderEventType[];
  /** May arrive; DELIVERY_DELAY is tolerated for every scenario. Anything else fails the scenario. */
  optional: readonly CommProviderEventType[];
  bounceType: CommBounceType | null;
}>;

export const SIM_EXPECTATIONS: Readonly<Record<SimScenario, SimExpectation>> = Object.freeze({
  success: { scenario: "success", recipient: SIM_RECIPIENTS.success, deliveryState: "DELIVERED", required: ["SEND", "DELIVERY"], optional: [], bounceType: null },
  bounce: { scenario: "bounce", recipient: SIM_RECIPIENTS.bounce, deliveryState: "BOUNCED", required: ["SEND", "BOUNCE"], optional: [], bounceType: "PERMANENT" },
  complaint: { scenario: "complaint", recipient: SIM_RECIPIENTS.complaint, deliveryState: "COMPLAINED", required: ["SEND", "DELIVERY", "COMPLAINT"], optional: [], bounceType: null },
  // An account/global suppression-list bounce: AWS doesn't promise a SEND event first, so it's optional.
  suppressionlist: { scenario: "suppressionlist", recipient: SIM_RECIPIENTS.suppressionlist, deliveryState: "BOUNCED", required: ["BOUNCE"], optional: ["SEND"], bounceType: "PERMANENT" },
  // Delivered; the simulator's out-of-office reply goes to the sender mailbox, not through SES events.
  ooto: { scenario: "ooto", recipient: SIM_RECIPIENTS.ooto, deliveryState: "DELIVERED", required: ["SEND", "DELIVERY"], optional: [], bounceType: null },
});

/** Owner-accepted targets (LEDGER 2026-12-13, P1_PLAN amendment): reported, failing only with --strict-latency. */
export const SIM_LATENCY_TARGETS = Object.freeze({ acceptNormalMs: 5_000, acceptBusyMs: 10_000, projectionMs: 10_000 });

export const SIM_KEY_PREFIX = "sim:";
export const SIM_CONFIRM_VALUE = "simulator-only";
export const SIM_TEMPLATE = Object.freeze({ id: "system.mfa_change" as const, change: "BACKUP_CODES_REGENERATED" as const });
export const SIM_INTENT_TTL_MS = 30 * 60_000;
export const SIM_CLEANUP_ERROR_CODE = "SIM_ACCEPTANCE_CLEANUP";
const USER_ID = /^[A-Za-z0-9._:-]{1,64}$/;
const RUN_ID = /^\d{8}T\d{6}Z-[a-f0-9]{6}$/;

export function simIdempotencyKey(runId: string, scenario: SimScenario): string {
  if (!RUN_ID.test(runId) || !SIM_SCENARIOS.includes(scenario)) throw new SimAcceptanceError("RUN_ID_INVALID");
  return `${SIM_KEY_PREFIX}${runId}:${scenario}`;
}

export function newRunId(now: Date = new Date(), random: string = randomBytes(3).toString("hex")): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  return `${stamp}-${random}`;
}

// ---------------------------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------------------------
export type SimMode = "run" | "dry-run" | "cleanup" | "help";
export type SimArgs = Readonly<{
  mode: SimMode;
  confirm: string | null;
  subjectUserId: string | null;
  timeoutMs: number;
  scenarios: readonly SimScenario[];
  strictLatency: boolean;
}>;

export const SIM_TIMEOUT_DEFAULT_MS = 5 * 60_000;
const SIM_TIMEOUT_MIN_MS = 5_000;
const SIM_TIMEOUT_MAX_MS = 20 * 60_000;

export function parseDuration(value: string): number {
  const match = /^(\d{1,5})(s|m)?$/.exec(value.trim());
  if (!match) throw new SimAcceptanceError("USAGE", "--timeout takes seconds, e.g. 300, 300s or 5m");
  const ms = Number(match[1]) * (match[2] === "m" ? 60_000 : 1_000);
  if (ms < SIM_TIMEOUT_MIN_MS || ms > SIM_TIMEOUT_MAX_MS) throw new SimAcceptanceError("USAGE", "--timeout must be between 5s and 20m");
  return ms;
}

function parseOptions(argv: readonly string[]) {
  try {
    return parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: {
        confirm: { type: "string" },
        "subject-user-id": { type: "string" },
        timeout: { type: "string" },
        scenarios: { type: "string" },
        "strict-latency": { type: "boolean" },
        "dry-run": { type: "boolean" },
        cleanup: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch {
    throw new SimAcceptanceError("USAGE", "unknown or malformed option (see --help)");
  }
}

export function parseSimArgs(argv: readonly string[]): SimArgs {
  const v = parseOptions(argv).values;
  if (v.help) return { mode: "help", confirm: null, subjectUserId: null, timeoutMs: SIM_TIMEOUT_DEFAULT_MS, scenarios: SIM_SCENARIOS, strictLatency: false };
  if (v["dry-run"] && v.cleanup) throw new SimAcceptanceError("USAGE", "--dry-run and --cleanup cannot be combined");
  const mode: SimMode = v.cleanup ? "cleanup" : v["dry-run"] ? "dry-run" : "run";
  let scenarios: SimScenario[] = [...SIM_SCENARIOS];
  if (v.scenarios !== undefined) {
    const names = v.scenarios.split(",").map(s => s.trim()).filter(Boolean);
    if (!names.length) throw new SimAcceptanceError("USAGE", "--scenarios needs at least one name");
    for (const name of names) if (!(SIM_SCENARIOS as readonly string[]).includes(name)) throw new SimAcceptanceError("USAGE", `--scenarios accepts only ${SIM_SCENARIOS.join(", ")}`);
    scenarios = SIM_SCENARIOS.filter(s => names.includes(s));
  }
  const subject = v["subject-user-id"]?.trim() ?? null;
  if (mode !== "cleanup" && subject !== null && !USER_ID.test(subject)) throw new SimAcceptanceError("USAGE", "--subject-user-id is not a valid user id");
  return {
    mode,
    confirm: v.confirm ?? null,
    subjectUserId: subject || null,
    timeoutMs: v.timeout !== undefined ? parseDuration(v.timeout) : SIM_TIMEOUT_DEFAULT_MS,
    scenarios,
    strictLatency: v["strict-latency"] === true,
  };
}

/** Refusals that need no database. A dry run doesn't need the confirmation (it writes nothing). */
export function invocationRefusals(args: SimArgs): string[] {
  const refusals: string[] = [];
  if ((args.mode === "run" || args.mode === "cleanup") && args.confirm !== SIM_CONFIRM_VALUE) refusals.push("CONFIRM_REQUIRED");
  if ((args.mode === "run" || args.mode === "dry-run") && !args.subjectUserId) refusals.push("SUBJECT_REQUIRED");
  return refusals;
}

export const SIM_REFUSAL_TEXT: Readonly<Record<string, string>> = Object.freeze({
  CONFIRM_REQUIRED: `pass --confirm ${SIM_CONFIRM_VALUE}`,
  SUBJECT_REQUIRED: "pass --subject-user-id <your platform-admin user id>",
  SUBJECT_NOT_FOUND: "the subject user does not exist or is deleted",
  SUBJECT_NOT_CANARY: "the subject is neither an active platform admin nor on the canary list",
  ROUTE_NOT_SES: "the platform route does not send this subject's mail through SES (set SES_CANARY in the P1-4.7 console first)",
  SIMULATOR_RECIPIENT_SUPPRESSED: "a simulator address has an active platform suppression; revoke it in the console first",
  SETTINGS_INVALID: "the CRM COMM_PLATFORM_* settings are invalid",
});

// ---------------------------------------------------------------------------------------------
// Preflight (read-only)
// ---------------------------------------------------------------------------------------------
export type SimPreflight = Readonly<{
  refusals: string[];
  route: string | null;
  canaryCount: number;
  subjectKind: "PLATFORM_ADMIN" | "CANARY_LIST" | null;
  expectedConfigurationSet: string | null;
  heartbeatAgeSeconds: number | null;
}>;

export async function preflight(client: Queryable, args: SimArgs, env: Record<string, string | undefined> = process.env): Promise<SimPreflight> {
  const refusals = invocationRefusals(args);
  let expectedConfigurationSet: string | null = null;
  try {
    expectedConfigurationSet = readCommOperationSettings(env).platform.configurationSetTest;
  } catch {
    refusals.push("SETTINGS_INVALID");
  }
  const settingsRow = (await client.query<{ systemEmailRoute: "SMTP" | "SES_CANARY" | "SES"; canaryUserIds: string[] }>(
    `select "systemEmailRoute", "canaryUserIds" from "PlatformCommunicationSettings" where id = 'singleton'`,
  )).rows[0] ?? { systemEmailRoute: "SMTP" as const, canaryUserIds: [] };
  let subjectKind: SimPreflight["subjectKind"] = null;
  if (args.subjectUserId) {
    const user = (await client.query<{ id: string }>(`select id from "User" where id = $1 and "deletedAt" is null`, [args.subjectUserId])).rows[0];
    if (!user) refusals.push("SUBJECT_NOT_FOUND");
    else if (!(await isPlatformCanarySubject(client, settingsRow, args.subjectUserId))) refusals.push("SUBJECT_NOT_CANARY");
    else subjectKind = settingsRow.canaryUserIds.includes(args.subjectUserId) ? "CANARY_LIST" : "PLATFORM_ADMIN";
    if (user && (await choosePlatformRoute(client, args.subjectUserId)) !== "SES") refusals.push("ROUTE_NOT_SES");
  }
  if (args.mode !== "cleanup") {
    const hashes = args.scenarios.map(s => normalizeRecipientForHash(SIM_RECIPIENTS[s])!.hash);
    const suppressed = await client.query(`select 1 from "PlatformEmailSuppression" where "addressHash" = any($1) and "revokedAt" is null limit 1`, [hashes]);
    if ((suppressed.rowCount ?? 0) > 0) refusals.push("SIMULATOR_RECIPIENT_SUPPRESSED");
  }
  let heartbeatAgeSeconds: number | null = null;
  try {
    const beat = (await client.query<{ age: string | null }>(`select extract(epoch from (clock_timestamp() - max("seenAt")))::text as age from comm.service_heartbeat`)).rows[0];
    heartbeatAgeSeconds = beat?.age ? Math.round(Number(beat.age)) : null;
  } catch {
    heartbeatAgeSeconds = null; // informational only
  }
  return { refusals, route: settingsRow.systemEmailRoute, canaryCount: settingsRow.canaryUserIds.length, subjectKind, expectedConfigurationSet, heartbeatAgeSeconds };
}

// ---------------------------------------------------------------------------------------------
// Writes: create the run's intents (one transaction) and the cleanup
// ---------------------------------------------------------------------------------------------
export type SimCreatedIntent = Readonly<{ scenario: SimScenario; intentId: string; idempotencyKey: string }>;

export async function createSimulatorIntents(client: PoolClient, input: { runId: string; subjectUserId: string; scenarios: readonly SimScenario[]; now?: Date }): Promise<SimCreatedIntent[]> {
  const now = input.now ?? new Date();
  const rendered = renderPlatformTemplate(SIM_TEMPLATE.id, { name: null, change: SIM_TEMPLATE.change });
  if (rendered.purpose !== "SYSTEM_SECURITY_NOTICE") throw new SimAcceptanceError("TEMPLATE_UNEXPECTED");
  const created: SimCreatedIntent[] = [];
  await client.query("begin");
  try {
    // Re-read the route inside the transaction: a change since the preflight aborts the run.
    if ((await choosePlatformRoute(client, input.subjectUserId)) !== "SES") throw new SimAcceptanceError("ROUTE_NOT_SES");
    for (const scenario of input.scenarios) {
      const recipient = assertSimulatorRecipient(SIM_RECIPIENTS[scenario]);
      const idempotencyKey = simIdempotencyKey(input.runId, scenario);
      const result = await createPlatformMessageIntent({
        purpose: rendered.purpose,
        subjectUserId: input.subjectUserId,
        subjectTenantId: null,
        recipient,
        rendered: { subject: rendered.subject, html: rendered.html, text: rendered.text },
        templateId: rendered.templateId,
        templateVersion: rendered.templateVersion,
        expiresAt: new Date(now.getTime() + SIM_INTENT_TTL_MS),
        idempotencyKey,
      }, client, now);
      if (result.duplicate) throw new SimAcceptanceError("INTENT_DUPLICATE");
      if (result.route !== "SES") throw new SimAcceptanceError("ROUTE_NOT_SES");
      if (result.status !== "QUEUED") throw new SimAcceptanceError(result.status === "SUPPRESSED" ? "SIMULATOR_RECIPIENT_SUPPRESSED" : "INTENT_NOT_QUEUED");
      created.push({ scenario, intentId: result.id, idempotencyKey });
    }
    assertCommitted(await client.query("commit"));
    return created;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  }
}

/** Cancels this script's own still-QUEUED intents (key prefix `sim:`, simulator recipients only). */
export async function cancelPreviousSimulatorIntents(client: Queryable): Promise<{ total: number; runs: Record<string, number> }> {
  const result = await client.query<{ idempotencyKey: string }>(
    `update "PlatformMessageIntent"
        set status = 'CANCELLED', "sealedPayload" = null, "leaseExpiresAt" = null, "errorCode" = $3, "updatedAt" = clock_timestamp()
      where left("idempotencyKey", 4) = $1 and status = 'QUEUED' and route = 'SES'
        and purpose = 'SYSTEM_SECURITY_NOTICE' and recipient = any($2::text[])
      returning "idempotencyKey"`,
    [SIM_KEY_PREFIX, [...ALLOWED], SIM_CLEANUP_ERROR_CODE],
  );
  const runs: Record<string, number> = {};
  for (const row of result.rows) {
    const runId = row.idempotencyKey.split(":")[1] ?? "?";
    runs[runId] = (runs[runId] ?? 0) + 1;
  }
  return { total: result.rows.length, runs };
}

// ---------------------------------------------------------------------------------------------
// Observation (read-only polling)
// ---------------------------------------------------------------------------------------------
export type SimAttemptObs = { id: string; startedAt: Date; configurationSet: string | null; outcome: string | null; finishedAt: Date | null; errorCode: string | null };
export type SimEventObs = {
  inboxId: string; eventType: CommProviderEventType; bounceType: CommBounceType | null; isSimulator: boolean; configurationSet: string | null;
  receivedAt: Date; projectionStatus: string | null; projectionError: string | null; projectionRetrying: boolean; projectedAt: Date | null;
};
export type SimObservation = {
  scenario: SimScenario; intentId: string; route: string; status: string; deliveryState: CommDeliveryState; errorCode: string | null;
  createdAt: Date; acceptedAt: Date | null; providerMessageId: string | null;
  attempts: SimAttemptObs[]; events: SimEventObs[]; suppressions: number; suppressionAudits: number;
};

export async function observeSimulatorIntents(client: Queryable, intents: readonly SimCreatedIntent[], since: Date): Promise<SimObservation[]> {
  const ids = intents.map(i => i.intentId);
  const rows = (await client.query<{ id: string; route: string; status: string; deliveryState: CommDeliveryState; errorCode: string | null; createdAt: Date; acceptedAt: Date | null; providerMessageId: string | null }>(
    `select id, route, status, "deliveryState", "errorCode", "createdAt", "acceptedAt", "providerMessageId" from "PlatformMessageIntent" where id = any($1)`, [ids])).rows;
  const attempts = (await client.query<SimAttemptObs & { intentId: string }>(
    `select a.id, a."platformIntentId" as "intentId", a."startedAt", a."configurationSet", r.outcome, r."finishedAt", r."errorCode"
       from comm.attempt a left join comm.attempt_result r on r."attemptId" = a.id where a."platformIntentId" = any($1) order by a."startedAt"`, [ids])).rows;
  const providerIds = rows.map(r => r.providerMessageId).filter((v): v is string => !!v);
  const events = (await client.query<Omit<SimEventObs, "projectionRetrying"> & { tagIntent: string | null; providerMessageId: string; leaseExpiresAt: Date | null }>(
    `select i.id as "inboxId", i.tags ->> 'crm_intent' as "tagIntent", i."providerMessageId", i."eventType", i."bounceType", i."isSimulator", i."configurationSet",
            i."receivedAt", p.status as "projectionStatus", p."lastErrorCode" as "projectionError", p."leaseExpiresAt", p."projectedAt"
       from comm.provider_event_inbox i left join public."CommunicationEventProjection" p on p."inboxId" = i.id
      where i."receivedAt" >= $3 and ((i.tags ->> 'crm_intent') = any($1) or i."providerMessageId" = any($2))
      order by i."receivedAt", i.id`, [ids, providerIds, new Date(since.getTime() - 60_000)])).rows;
  const hashes = intents.map(i => normalizeRecipientForHash(SIM_RECIPIENTS[i.scenario])!.hash);
  const suppressions = (await client.query<{ addressHash: string; n: string }>(
    `select "addressHash", count(*)::text as n from "PlatformEmailSuppression" where "addressHash" = any($1) and "createdAt" >= $2 group by 1`, [hashes, since])).rows;
  const audits = (await client.query<{ intentId: string; n: string }>(
    `select metadata ->> 'platformIntentId' as "intentId", count(*)::text as n from "PlatformAuditLog"
      where action = 'PLATFORM_EMAIL_SUPPRESSION_ADDED' and "occurredAt" >= $2 and metadata ->> 'platformIntentId' = any($1) group by 1`, [ids, since])).rows;

  return intents.map(created => {
    const row = rows.find(r => r.id === created.intentId);
    if (!row) throw new SimAcceptanceError("INTENT_MISSING");
    const hash = normalizeRecipientForHash(SIM_RECIPIENTS[created.scenario])!.hash;
    const mine = events.filter(e => e.tagIntent === row.id || (e.tagIntent === null && row.providerMessageId !== null && e.providerMessageId === row.providerMessageId));
    return {
      scenario: created.scenario, intentId: row.id, route: row.route, status: row.status, deliveryState: row.deliveryState, errorCode: row.errorCode,
      createdAt: row.createdAt, acceptedAt: row.acceptedAt, providerMessageId: row.providerMessageId,
      attempts: attempts.filter(a => a.intentId === row.id).map(a => ({ id: a.id, startedAt: a.startedAt, configurationSet: a.configurationSet, outcome: a.outcome, finishedAt: a.finishedAt, errorCode: a.errorCode })),
      events: mine.map(e => ({
        inboxId: e.inboxId, eventType: e.eventType, bounceType: e.bounceType, isSimulator: e.isSimulator, configurationSet: e.configurationSet,
        receivedAt: e.receivedAt, projectionStatus: e.projectionStatus, projectionError: e.projectionError,
        projectionRetrying: e.leaseExpiresAt !== null, projectedAt: e.projectedAt,
      })),
      suppressions: Number(suppressions.find(s => s.addressHash === hash)?.n ?? 0),
      suppressionAudits: Number(audits.find(a => a.intentId === row.id)?.n ?? 0),
    };
  });
}

// ---------------------------------------------------------------------------------------------
// Evaluation (pure)
// ---------------------------------------------------------------------------------------------
export type SimVerdict = Readonly<{ state: "PASS" | "PENDING" | "FAIL"; reasons: string[] }>;

const CLOSED_STATUSES = new Set(["FAILED", "SUPPRESSED", "CANCELLED", "EXPIRED"]);

export function evaluateScenario(expectation: SimExpectation, obs: SimObservation, ctx: { expectedConfigurationSet: string | null }): SimVerdict {
  const fail: string[] = [];
  const pending: string[] = [];
  if (obs.route !== "SES") fail.push("ROUTE_NOT_SES");
  if (CLOSED_STATUSES.has(obs.status)) fail.push(`STATUS_${obs.status}${obs.errorCode ? `:${obs.errorCode}` : ""}`);
  else if (obs.status === "UNKNOWN_ACCEPTANCE") fail.push("UNKNOWN_ACCEPTANCE");
  else if (obs.status !== "SENT") pending.push(`AWAITING_ACCEPTANCE:${obs.status}`);

  for (const attempt of obs.attempts) {
    if (attempt.outcome === "UNKNOWN_ACCEPTANCE") fail.push("ATTEMPT_UNKNOWN_ACCEPTANCE");
    if (attempt.outcome === "REJECTED") fail.push(`ATTEMPT_REJECTED${attempt.errorCode ? `:${attempt.errorCode}` : ""}`);
    if (ctx.expectedConfigurationSet && attempt.configurationSet !== ctx.expectedConfigurationSet) fail.push("ATTEMPT_CONFIGURATION_SET_MISMATCH");
  }

  const allowed = new Set<CommProviderEventType>([...expectation.required, ...expectation.optional, "DELIVERY_DELAY"]);
  for (const event of obs.events) {
    if (!event.isSimulator) fail.push("EVENT_NOT_SIMULATOR");
    if (!allowed.has(event.eventType)) fail.push(`UNEXPECTED_EVENT:${event.eventType}`);
    if (event.eventType === "BOUNCE" && expectation.bounceType && event.bounceType !== expectation.bounceType) fail.push(`BOUNCE_TYPE:${event.bounceType}`);
    if (ctx.expectedConfigurationSet && event.configurationSet !== ctx.expectedConfigurationSet) fail.push("EVENT_CONFIGURATION_SET_MISMATCH");
    if (event.projectionStatus === "PROJECTED") fail.push("PROJECTED_AS_REAL");
    else if ((event.projectionStatus === "QUARANTINED" || event.projectionStatus === "FAILED") && !event.projectionRetrying) fail.push(`${event.projectionStatus}:${event.projectionError ?? "?"}`);
    else if (event.projectionStatus !== "IGNORED_SIMULATOR") pending.push(`AWAITING_PROJECTION:${event.eventType}${event.projectionError ? `:${event.projectionError}` : ""}`);
  }
  for (const type of expectation.required) if (!obs.events.some(e => e.eventType === type)) pending.push(`AWAITING_EVENT:${type}`);

  if (deliveryRank(obs.deliveryState) > deliveryRank(expectation.deliveryState)) fail.push(`DELIVERY_STATE:${obs.deliveryState}`);
  else if (obs.deliveryState !== expectation.deliveryState) pending.push(`AWAITING_DELIVERY_STATE:${expectation.deliveryState}`);

  if (obs.suppressions > 0) fail.push("SUPPRESSION_CREATED");
  if (obs.suppressionAudits > 0) fail.push("SUPPRESSION_AUDITED");

  if (fail.length) return { state: "FAIL", reasons: [...new Set(fail)] };
  if (pending.length) return { state: "PENDING", reasons: [...new Set(pending)] };
  return { state: "PASS", reasons: [] };
}

export type SimTimings = Readonly<{ claimMs: number | null; acceptMs: number | null; firstEventMs: number | null; projectionMs: number | null }>;

export function timingsOf(obs: SimObservation): SimTimings {
  const base = obs.createdAt.getTime();
  const firstAttempt = obs.attempts.reduce<Date | null>((min, a) => (!min || a.startedAt < min ? a.startedAt : min), null);
  const firstEvent = obs.events.reduce<Date | null>((min, e) => (!min || e.receivedAt < min ? e.receivedAt : min), null);
  const lags = obs.events.filter(e => e.projectedAt).map(e => e.projectedAt!.getTime() - e.receivedAt.getTime());
  return {
    claimMs: firstAttempt ? firstAttempt.getTime() - base : null,
    acceptMs: obs.acceptedAt ? obs.acceptedAt.getTime() - base : null,
    firstEventMs: firstEvent ? firstEvent.getTime() - base : null,
    projectionMs: lags.length ? Math.max(...lags) : null,
  };
}

export type SimLatency = "OK" | "SLOW" | "OVER" | "N/A";

export function acceptLatency(ms: number | null): SimLatency {
  if (ms === null) return "N/A";
  if (ms <= SIM_LATENCY_TARGETS.acceptNormalMs) return "OK";
  if (ms <= SIM_LATENCY_TARGETS.acceptBusyMs) return "SLOW";
  return "OVER";
}

/** Strict mode: the run is idle (Phase H), so the normal target applies, plus event -> projection. */
export function strictLatencyFailures(t: SimTimings): string[] {
  const out: string[] = [];
  if (t.acceptMs !== null && t.acceptMs > SIM_LATENCY_TARGETS.acceptNormalMs) out.push("LATENCY_ACCEPT_OVER_5S");
  if (t.projectionMs !== null && t.projectionMs > SIM_LATENCY_TARGETS.projectionMs) out.push("LATENCY_PROJECTION_OVER_10S");
  return out;
}

export type SimScenarioResult = Readonly<{ obs: SimObservation; verdict: SimVerdict; timings: SimTimings }>;

/** Final verdict per scenario: PENDING at the deadline becomes FAIL (TIMEOUT); strict latency may fail a PASS. */
export function finalizeResults(observations: SimObservation[], ctx: { expectedConfigurationSet: string | null; strictLatency: boolean; timedOut: boolean }): SimScenarioResult[] {
  return observations.map(obs => {
    let verdict = evaluateScenario(SIM_EXPECTATIONS[obs.scenario], obs, ctx);
    const timings = timingsOf(obs);
    if (verdict.state === "PENDING" && ctx.timedOut) verdict = { state: "FAIL", reasons: ["TIMEOUT", ...verdict.reasons] };
    if (verdict.state === "PASS" && ctx.strictLatency) {
      const slow = strictLatencyFailures(timings);
      if (slow.length) verdict = { state: "FAIL", reasons: slow };
    }
    return { obs, verdict, timings };
  });
}

// ---------------------------------------------------------------------------------------------
// Output (codes, ids, event types and simulator local parts only)
// ---------------------------------------------------------------------------------------------
export function formatMs(ms: number | null): string {
  if (ms === null) return "-";
  return `${(ms / 1000).toFixed(2)}s`;
}

function eventsCell(events: readonly SimEventObs[]): string {
  if (!events.length) return "-";
  return events.map(e => (e.eventType === "BOUNCE" ? `BOUNCE(${(e.bounceType ?? "?").charAt(0)})` : e.eventType)).join(",");
}

function projectionCell(events: readonly SimEventObs[]): string {
  if (!events.length) return "-";
  const counts = new Map<string, number>();
  for (const e of events) counts.set(e.projectionStatus ?? "NONE", (counts.get(e.projectionStatus ?? "NONE") ?? 0) + 1);
  return [...counts].map(([status, n]) => `${status === "IGNORED_SIMULATOR" ? "IGN_SIM" : status}x${n}`).join(",");
}

function table(header: string[], rows: string[][]): string[] {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map(r => r[i].length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd();
  return [line(header), line(widths.map(w => "-".repeat(w))), ...rows.map(line)];
}

export function renderPlan(input: { runId: string; subjectUserId: string; preflight: SimPreflight; scenarios: readonly SimScenario[] }): string[] {
  const out = [
    `Plan (run ${input.runId}): ${input.scenarios.length} platform intent(s), purpose SYSTEM_SECURITY_NOTICE, template ${SIM_TEMPLATE.id} v1, expiry ${SIM_INTENT_TTL_MS / 60_000} min, subject ${input.subjectUserId}`,
    `Keys: ${SIM_KEY_PREFIX}${input.runId}:<scenario>   expected configuration set: ${input.preflight.expectedConfigurationSet ?? "?"}`,
  ];
  const rows = input.scenarios.map(s => {
    const e = SIM_EXPECTATIONS[s];
    return [s, e.recipient, `SENT/${e.deliveryState}`, e.required.join(",") + (e.bounceType ? `(${e.bounceType})` : ""), [...e.optional, "DELIVERY_DELAY"].join(","), "IGNORED_SIMULATOR, no suppression"];
  });
  return [...out, ...table(["scenario", "recipient", "expect", "required events", "tolerated", "projection"], rows)];
}

export function renderPreflight(p: SimPreflight, subjectUserId: string | null): string[] {
  return [
    `Route: ${p.route ?? "?"} (canary list ${p.canaryCount}); subject ${subjectUserId ?? "-"}: ${p.subjectKind === "PLATFORM_ADMIN" ? "active platform admin" : p.subjectKind === "CANARY_LIST" ? "on the canary list" : "not eligible"}`,
    `Service heartbeat: ${p.heartbeatAgeSeconds === null ? "none seen" : `${p.heartbeatAgeSeconds}s ago`} (informational; the sender must run with COMM_SES_SEND_MODE=simulator)`,
  ];
}

export function renderReport(results: readonly SimScenarioResult[], ctx: { runId: string; strictLatency: boolean; elapsedMs: number }): string[] {
  const rows = results.map(({ obs, verdict, timings }) => [
    obs.scenario, obs.status, obs.deliveryState, eventsCell(obs.events), projectionCell(obs.events), verdict.state,
    formatMs(timings.claimMs), formatMs(timings.acceptMs), formatMs(timings.firstEventMs), formatMs(timings.projectionMs), acceptLatency(timings.acceptMs),
  ]);
  const passed = results.filter(r => r.verdict.state === "PASS").length;
  const suppressions = results.reduce((n, r) => n + r.obs.suppressions, 0);
  const audits = results.reduce((n, r) => n + r.obs.suppressionAudits, 0);
  const lines = [
    "",
    ...table(["scenario", "status", "delivery", "events", "projection", "result", "->claimed", "->accepted", "->1st event", "event->proj", "accept target"], rows),
    "",
  ];
  for (const r of results) if (r.verdict.reasons.length) lines.push(`  ${r.obs.scenario}: ${r.verdict.reasons.join(", ")}`);
  lines.push(
    `Timings from intent creation: ->claimed = first comm.attempt (SES call started), ->accepted = acceptedAt, ->1st event = first inbox row; event->proj = slowest inbox -> projection.`,
    `Latency targets (owner-accepted 2026-12-13): intent -> SES accepted <= 5 s normally (OK), <= 10 s busy (SLOW), above (OVER); event -> projection ~10 s. ${ctx.strictLatency ? "--strict-latency: enforced (5 s / 10 s)." : "Reported only (--strict-latency enforces them)."}`,
    `Simulator suppression check: ${suppressions} PlatformEmailSuppression row(s) and ${audits} suppression audit row(s) for these addresses since the run started (expected 0: WP-9 projects simulator events as IGNORED_SIMULATOR and never suppresses them).`,
    "Evidence:",
  );
  for (const { obs } of results) {
    lines.push(`  ${obs.scenario}: intent ${obs.intentId}; SES message ${obs.providerMessageId ?? "-"}; set ${obs.events[0]?.configurationSet ?? obs.attempts[0]?.configurationSet ?? "-"}; inbox ${obs.events.map(e => e.inboxId).join(",") || "-"}`);
  }
  lines.push(`RESULT: ${passed === results.length ? "PASS" : "FAIL"} (${passed}/${results.length} scenarios, run ${ctx.runId}, ${formatMs(ctx.elapsedMs)})`);
  return lines;
}

export function helpText(): string {
  return [
    "Communications P1 simulator acceptance (runbook Phase H). Creates platform intents addressed ONLY to",
    `the SES mailbox simulator (${SIM_SCENARIOS.map(s => `${s}@`).join(", ")}${COMM_SIMULATOR_DOMAIN}) and waits for the events.`,
    "",
    "  --confirm simulator-only     required to write (run and --cleanup)",
    "  --subject-user-id <id>       your own platform-admin (or canary) user id; the route must send it through SES",
    "  --timeout <300|300s|5m>      wait at most this long (default 5m, 5s..20m)",
    `  --scenarios a,b              subset of ${SIM_SCENARIOS.join(",")} (default: all)`,
    "  --strict-latency             fail when intent -> accepted > 5 s or event -> projection > 10 s",
    "  --dry-run                    run every check and print the plan; writes nothing",
    "  --cleanup                    cancel this script's own still-QUEUED intents from earlier runs (key prefix sim:)",
    "Exit: 0 all PASS, 1 a scenario failed, 2 refused or usage error.",
  ].join("\n");
}

// ---------------------------------------------------------------------------------------------
// The run loop
// ---------------------------------------------------------------------------------------------
export type SimRunDeps = {
  connect: () => Promise<PoolClient>;
  query: Queryable;
  print: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  env?: Record<string, string | undefined>;
};

export async function runSimulatorAcceptance(args: SimArgs, deps: SimRunDeps): Promise<number> {
  const print = deps.print;
  if (args.mode === "help") {
    print(helpText());
    return 0;
  }
  const early = invocationRefusals(args);
  if (early.length) {
    for (const code of early) print(`REFUSED ${code}: ${SIM_REFUSAL_TEXT[code] ?? code}`);
    return 2;
  }
  if (args.mode === "cleanup") {
    const cancelled = await cancelPreviousSimulatorIntents(deps.query);
    print(`Cleanup: cancelled ${cancelled.total} still-QUEUED simulator intent(s) (error code ${SIM_CLEANUP_ERROR_CODE})${cancelled.total ? `: ${Object.entries(cancelled.runs).map(([run, n]) => `${run} x${n}`).join(", ")}` : ""}.`);
    return 0;
  }

  const check = await preflight(deps.query, args, deps.env);
  for (const line of renderPreflight(check, args.subjectUserId)) print(line);
  if (check.refusals.length) {
    for (const code of check.refusals) print(`REFUSED ${code}: ${SIM_REFUSAL_TEXT[code] ?? code}`);
    return 2;
  }
  const dbNow = (await deps.query.query<{ now: Date }>("select clock_timestamp() as now")).rows[0].now;
  const runId = newRunId(dbNow);
  for (const line of renderPlan({ runId, subjectUserId: args.subjectUserId!, preflight: check, scenarios: args.scenarios })) print(line);
  if (args.mode === "dry-run") {
    print("DRY RUN: all checks passed; nothing was written.");
    return 0;
  }

  const client = await deps.connect();
  let intents: SimCreatedIntent[];
  try {
    intents = await createSimulatorIntents(client, { runId, subjectUserId: args.subjectUserId!, scenarios: args.scenarios, now: dbNow });
  } finally {
    client.release();
  }
  print(`Created ${intents.length} intent(s); waiting up to ${formatMs(args.timeoutMs)} for the sender, the event intake and the projection job...`);

  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const pollMs = deps.pollMs ?? 2_000;
  const startedAt = Date.now();
  const ctx = { expectedConfigurationSet: check.expectedConfigurationSet };
  let observations = await observeSimulatorIntents(deps.query, intents, dbNow);
  let lastSummary = "";
  for (;;) {
    const verdicts = observations.map(obs => evaluateScenario(SIM_EXPECTATIONS[obs.scenario], obs, ctx));
    const summary = observations.map((o, i) => `${o.scenario}=${verdicts[i].state}`).join(" ");
    if (summary !== lastSummary) {
      print(`  [${formatMs(Date.now() - startedAt)}] ${summary}`);
      lastSummary = summary;
    }
    if (verdicts.every(v => v.state !== "PENDING")) break;
    if (Date.now() - startedAt >= args.timeoutMs) break;
    await sleep(pollMs);
    observations = await observeSimulatorIntents(deps.query, intents, dbNow);
  }
  const timedOut = Date.now() - startedAt >= args.timeoutMs;
  const results = finalizeResults(observations, { ...ctx, strictLatency: args.strictLatency, timedOut });
  for (const line of renderReport(results, { runId, strictLatency: args.strictLatency, elapsedMs: Date.now() - startedAt })) print(line);
  const allPass = results.every(r => r.verdict.state === "PASS");
  if (!allPass && results.some(r => r.obs.status === "QUEUED")) print(`Some intents are still QUEUED: run again with --cleanup --confirm ${SIM_CONFIRM_VALUE} to cancel them.`);
  return allPass ? 0 : 1;
}
