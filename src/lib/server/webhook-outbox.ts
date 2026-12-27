import { backgroundStep } from "@/lib/server/background-step";
import { formatPhonePayload, phonePayloadNeedsCountry, isPhoneFormat } from "@/lib/phone";
import type { CountryCode, PhoneFormat } from "@/lib/phone-formats";
import { getTenantPhoneCountry } from "@/lib/server/phone";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { randomUUID, createHmac } from "crypto";
import { query, queryOne, execute, queryAsSystem, queryOneAsSystem, type Queryable } from "@/lib/db/query";
import { runWithTenantContext } from "@/lib/db/tenant-context";
import { createUserNotification } from "@/lib/server/notifications";
import { toldRecently } from "@/lib/server/told-recently";
import { checkRateLimitWithAlert } from "@/lib/server/rate-limit";
import { safeOutboundFetch } from "@/lib/server/safe-fetch";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { AUTOMATION_WEBHOOK_MAX_ATTEMPTS, AUTOMATION_WEBHOOK_RETRY_MINUTES, webhookMethod } from "@/lib/automation-webhook-step";
import { describeAutomationRunError } from "@/lib/automation-run-errors";
import { callAutomationWebhook } from "@/lib/server/automation-webhook";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";
import { readStoredSecret, type SecretContext } from "@/lib/server/secret-encryption";
import { credentialRef } from "@/lib/server/secret-locations";

// G5: the signing secret is sealed for its workspace (AAD).
function subscriptionSecretContext(tenantId: string, subscriptionId: string): SecretContext {
  return { purpose: "webhook_subscription.secret", tenantId, ref: credentialRef("webhook_subscription.secret", subscriptionId) };
}
import { GROUP_PASS_MS, inGroups } from "@/lib/server/in-groups";
import { TELEPHONY_DISPOSITION_EVENT, deliverDispositionPush } from "@/lib/server/telephony-disposition-push";

type TenantUser = {
  id: string;
  tenantId: string | null;
  role?: { permissions?: any } | string | null;
};

// Same vocabulary the existing automation-trigger call sites already use (LEAD_CREATED,
// LEAD_UPDATED, OPPORTUNITY_CREATED, OPPORTUNITY_UPDATED, STAGE_CHANGED) -- unifies naming
// with automations instead of the old, never-actually-selectable "LEAD.CREATED" default the
// Add Webhook dialog hardcoded (there was no event picker UI at all before this pass).
// ACTIVITY_CREATED/ACTIVITY_UPDATED added to extend the same bus to the Activity domain,
// matching automations-postgres.ts's flat (non-opportunity-scoped) event names -- the
// "_ON_OPPORTUNITY" variants automations also fire are an automation-trigger-matching detail,
// not something an external webhook/app subscriber needs as a separate event to pick from.
//
// Gap checklist Module 16's app event bus, extended to 3 more domains (Task, Case,
// Communication) once each one's own real automation-trigger-equivalent hook was confirmed to
// exist (built when Modules 1/11 were completed after this bus's original pass) -- Partner,
// Payout, and Scoring still have no such hook anywhere in this codebase, so they stay genuinely
// unwired, not a scoping choice. TASK_CREATED/TASK_UPDATED collapse Task's own richer internal
// vocabulary (CREATED/UPDATED/COMPLETED/REMINDER/OVERDUE, each also split _ON_LEAD/_ON_OPPORTUNITY
// for automation-trigger matching) down to 2 flat types, the same way ACTIVITY_* already did.
// The 7 CASE_* types reuse Case's own internal vocabulary verbatim instead -- already a fixed,
// bounded, meaningful set, so an external subscriber gets the same real granularity automations
// do. COMMUNICATION_SENT/COMMUNICATION_FAILED are deliberately narrower than Case's: a
// communication's own `eventType` is genuinely open-ended (whatever a specific provider's
// delivery-status callback reports), so only the two values from the actual send attempt itself
// get a bus event.
export const WEBHOOK_EVENT_TYPES = [
  "LEAD_CREATED", "LEAD_UPDATED", "OPPORTUNITY_CREATED", "OPPORTUNITY_UPDATED", "STAGE_CHANGED", "ACTIVITY_CREATED", "ACTIVITY_UPDATED",
  "TASK_CREATED", "TASK_UPDATED",
  "CASE_CREATED", "CASE_ASSIGNED", "CASE_UPDATED", "CASE_COMMENTED", "CASE_RESOLVED", "CASE_REOPENED", "CASE_STATUS_CHANGED", "CASE_SLA_WARNING", "CASE_SLA_BREACHED",
  "COMMUNICATION_SENT", "COMMUNICATION_FAILED",
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

const MAX_ATTEMPTS = 5;
const BACKOFF_MINUTES = [1, 5, 30, 120, 720]; // 1m, 5m, 30m, 2h, 12h
const REQUEST_TIMEOUT_MS = 15_000;

function backoffMs(retryCount: number) {
  const minutes = BACKOFF_MINUTES[Math.min(retryCount, BACKOFF_MINUTES.length - 1)];
  return minutes * 60 * 1000;
}

function signPayload(secret: string, timestamp: string, rawBody: string) {
  return createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
}

// The body every subscription delivery carries. The sample payloads in settings call this too,
// so what the docs show is what is sent.
export function buildSubscriptionWebhookBody(eventType: string, eventVersion: number, payload: unknown, phoneFormat: PhoneFormat, country: CountryCode): string {
  return JSON.stringify({ eventType, eventVersion, data: formatPhonePayload(payload, phoneFormat, country, { withFormats: true }) });
}

// The headers of a subscription delivery. `secret` is the plain secret (null: unsigned).
export function subscriptionWebhookHeaders(eventType: string, timestamp: string, rawBody: string, secret: string | null): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json", "x-webhook-timestamp": timestamp, "x-webhook-event": eventType };
  if (secret !== null) headers["x-webhook-signature"] = signPayload(secret, timestamp, rawBody);
  return headers;
}

// Called from the same places runAutomationsForEvent already is (leads-postgres.ts /
// opportunities-postgres.ts) -- fans out to every active subscription actually listening
// for this event, one WebhookOutbox row per (event, subscription) so each endpoint has its
// own independent delivery lifecycle (one endpoint being down doesn't block another).
// WP08 (F13): optional `client` -- when passed (e.g. createLeadForTenant's atomic core), this
// insert commits or rolls back together with the record change and its audit row instead of
// being a separately-fallible write. Every existing caller already wraps its own call site in
// `.catch(() => undefined)`, so no longer swallowing the insert error internally here doesn't
// change their behavior -- it only stops masking the failure from a caller (the new atomic-core
// path) that needs it to actually propagate and roll back.
export async function enqueueWebhookEvent(
  tenantId: string | null,
  eventType: WebhookEventType,
  payload: Record<string, unknown>,
  client?: Queryable,
) {
  if (!tenantId) return;
  // On the caller's transaction a failure rolls the save back, and the caller reports it.
  if (client) return queueWebhookEvent(tenantId, eventType, payload, client);
  return backgroundStep("webhook event", () => queueWebhookEvent(tenantId, eventType, payload), { eventType });
}

async function queueWebhookEvent(tenantId: string, eventType: WebhookEventType, payload: Record<string, unknown>, client?: Queryable) {
  const subscriptions = await query<{ id: string }>(
    `select id from "WebhookSubscription"
     where "tenantId" = $1 and "isActive" = true and events @> $2::jsonb`,
    [tenantId, JSON.stringify([eventType])],
    client,
  );
  if (!subscriptions.length) return;
  // Outbound webhooks belong to the Data Platform module. Checked only once there is something
  // to deliver, and never thrown: this runs inside record writes (e.g. lead creation), which must
  // not fail because an integration module is switched off.
  if (!(await isModuleEnabledForTenant(tenantId, "DATA_PLATFORM"))) return;
  const now = new Date().toISOString();
  for (const subscription of subscriptions) {
    await execute(
      `insert into "WebhookOutbox" (id, "tenantId", "subscriptionId", "eventType", "eventVersion", payload, status, "retryCount", "nextRetryAt", "createdAt", "updatedAt")
       values ($1, $2, $3, $4, 1, $5, 'PENDING', 0, $6, $6, $6)`,
      [randomUUID(), tenantId, subscription.id, eventType, payload, now],
      client,
    );
  }
}

// An automation webhook step set to "send in the background". Written on the run's own
// transaction (`client`), so it is sent only if the run commits; delivered by processWebhookOutbox
// like a subscription delivery, but to the step's own URL and method.
export async function enqueueAutomationWebhookDelivery(
  input: { tenantId: string; automationId: string | null; executionId: string | null; nodeId: string | null; url: string; method: string; payload: Record<string, unknown> },
  client?: Queryable,
) {
  const id = randomUUID();
  await execute(
    `insert into "WebhookOutbox" (id, "tenantId", "subscriptionId", "eventType", "eventVersion", payload, status, "retryCount", "nextRetryAt", "createdAt", "updatedAt",
        "automationId", "automationExecutionId", "automationNodeId", "targetUrl", "httpMethod", "attemptLog")
     values ($1, $2, null, 'AUTOMATION_WEBHOOK', 1, $3, 'PENDING', 0, $4, $4, $4, $5, $6, $7, $8, $9, '[]'::jsonb)`,
    [id, input.tenantId, input.payload, new Date().toISOString(), input.automationId, input.executionId, input.nodeId, input.url, input.method],
    client,
  );
  return id;
}

// "HOLD": this address takes no more for now (its own limit is reached, or it didn't answer); the rest of its
// deliveries wait for a later tick.
type DeliveryOutcome = "HOLD" | void;
const notAnswering = (httpStatus: number | null | undefined) => !httpStatus || httpStatus === 429 || httpStatus >= 500;

async function deliverOne(row: {
  id: string;
  tenantId: string;
  subscriptionId: string;
  eventType: string;
  eventVersion: number;
  payload: any;
  retryCount: number;
}): Promise<DeliveryOutcome> {
  const subscription = await queryOne<{ id: string; url: string; secret: string | null; isActive: boolean; rateLimitPerMinute: number; phoneFormat?: string }>(
    `select id, url, secret, "isActive", "rateLimitPerMinute", "phoneFormat" from "WebhookSubscription" where id = $1`,
    [row.subscriptionId],
  );
  // A delivery queued before Data Platform was switched off is cancelled, not held: re-enabling
  // the module must not replay a backlog of stale events to the tenant's endpoints.
  if (!subscription || !subscription.isActive || !(await isModuleEnabledForTenant(row.tenantId, "DATA_PLATFORM"))) {
    await execute(`update "WebhookOutbox" set status = 'CANCELLED', "leaseExpiresAt" = null, "updatedAt" = $1 where id = $2`, [new Date().toISOString(), row.id]);
    return;
  }

  // Webhook throttling -- per-minute, so unlike the marketplace daily-delivery-limit precedent
  // (which cancels outright, since waiting doesn't help until the next day), this is transient:
  // re-queue for a short retry rather than failing or counting against the real retryCount/
  // MAX_ATTEMPTS budget, so a burst that trips the limit doesn't also burn through this
  // delivery's actual failure allowance.
  const throttle = await checkRateLimitWithAlert({
    key: `webhook:${subscription.id}`,
    limit: subscription.rateLimitPerMinute,
    windowSeconds: 60,
    tenantId: row.tenantId,
    category: "WEBHOOK",
    detail: `subscription ${subscription.id} (${subscription.url})`,
  });
  if (!throttle.allowed) {
    await execute(
      `update "WebhookOutbox" set status = 'PENDING', "nextRetryAt" = $1, "leaseExpiresAt" = null, "updatedAt" = $1 where id = $2`,
      [new Date(Date.now() + 60_000).toISOString(), row.id],
    );
    return "HOLD";
  }

  const timestamp = Math.floor(Date.now() / 1000).toString();
  const rawBody = buildSubscriptionWebhookBody(
    row.eventType,
    row.eventVersion,
    row.payload,
    isPhoneFormat(subscription.phoneFormat) ? subscription.phoneFormat : "E164",
    phonePayloadNeedsCountry(row.payload) ? await getTenantPhoneCountry(row.tenantId) : "IN",
  );

  let httpStatus: number | null = null;
  let responseBody: string | null = null;
  let errorMessage: string | null = null;
  try {
    // safeOutboundFetch re-checks the address immediately before every attempt (the host name may
    // resolve somewhere internal by the time a queued event is sent), connects only to the
    // checked address, never follows redirects and times out.
    const headers = subscriptionWebhookHeaders(row.eventType, timestamp, rawBody, subscription.secret ? readStoredSecret(subscription.secret, subscriptionSecretContext(row.tenantId, subscription.id)) ?? "" : null);
    const response = await safeOutboundFetch(subscription.url, { method: "POST", headers, body: rawBody }, { timeoutMs: REQUEST_TIMEOUT_MS, maxResponseBytes: 2048 });
    httpStatus = response.status;
    responseBody = response.text.slice(0, 2000);
    if (!response.ok) errorMessage = `HTTP ${response.status}`;
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : "Network error";
  }

  const now = new Date().toISOString();
  if (!errorMessage) {
    await execute(
      `update "WebhookOutbox" set status = 'DELIVERED', "httpStatus" = $1, "responseBody" = $2, "processedAt" = $3, "leaseExpiresAt" = null, "updatedAt" = $3, error = null where id = $4`,
      [httpStatus, responseBody, now, row.id],
    );
    return;
  }

  const nextRetryCount = row.retryCount + 1;
  if (nextRetryCount >= MAX_ATTEMPTS) {
    await execute(
      `update "WebhookOutbox" set status = 'FAILED', "retryCount" = $1, "httpStatus" = $2, "responseBody" = $3, error = $4, "leaseExpiresAt" = null, "updatedAt" = $5 where id = $6`,
      [nextRetryCount, httpStatus, responseBody, errorMessage, now, row.id],
    );
    const owner = await queryOne<{ id: string }>(`select id from "User" where "tenantId" = $1 order by "createdAt" asc limit 1`, [row.tenantId]);
    // Once a day per address, not once per event: an address that is down gets every event of the day.
    if (owner && !(await toldRecently({ userId: owner.id, type: "webhooks.deliveryFailed", key: "subscriptionId", id: subscription.id, hours: 24 }).catch(() => false))) {
      await createUserNotification({
        tenantId: row.tenantId,
        userId: owner.id,
        title: "Webhook delivery failing",
        message: `An event for ${subscription.url} couldn't be delivered after ${nextRetryCount} tries (last: ${errorMessage}) and won't be tried again. The webhook's delivery list shows this one and any others.`,
        data: { type: "webhooks.deliveryFailed", subscriptionId: subscription.id, eventType: row.eventType },
        category: "INTEGRATIONS",
      }).catch(() => undefined);
    }
    return notAnswering(httpStatus) ? "HOLD" : undefined;
  }

  await execute(
    `update "WebhookOutbox" set status = 'PENDING', "retryCount" = $1, "nextRetryAt" = $2, "httpStatus" = $3, "responseBody" = $4, error = $5, "leaseExpiresAt" = null, "updatedAt" = $6 where id = $7`,
    [nextRetryCount, new Date(Date.now() + backoffMs(nextRetryCount)).toISOString(), httpStatus, responseBody, errorMessage, now, row.id],
  );
  return notAnswering(httpStatus) ? "HOLD" : undefined;
}

type AutomationDeliveryRow = {
  id: string;
  tenantId: string;
  payload: unknown;
  retryCount: number;
  automationId: string | null;
  automationExecutionId: string | null;
  automationNodeId: string | null;
  targetUrl: string;
  httpMethod: string | null;
};

// One try of an automation's background webhook. 5 tries over about an hour
// (AUTOMATION_WEBHOOK_RETRY_MINUTES); each try is appended to "attemptLog". x-webhook-id is the
// row id, so it is the same on every retry, including one after a lost lease. A refused address
// fails at once. After the last try the run's history and the workspace admins are told.
async function deliverAutomationWebhook(row: AutomationDeliveryRow): Promise<DeliveryOutcome> {
  // The workspace switched Automations off since the run: cancelled, like its delayed steps.
  if (!(await isModuleEnabledForTenant(row.tenantId, "AUTOMATIONS"))) {
    await execute(`update "WebhookOutbox" set status = 'CANCELLED', "leaseExpiresAt" = null, "updatedAt" = $1 where id = $2`, [new Date().toISOString(), row.id]);
    return;
  }
  const attemptNumber = row.retryCount + 1;
  const method = webhookMethod({ method: row.httpMethod });
  const attempt = await callAutomationWebhook({
    url: row.targetUrl,
    method,
    body: method === "GET" ? null : JSON.stringify(row.payload ?? {}),
    deliveryId: row.id,
  });
  const entry = JSON.stringify({ attempt: attemptNumber, at: attempt.at, durationMs: attempt.durationMs, httpStatus: attempt.status, result: attempt.ok ? "DELIVERED" : attempt.code });
  const now = new Date().toISOString();
  if (attempt.ok) {
    await execute(
      `update "WebhookOutbox" set status = 'DELIVERED', "retryCount" = $1, "httpStatus" = $2, error = null,
         "attemptLog" = coalesce("attemptLog", '[]'::jsonb) || jsonb_build_array($3::jsonb), "processedAt" = $4, "leaseExpiresAt" = null, "updatedAt" = $4
       where id = $5`,
      [attemptNumber, attempt.status, entry, now, row.id],
    );
    return;
  }
  const code = attempt.code ?? "AUTOMATION_WEBHOOK_FAILED";
  if (attemptNumber < AUTOMATION_WEBHOOK_MAX_ATTEMPTS && code !== "AUTOMATION_WEBHOOK_UNSAFE_URL") {
    const nextRetryAt = new Date(Date.now() + AUTOMATION_WEBHOOK_RETRY_MINUTES[attemptNumber - 1] * 60_000).toISOString();
    await execute(
      `update "WebhookOutbox" set status = 'PENDING', "retryCount" = $1, "nextRetryAt" = $2, "httpStatus" = $3, error = $4,
         "attemptLog" = coalesce("attemptLog", '[]'::jsonb) || jsonb_build_array($5::jsonb), "leaseExpiresAt" = null, "updatedAt" = $6
       where id = $7`,
      [attemptNumber, nextRetryAt, attempt.status, code, entry, now, row.id],
    );
    return notAnswering(attempt.status) ? "HOLD" : undefined;
  }
  await execute(
    `update "WebhookOutbox" set status = 'FAILED', "retryCount" = $1, "httpStatus" = $2, error = $3,
       "attemptLog" = coalesce("attemptLog", '[]'::jsonb) || jsonb_build_array($4::jsonb), "processedAt" = $5, "leaseExpiresAt" = null, "updatedAt" = $5
     where id = $6`,
    [attemptNumber, attempt.status, code, entry, now, row.id],
  );
  await reportAutomationWebhookFailure(row, attemptNumber, code);
  return notAnswering(attempt.status) ? "HOLD" : undefined;
}

async function reportAutomationWebhookFailure(row: AutomationDeliveryRow, attempts: number, code: string) {
  // Run history: the run finished long ago, so its error is set (not its status).
  if (row.automationExecutionId) {
    await execute(
      `update "AutomationExecution" set error = coalesce(error, $1) where id = $2 and "tenantId" = $3`,
      [`AUTOMATION_WEBHOOK_DELIVERY_FAILED:${attempts}:${code}`, row.automationExecutionId, row.tenantId],
    );
  }
  const automation = row.automationId
    ? await queryOne<{ name: string }>(`select name from "AutomationV2" where id = $1 and "tenantId" = $2`, [row.automationId, row.tenantId])
    : null;
  // Workspace admins: Admin & Settings = Full.
  const admins = await query<{ id: string }>(
    `select u.id from "User" u join "Role" r on r.id = u."roleId"
      where u."tenantId" = $1 and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE' and ${TENANT_ADMIN_ROLE_SQL}`,
    [row.tenantId],
  );
  let host = row.targetUrl;
  try {
    host = new URL(row.targetUrl).host;
  } catch {
    // keep the address as typed
  }
  const message = `"${automation?.name ?? "An automation"}" couldn't send a webhook to ${host} after ${attempts} ${attempts === 1 ? "try" : "tries"}. ${describeAutomationRunError(code)} The automation's run history lists each try.`;
  for (const admin of admins) {
    // Once a day per automation: each run of it that fails is in its run history.
    if (row.automationId && await toldRecently({ userId: admin.id, type: "automations.webhookDeliveryFailed", key: "automationId", id: row.automationId, hours: 24 }).catch(() => false)) continue;
    await createUserNotification({
      tenantId: row.tenantId,
      userId: admin.id,
      title: "Automation webhook not delivered",
      message,
      data: { type: "automations.webhookDeliveryFailed", automationId: row.automationId, executionId: row.automationExecutionId, deliveryId: row.id },
      category: "INTEGRATIONS",
    }).catch(() => undefined);
  }
}

// F14 fix (WP10): how long a claim is honored before another drain tick is allowed to treat it
// as abandoned and reclaim it. Comfortably larger than REQUEST_TIMEOUT_MS (15s) plus the rest of
// deliverOne's own DB writes, so a healthy in-flight delivery is never reclaimed out from under
// itself -- only a worker that crashed/was killed between claim and its final status update
// leaves a row here long enough to be reclaimed.
const LEASE_DURATION_MS = 5 * 60 * 1000;

// Claims one due row (PENDING, or SENDING with an expired lease) and delivers it: an automation's
// background webhook (it has a targetUrl), a call outcome for the dialler, or a subscription delivery. Exported for the smoke test.
export async function processWebhookOutboxRow(id: string) {
  return (await claimAndDeliver(id)) !== null;
}

async function claimAndDeliver(id: string): Promise<DeliveryOutcome | null> {
  const claimTime = new Date().toISOString();
  const leaseExpiresAt = new Date(Date.now() + LEASE_DURATION_MS).toISOString();
  const claimed = await queryOneAsSystem<any>(
    `update "WebhookOutbox"
     set status = 'SENDING', "leaseExpiresAt" = $1, "updatedAt" = $2
     where id = $3
       and (status = 'PENDING' or (status = 'SENDING' and "leaseExpiresAt" is not null and "leaseExpiresAt" <= $2))
     returning id, "tenantId", "subscriptionId", "eventType", "eventVersion", payload, "retryCount",
               "automationId", "automationExecutionId", "automationNodeId", "targetUrl", "httpMethod"`,
    [leaseExpiresAt, claimTime, id],
  );
  if (!claimed) return null;
  // As the event's own workspace: the worker has no request to take it from.
  return runWithTenantContext({ tenantId: claimed.tenantId, userId: null, roleId: null }, (): Promise<DeliveryOutcome> =>
    claimed.eventType === TELEPHONY_DISPOSITION_EVENT ? deliverDispositionPush(claimed)
      : claimed.targetUrl ? deliverAutomationWebhook(claimed)
        : deliverOne(claimed));
}

// Worker-invoked recurring job: claims due rows (PENDING-and-due, OR SENDING-with-an-expired-
// lease) one at a time via an atomic claim so two overlapping worker ticks can't double-send the
// same delivery, then dispatches each in turn. The SENDING-with-expired-lease branch is the F14
// fix: previously a row claimed into SENDING had no expiry at all, so a worker crash between the
// claim and deliverOne's final status update left it stuck in SENDING forever with no recovery.
// WP07 (F04): BACKGROUND_JOB, disposition B -- worker-invoked recurring job with no ambient
// tenant context; discovers/claims due deliveries across every tenant at once.
export async function processWebhookOutbox(limit = 25) {
  return { processed: (await deliverDueWebhooks(limit, new Set())).processed };
}

async function deliverDueWebhooks(limit: number, hold: Set<string>, groupMs?: number) {
  const now = new Date().toISOString();
  const due = await queryAsSystem<{ id: string; address?: string }>(
    // Addresses take turns: an import of 50,000 leads, or an address that is down, doesn't hold up the others.
    `select due.id, due.address from (
       select w.id, w.at, w.address, row_number() over (partition by w.address order by w.at, w.id) as turn
       from (select o.id, o."tenantId", o.status, o."nextRetryAt", o."leaseExpiresAt", coalesce(o."nextRetryAt", o."createdAt") as at,
                    o."tenantId" || ':' || coalesce(o."subscriptionId"::text, o."targetUrl", o."eventType") as address from "WebhookOutbox" o where o.status in ('PENDING', 'SENDING')) w
       join "Tenant" t on t.id = w."tenantId" and t.status = 'ACTIVE'
       where ((w.status = 'PENDING' and (w."nextRetryAt" is null or w."nextRetryAt" <= $1))
          or (w.status = 'SENDING' and w."leaseExpiresAt" is not null and w."leaseExpiresAt" <= $1))
         and w.address <> all($3::text[])
     ) due
     order by due.turn, due.at, due.id limit $2`,
    [now, limit, [...hold]],
  );
  let processed = 0;
  const cut = await inGroups(due, (item) => item.address ?? item.id, WEBHOOK_ADDRESSES_AT_ONCE, async (item) => {
    const outcome = await claimAndDeliver(item.id);
    if (outcome !== null) processed += 1;
    if (outcome === "HOLD" && item.address) { hold.add(item.address); return "STOP"; }
  }, groupMs);
  return { processed, more: cut || due.length >= limit };
}

const WEBHOOK_ADDRESSES_AT_ONCE = 5;
let drainingWebhooks = false;
/** The worker's tick: delivers what is due until nothing is left or the time is up (it used to be 25 a minute, BE-6). */
export async function drainWebhookOutbox({ timeBudgetMs = 40_000, batch = 50 } = {}) {
  if (drainingWebhooks) return { processed: 0, busy: true };
  drainingWebhooks = true;
  try {
    const stopAt = Date.now() + timeBudgetMs;
    const hold = new Set<string>();
    let processed = 0;
    while (true) {
      const pass = await deliverDueWebhooks(batch, hold, GROUP_PASS_MS);
      processed += pass.processed;
      if (!pass.more || Date.now() >= stopAt) return { processed, busy: false };
    }
  } finally {
    drainingWebhooks = false;
  }
}

export async function listWebhookDeliveriesForSubscription(user: TenantUser, subscriptionId: string, limit = 50) {
  if (!user.tenantId) return [];
  await assertTenantModule(user, "DATA_PLATFORM");
  return query<any>(
    `select wo.id, wo."eventType", wo.status, wo."retryCount", wo."httpStatus", wo."responseBody", wo.error, wo."createdAt", wo."processedAt"
     from "WebhookOutbox" wo
     join "WebhookSubscription" ws on ws.id = wo."subscriptionId"
     where wo."subscriptionId" = $1 and ws."tenantId" = $2
     order by wo."createdAt" desc limit $3`,
    [subscriptionId, user.tenantId, Math.min(200, Math.max(1, limit))],
  );
}

// Test/payload-preview console: builds a synthetic sample event, signs and sends it for
// real against the endpoint (not a simulation), and returns both the exact request that was
// sent and the live response -- mirrors the inbound test-payload console's design for
// consistency across this settings page's two webhook directions. Deliberately NOT written
// to WebhookOutbox -- it's a one-off connectivity/signing check, not a real business event,
// and mixing it into delivery-log stats would misrepresent real endpoint health.
export async function sendTestWebhookDelivery(user: TenantUser, subscriptionId: string) {
  if (!user.tenantId) throw new Error("TENANT_REQUIRED");
  await assertTenantModule(user, "DATA_PLATFORM");
  const subscription = await queryOne<{ id: string; url: string; secret: string | null; events: string[] }>(
    `select id, url, secret, events from "WebhookSubscription" where id = $1 and "tenantId" = $2`,
    [subscriptionId, user.tenantId],
  );
  if (!subscription) throw new Error("WEBHOOK_SUBSCRIPTION_NOT_FOUND");

  const eventType = (subscription.events?.[0] as WebhookEventType) ?? "LEAD_CREATED";
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const rawBody = JSON.stringify({
    eventType,
    eventVersion: 1,
    data: { id: "test-record-id", name: "Test Record", message: "This is a test delivery from the CRM webhook console." },
  });
  const headers = subscriptionWebhookHeaders(eventType, timestamp, rawBody, subscription.secret ? readStoredSecret(subscription.secret, subscriptionSecretContext(user.tenantId, subscription.id)) ?? "" : null);

  try {
    // This console echoes the response body back to the caller, so it must never be a way to read
    // an internal address: safeOutboundFetch refuses one and pins the connection to what it checked.
    const response = await safeOutboundFetch(subscription.url, { method: "POST", headers, body: rawBody }, { timeoutMs: REQUEST_TIMEOUT_MS, maxResponseBytes: 2048 });
    const responseBody = response.text.slice(0, 2000);
    return { request: { url: subscription.url, headers, body: rawBody }, httpStatus: response.status, responseBody, error: response.ok ? null : `HTTP ${response.status}` };
  } catch (error) {
    return { request: { url: subscription.url, headers, body: rawBody }, httpStatus: null, responseBody: null, error: error instanceof Error ? error.message : "Network error" };
  }
}
