import { getTenantTimeZone, zonedWallClockParts } from "@/lib/server/date-format";
import { phoneKey } from "@/lib/phone";
import { getPhoneInputCountry } from "@/lib/server/phone";
import { assertModuleEnabled, assertTenantModule } from "@/lib/server/module-entitlements";
import { randomUUID, createHmac, timingSafeEqual } from "crypto";
import { query, queryOne, execute } from "@/lib/db/query";
import { createAuditLog, createActivityForTenant, ensureSystemActivityType } from "@/lib/server/crm";
import { applyActivitySystemChange } from "@/lib/repositories/activities-postgres";
import { telephonySource } from "@/lib/change-source";
import { ANSWERED_CALL_STATUSES as ANSWERED_STATUSES, MISSED_CALL_STATUSES as MISSED_STATUSES, FAILED_CALL_STATUSES as FAILED_STATUSES, TERMINAL_CALL_STATUSES as TERMINAL_STATUSES } from "@/lib/telephony-call-status";
import { runAutomationsForEvent } from "@/lib/repositories/automations-postgres";
import { isPhoneOptedOut, isPhoneSuppressed } from "@/lib/server/communications";
import { withTransaction } from "@/lib/db/transaction";
import { phoneChannelBlockedByFlag } from "@/lib/server/contact-flags";
import { getInboundCallerContextForTenant, scopeInboundCallerContext } from "@/lib/server/inbound-caller-context";
import { createUserNotification } from "@/lib/server/notifications";
import { queueTelephonyCall } from "@/lib/server/call-queues";
import { externalPopupUrl, providerDisplayName, resolveInboundPopupRecipients } from "@/lib/server/telephony-routing";
import { resealStoredSecretOrNull, sealSecret } from "@/lib/server/secret-encryption";
import { openStoredSecretOrNull, telephonySecretContext } from "@/lib/server/telephony-secrets";

type TenantUser = {
  id: string;
  tenantId: string | null;
  role?: { permissions?: any } | string | null;
};

const REPLAY_WINDOW_SECONDS = 5 * 60;
const ROTATION_GRACE_MS = 24 * 60 * 60 * 1000;

async function getTelephonySetting(tenantId: string) {
  return queryOne<{ id: string; config: any; isActive: boolean }>(
    `select id, config, "isActive" from "IntegrationSetting" where type = 'TELEPHONY' and "tenantId" = $1 limit 1`,
    [tenantId],
  );
}

function parseTimeOfDay(value: unknown, fallback: string) {
  const [hoursRaw, minutesRaw] = String(value || fallback).split(":");
  return { hours: Math.max(0, Math.min(23, Number(hoursRaw || 0))), minutes: Math.max(0, Math.min(59, Number(minutesRaw || 0))) };
}

// Quiet hours are the workspace's local hours (India: 21:00-09:00 IST), not the server's clock
// (UTC in the container). Used before every click-to-call, call-campaign and voice-bot dial.
// A workspace that never set them gets 21:00-09:00.
export const DEFAULT_CALLING_QUIET_HOURS_ENABLED = true;

export function isWithinQuietHours(now: Date, quietHours: { enabled?: boolean; start?: string; end?: string } | undefined, timeZone: string) {
  if (!(quietHours?.enabled ?? DEFAULT_CALLING_QUIET_HOURS_ENABLED)) return false;
  const start = parseTimeOfDay(quietHours?.start, "21:00");
  const end = parseTimeOfDay(quietHours?.end, "09:00");
  const parts = zonedWallClockParts(now, timeZone);
  const minutesNow = parts.hour * 60 + parts.minute;
  const startMinutes = start.hours * 60 + start.minutes;
  const endMinutes = end.hours * 60 + end.minutes;
  const crossesMidnight = startMinutes > endMinutes;
  return crossesMidnight ? minutesNow >= startMinutes || minutesNow < endMinutes : minutesNow >= startMinutes && minutesNow < endMinutes;
}

// Recording retention: computed once, at the moment a recording URL is captured, from the
// tenant's configured "recordingRetentionDays" (Telephony settings) -- not recomputed on every
// read, so changing the retention policy later doesn't retroactively change the expiry of
// recordings already captured under the old policy. No config value (or 0/negative) means
// "keep indefinitely," matching this app's existing precedent of treating an absent numeric
// config as "no limit" rather than defaulting to some arbitrary finite window.
function computeRecordingExpiresAt(config: any, hasRecording: boolean, referenceIso: string) {
  if (!hasRecording) return null;
  const days = Number(config?.recordingRetentionDays);
  if (!Number.isFinite(days) || days <= 0) return null;
  return new Date(new Date(referenceIso).getTime() + days * 24 * 60 * 60 * 1000).toISOString();
}

export type TelephonyComplianceResult = { allowed: true } | { allowed: false; reason: "SUPPRESSED" | "OPTED_OUT" | "DO_NOT_CALL" | "QUIET_HOURS" };

// Outbound-only by design: DND/consent/quiet-hours are about calls a tenant places, not calls
// a tenant receives -- there's no sense in which an *inbound* call could be "suppressed" by
// this app. Checked immediately before dialing in buildClickToCallPayloadForTenant, not
// inside recordTelephonyCallEvent (which also serves the inbound webhook path).
export async function checkTelephonyComplianceForCall(
  tenantId: string,
  phoneNumber: string,
  context: { entityType?: "LEAD" | "OPPORTUNITY"; entityId?: string | null } = {},
  now: Date = new Date(),
): Promise<TelephonyComplianceResult> {
  if (await isPhoneSuppressed(tenantId, phoneNumber)) return { allowed: false, reason: "SUPPRESSED" };
  if (await isPhoneOptedOut(tenantId, context.entityType, context.entityId)) return { allowed: false, reason: "OPTED_OUT" };
  // Owner decision 14 Dec 2026: the lead's Do not Call flag (an opportunity reads its linked lead; with no
  // record, any lead with this number), alongside the phone do-not-call list above. One tenant-scoped read.
  if (await withTransaction({ id: "", tenantId }, tx => phoneChannelBlockedByFlag(tx, tenantId, "doNotCall", {
    entity: context.entityType && context.entityId ? { entityType: context.entityType, entityId: context.entityId } : null, phone: phoneNumber,
  }))) return { allowed: false, reason: "DO_NOT_CALL" };
  const setting = await getTelephonySetting(tenantId);
  const quietHours = setting?.config?.callingQuietHours;
  if ((quietHours?.enabled ?? DEFAULT_CALLING_QUIET_HOURS_ENABLED) && isWithinQuietHours(now, quietHours, await getTenantTimeZone(tenantId))) {
    return { allowed: false, reason: "QUIET_HOURS" };
  }
  return { allowed: true };
}

// Same per-tenant HMAC + rotation-grace-window scheme built for the inbound-lead webhook
// earlier this session (src/lib/server/inbound-webhooks.ts) -- applied here to close the
// identical class of gap (one global secret shared by every tenant) found in this module's
// audit pass.
export async function rotateTelephonyWebhookSecret(user: TenantUser) {
  if (!user.tenantId) throw new Error("TENANT_REQUIRED");
  await assertTenantModule(user, "TELEPHONY");
  const setting = await getTelephonySetting(user.tenantId);
  if (!setting) throw new Error("TELEPHONY_NOT_CONFIGURED");
  const now = new Date();
  // Both secrets are stored encrypted; the new one is returned in clear once, for the admin to
  // paste into the provider. A legacy plain-text current secret is encrypted as it moves to "previous".
  const newSecret = randomUUID().replace(/-/g, "");
  const existingSecret = typeof setting.config?.webhookSecret === "string" && setting.config.webhookSecret ? setting.config.webhookSecret : null;
  // G5: the outgoing secret is opened and re-sealed under the current key, never copied as ciphertext.
  const ctx = telephonySecretContext("telephony.webhook_secret", user.tenantId, setting.id);
  // Review fix M4: only the signing-secret fields are written (jsonb merge below), so a rotation never
  // copies the row's other ciphertexts (Plivo token, connector key, headers) back over a rewrap.
  const nextConfig = {
    webhookSecret: sealSecret(newSecret, ctx),
    previousWebhookSecret: existingSecret ? resealStoredSecretOrNull(existingSecret, ctx) : null,
    previousWebhookSecretExpiresAt: existingSecret ? new Date(now.getTime() + ROTATION_GRACE_MS).toISOString() : null,
    // G5 Q4: the settings screen shows when the secret last changed, never the secret itself.
    webhookSecretChangedAt: now.toISOString(),
  };
  const updated = await queryOne<{ id: string; config: any }>(
    `update "IntegrationSetting" set config = coalesce(config, '{}'::jsonb) || $1::jsonb, "updatedAt" = $2 where id = $3 returning id, config`,
    [nextConfig, now.toISOString(), setting.id],
  );
  if (!updated) throw new Error("TELEPHONY_WEBHOOK_ROTATE_FAILED");
  await createAuditLog(user, "UPDATE", "TELEPHONY_WEBHOOK_SECRET", setting.id, null, null, { action: "rotate" });
  return { settingId: setting.id, webhookSecret: newSecret, hasPreviousSecret: !!existingSecret, previousWebhookSecretExpiresAt: nextConfig.previousWebhookSecretExpiresAt, webhookSecretChangedAt: nextConfig.webhookSecretChangedAt };
}

function hmacHex(secret: string, payload: string) {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

function safeEqualHex(a: string, b: string) {
  const bufferA = Buffer.from(a, "hex");
  const bufferB = Buffer.from(b, "hex");
  if (bufferA.length !== bufferB.length) return false;
  return timingSafeEqual(bufferA, bufferB);
}

export type TelephonyWebhookAuthResult =
  | { ok: true; mode: "hmac" }
  | { ok: false; reason: "MISSING_SIGNATURE" | "STALE_TIMESTAMP" | "INVALID_SIGNATURE" | "NOT_CONFIGURED" };

export async function verifyTelephonyWebhookRequest(
  tenantId: string,
  rawBody: string,
  headers: { signature?: string | null; timestamp?: string | null },
): Promise<TelephonyWebhookAuthResult> {
  // Only the workspace's own signed requests; the old server-wide shared secret is no longer
  // accepted (round-2 plan S1).
  if (!headers.signature || !headers.timestamp) return { ok: false, reason: "MISSING_SIGNATURE" };
  const timestampSeconds = Number(headers.timestamp);
  if (!Number.isFinite(timestampSeconds)) return { ok: false, reason: "STALE_TIMESTAMP" };
  if (Math.abs(Date.now() / 1000 - timestampSeconds) > REPLAY_WINDOW_SECONDS) return { ok: false, reason: "STALE_TIMESTAMP" };

  const setting = await getTelephonySetting(tenantId);
  const ctx = telephonySecretContext("telephony.webhook_secret", tenantId, setting?.id);
  const currentSecret = openStoredSecretOrNull(setting?.config?.webhookSecret, ctx);
  if (!currentSecret) return { ok: false, reason: "NOT_CONFIGURED" };

  const signedPayload = `${headers.timestamp}.${rawBody}`;
  if (safeEqualHex(hmacHex(currentSecret, signedPayload), headers.signature)) return { ok: true, mode: "hmac" };

  const previousSecret = openStoredSecretOrNull(setting?.config?.previousWebhookSecret, ctx);
  const previousExpiresAt = setting?.config?.previousWebhookSecretExpiresAt ? new Date(setting.config.previousWebhookSecretExpiresAt).getTime() : 0;
  if (previousSecret && previousExpiresAt > Date.now() && safeEqualHex(hmacHex(previousSecret, signedPayload), headers.signature)) {
    return { ok: true, mode: "hmac" };
  }
  return { ok: false, reason: "INVALID_SIGNATURE" };
}

// Reuses the existing automation engine (runAutomationsForEvent, the exact same trigger
// dispatcher LEAD_CREATED/OPPORTUNITY_CREATED/STAGE_CHANGED already fire through) rather than
// building a parallel call-specific automation system -- a tenant that already has automation
// rules configured for "create a task"/"send an email"/"notify the owner" can point one at
// these new triggers with zero new engine work. Only fires against a call's linked Lead or
// Opportunity (never the call log record itself, which has no automation actions that make
// sense against it) -- a call with neither linked is a no-op, nothing to automate against.
async function fireCallOutcomeAutomations(actor: TenantUser, callLog: Record<string, unknown>, status: string) {
  const entityType = callLog.leadId ? "LEAD" : callLog.opportunityId ? "OPPORTUNITY" : null;
  const entityId = callLog.leadId ? String(callLog.leadId) : callLog.opportunityId ? String(callLog.opportunityId) : null;
  if (!entityType || !entityId) return;

  const eventTypes: string[] = [];
  if (ANSWERED_STATUSES.has(status)) eventTypes.push("CALL_ANSWERED", "CALL_COMPLETED");
  else if (MISSED_STATUSES.has(status)) eventTypes.push("CALL_MISSED");
  else if (FAILED_STATUSES.has(status)) eventTypes.push("CALL_FAILED");
  if (callLog.recordingUrl) eventTypes.push("RECORDING_AVAILABLE");

  for (const eventType of eventTypes) {
    await runAutomationsForEvent(actor, eventType, entityType, entityId, callLog).catch(() => undefined);
  }
}

// Handles everything a genuinely NEW inbound call needs beyond the base log row: the popup
// notification (a Notification row carrying the matched caller context, picked up by the
// existing SSE pipe in src/providers/notification-provider.tsx and rendered by
// InboundCallPopupProvider -- the default toast is suppressed specifically for this type) and
// queue routing. Both reuse the SAME caller-context lookup rather than fetching it twice.
// Never called for a status update on an already-logged call (e.g. ringing -> answered) --
// that would re-pop and re-queue the same call.
async function handleNewInboundCall(actor: TenantUser, tenantId: string, config: any, callLog: Record<string, unknown>, status: string) {
  if (callLog.direction !== "INBOUND") return;
  const phoneNumber = callLog.fromNumber ? String(callLog.fromNumber) : null;
  if (!phoneNumber) return;

  const context = await getInboundCallerContextForTenant({ id: actor.id, tenantId }, phoneNumber);

  if (config?.enableAgentPopup !== false) {
    // A failure while choosing recipients must not skip the queue routing below.
    try {
      const settings: Record<string, unknown> = config ?? {};
      const leadId = callLog.leadId ? String(callLog.leadId) : null;
      const routedUserId = (callLog.metadata as { routedUserId?: unknown } | null | undefined)?.routedUserId;
      const recipients = await resolveInboundPopupRecipients(tenantId, settings, {
        agentUserId: routedUserId ? String(routedUserId) : null,
        leadId,
        toNumber: callLog.toNumber ? String(callLog.toNumber) : null,
      });
      const popup = {
        hideClose: !!config?.hideAgentPopupClose,
        externalUrl: externalPopupUrl(settings, { callLogId: String(callLog.id), fromNumber: phoneNumber, leadId }),
        providerName: providerDisplayName(settings),
      };
      const { getActingUserById } = await import("@/lib/server/acting-user");
      for (const userId of recipients.userIds) {
        // TR-I2: each recipient sees only the records they could open (record scope + field masking).
        const viewer = await getActingUserById(userId).catch(() => null);
        if (!viewer || viewer.tenantId !== tenantId) continue;
        const visible = await scopeInboundCallerContext(viewer as any, context).catch(() => null);
        if (!visible) continue;
        const shownLead = visible.leadMatches[0];
        // Hidden phone numbers: no number in the message or the provider panel link for this viewer.
        const shownNumber = visible.numberHidden ? "Hidden number" : phoneNumber;
        const viewerPopup = visible.numberHidden ? { ...popup, externalUrl: externalPopupUrl(settings, { callLogId: String(callLog.id), fromNumber: "", leadId }) } : popup;
        await createUserNotification({
          tenantId,
          userId,
          title: "Incoming call",
          message: shownLead ? `${shownLead.name} · ${shownNumber}` : shownNumber,
          data: { type: "INBOUND_CALL", callLogId: callLog.id, context: visible, popup: viewerPopup, routedBy: recipients.reason },
          category: "CALLS",
        }).catch(() => undefined);
      }
    } catch {
      // The call is still logged and queued.
    }
  }

  // Queue routing: only for calls that actually need triage -- a call already matched to a
  // real Lead/Opportunity is being worked directly by whichever agent answered it, not sitting
  // in a queue. Requires a tenant-configured default team (`defaultCallQueueTeamId`); with none
  // configured, this is a deliberate no-op rather than guessing a destination.
  const defaultQueueTeamId = config?.defaultCallQueueTeamId ? String(config.defaultCallQueueTeamId) : null;
  if (!defaultQueueTeamId) return;

  const hasRecordMatch = !!callLog.leadId || !!callLog.opportunityId;
  let queueType: "MISSED_CALLBACK" | "PARTNER" | "INBOUND" | null = null;
  if (MISSED_STATUSES.has(status)) queueType = "MISSED_CALLBACK";
  else if (!hasRecordMatch) queueType = context.partnerMatches.length > 0 ? "PARTNER" : "INBOUND";

  if (queueType) {
    await queueTelephonyCall(tenantId, String(callLog.id), { teamId: defaultQueueTeamId, queueType }).catch(() => undefined);
  }
}

async function queueMissedInboundCall(tenantId: string, config: any, callLog: Record<string, unknown>) {
  const defaultQueueTeamId = config?.defaultCallQueueTeamId ? String(config.defaultCallQueueTeamId) : null;
  if (!defaultQueueTeamId) return;
  // An unknown caller was queued as INBOUND when the call arrived; nobody has picked it up, so it
  // becomes a callback to make.
  await execute(
    `update "TelephonyCallLog" set "queueType" = 'MISSED_CALLBACK' where id = $1 and "tenantId" = $2 and "queueType" = 'INBOUND' and "claimedBy" is null`,
    [String(callLog.id), tenantId],
  );
  await queueTelephonyCall(tenantId, String(callLog.id), { teamId: defaultQueueTeamId, queueType: "MISSED_CALLBACK" });
}

// Whoever waits for a first call is followed by it, and a missed call can start one (docs/crm/FIRST_CONTACT_PLAN.md).
async function tellFirstCalls(tenantId: string, callLog: any, wasOver: boolean) {
  const [{ firstCallHeard }, { missedCallCame }] = await Promise.all([import("@/lib/server/first-call/calls"), import("@/lib/server/first-call/start")]);
  await firstCallHeard(tenantId, callLog, wasOver);
  if (!wasOver && callLog.direction === "INBOUND" && MISSED_STATUSES.has(callLog.status) && !callLog.metadata?.voiceBotCallId) await missedCallCame(tenantId, callLog);
}

// A recording usually arrives after the call has ended (Plivo sends it once the file is ready),
// so the RECORDING_AVAILABLE automation is fired when it is stored rather than with the outcome.
export async function fireRecordingAvailableAutomation(tenantId: string, callLogId: string) {
  await assertModuleEnabled(tenantId, "TELEPHONY");
  const callLog = await queryOne<Record<string, unknown>>(
    `select id, provider, "callId", direction, "fromNumber", "toNumber", status, duration, "recordingUrl", "agentId", "leadId", "opportunityId", "activityId", metadata, "startedAt", "endedAt"
     from "TelephonyCallLog" where id = $1 and "tenantId" = $2`,
    [callLogId, tenantId],
  );
  if (!callLog?.recordingUrl) return;
  const entityType = callLog.leadId ? "LEAD" : callLog.opportunityId ? "OPPORTUNITY" : null;
  const entityId = callLog.leadId ? String(callLog.leadId) : callLog.opportunityId ? String(callLog.opportunityId) : null;
  if (!entityType || !entityId) return;
  const setting = await getTelephonySetting(tenantId);
  // The call's agent is a CRM user already (22 Dec 2026); the provider-agent lookup is for raw keys.
  const agentUser = callLog.agentId ? await queryOne<{ id: string; tenantId: string }>(`select id, "tenantId" from "User" where id::text = $1 and "tenantId" = $2`, [String(callLog.agentId), tenantId]) : null;
  const actor = agentUser ?? (await resolveCallEventActor(tenantId, setting?.config, { agentId: callLog.agentId })).user;
  if (actor) await runAutomationsForEvent(actor, "RECORDING_AVAILABLE", entityType, entityId, callLog).catch(() => undefined);
}

// Who an unauthenticated provider event runs as. `known` is true only for a mapped agent: the oldest
// user is a placeholder author (records need a real user), never the call's agent (22 Dec 2026).
async function resolveCallEventActor(tenantId: string, config: any, input: Record<string, unknown>): Promise<{ user: { id: string; tenantId: string } | null; known: boolean }> {
  const mappings = Array.isArray(config?.userAgentMappings) ? config.userAgentMappings : [];
  const agentKey = input.agentId != null ? String(input.agentId) : input.agent != null ? String(input.agent) : null;
  if (agentKey) {
    const mapped = mappings.find((entry: any) => entry && String(entry.agentId ?? entry.extension ?? "") === agentKey);
    if (mapped?.userId) {
      const mappedUser = await queryOne<{ id: string; tenantId: string }>(
        `select id, "tenantId" from "User" where id = $1 and "tenantId" = $2 limit 1`,
        [String(mapped.userId), tenantId],
      );
      if (mappedUser) return { user: mappedUser, known: true };
    }
  }
  // Fallback, unchanged from before this pass: no real "system actor" concept exists in this
  // codebase (AuditLog.userId has a real FK to User, so a synthetic id would fail) -- the
  // oldest tenant user is a placeholder attribution, not a correct one. Documented, not fixed
  // here, since introducing a real per-tenant system-user concept is a larger, separate change.
  const placeholder = await queryOne<{ id: string; tenantId: string }>(
    `select id, "tenantId" from "User" where "tenantId" = $1 order by "createdAt" asc limit 1`,
    [tenantId],
  );
  return { user: placeholder, known: false };
}

// Idempotent against provider retries: a second event for the same (tenantId, provider,
// callId) updates the existing row (status/duration/endedAt/recordingUrl) instead of
// inserting a duplicate, and only creates/updates the linked Activity on a genuine new row
// or a transition into a terminal status -- an intermediate "ringing"->"answered" update for
// an already-logged call does not spam a second Activity.
// INT-10: providers repeat updates and send several at the same moment. What was read beforehand only
// says what to try; the update that moves the call into a final status (its `where` says "not over yet")
// is the one that does the outcome steps, and a call that is over is never taken back.
// `actorOverride` is for authenticated call sites (e.g. click-to-call) that already know
// exactly who's placing the call -- skips the agent-mapping/oldest-tenant-user inference
// entirely, which only exists to attribute events from the unauthenticated provider webhook.
export async function recordTelephonyCallEvent(tenantId: string, input: Record<string, unknown>, actorOverride?: TenantUser, retried = false): Promise<any> {
  await assertModuleEnabled(tenantId, "TELEPHONY");
  const setting = await getTelephonySetting(tenantId);
  input = { ...input };
  for (const key of ["fromNumber", "toNumber"]) {
    if (typeof input[key] === "string" && input[key]) input[key] = phoneKey(input[key], await getPhoneInputCountry(tenantId, input[key])) ?? input[key];
  }
  const resolvedActor = actorOverride ? { user: actorOverride, known: true } : await resolveCallEventActor(tenantId, setting?.config, input);
  const actor = resolvedActor.user as TenantUser | null;
  if (!actor) throw new Error("NO_TENANT_USER");
  // The call's agent: the given one, else a known actor (the person placing a click-to-call, a mapped
  // agent). Never the placeholder author: an unknown agent stays empty (22 Dec 2026, UNext review).
  const agentForNewRow = input.agentId ? String(input.agentId) : resolvedActor.known ? actor.id : null;


  const provider = input.provider ? String(input.provider) : "manual";
  const providerLabel = provider === "custom" ? String(setting?.config?.customProviderName || "Phone system") : provider;
  const callId = input.callId ? String(input.callId) : randomUUID();
  const requestedStatus = input.status ? String(input.status) : "completed";
  const now = new Date().toISOString();
  const providerCallIdValue = input.providerCallId ? String(input.providerCallId).slice(0, 200) : null;

  const existing = await queryOne<{ id: string; status: string; activityId: string | null; startedAt: string; recordingUrl: string | null; duration: number | null; endedAt: string | null; leadId: string | null; opportunityId: string | null; agentId: string | null; direction: string; fromNumber: string | null; toNumber: string | null; metadata: Record<string, unknown> }>(
    `select id, status, "activityId", "startedAt", "recordingUrl", duration, "endedAt", "leadId", "opportunityId", "agentId", direction, "fromNumber", "toNumber", metadata from "TelephonyCallLog" where "tenantId" = $1 and provider = $2 and "callId" = $3 limit 1`,
    [tenantId, provider, callId],
  );
  // When the call's attribution is known (agentSource: the dialler named the agent, or the lead-owner
  // fallback), its activity belongs to that agent: the newly attributed one, else the one already on the call.
  const attributionKnown = !!((input.metadata as any)?.agentSource || existing?.metadata?.agentSource);
  const attributedAgent = attributionKnown ? (input.agentId ? String(input.agentId) : existing?.agentId ?? null) : null;

  let activityId: string | null = existing?.activityId ?? null;
  // A new row's Activity is created after the row itself (below), and only by the callback that
  // claims it, so two callbacks for the same call arriving together can't both create one.
  // A voice bot's call gets the bot's own activity once the call is summarised (voice bot wave E),
  // not a generic Call activity.
  const isVoiceBotCall = !!((input.metadata as any)?.voiceBotCallId || existing?.metadata?.voiceBotCallId);
  const syncCallActivity = async (callLogId: string, status: string) => {
    if (!isVoiceBotCall && (input.leadId || input.opportunityId || existing?.leadId || existing?.opportunityId)) {
      const notes = [
        input.direction || existing?.direction ? `Direction: ${input.direction ?? existing?.direction}` : null,
        `Provider call ID: ${callId}`,
        input.fromNumber || existing?.fromNumber ? `From: ${input.fromNumber ?? existing?.fromNumber}` : null,
        input.toNumber || existing?.toNumber ? `To: ${input.toNumber ?? existing?.toNumber}` : null,
        input.agentId || existing?.agentId ? `Agent ID: ${input.agentId ?? existing?.agentId}` : null,
        input.startedAt || existing?.startedAt ? `Started: ${input.startedAt ?? existing?.startedAt}` : null,
        input.endedAt || existing?.endedAt ? `Ended: ${input.endedAt ?? existing?.endedAt}` : null,
        input.duration || existing?.duration ? `Duration: ${input.duration ?? existing?.duration}s` : null,
        (input.metadata as any)?.hangupCause || existing?.metadata?.hangupCause ? `Hangup cause: ${(input.metadata as any)?.hangupCause ?? existing?.metadata?.hangupCause}` : null,
        (input.metadata as any)?.hangupSource || existing?.metadata?.hangupSource ? `Hangup source: ${(input.metadata as any)?.hangupSource ?? existing?.metadata?.hangupSource}` : null,
        (input.metadata as any)?.dialBLegUuid || existing?.metadata?.dialBLegUuid ? `Plivo dial leg: ${(input.metadata as any)?.dialBLegUuid ?? existing?.metadata?.dialBLegUuid}` : null,
        input.recordingUrl || existing?.recordingUrl ? `Recording available in CRM${(input.metadata as any)?.recordingId ?? existing?.metadata?.recordingId ? ` (Plivo ID: ${(input.metadata as any)?.recordingId ?? existing?.metadata?.recordingId})` : ""}` : null,
      ].filter(Boolean).join("\n");
      if (activityId) {
        const change = {
          tenantId,
          activityId,
          patch: { outcome: status === "completed" ? "SUCCESS" : status, notes, ...(attributedAgent ? { createdBy: attributedAgent } : {}) },
          source: telephonySource(providerLabel, "update", callId),
        };
        if (TERMINAL_STATUSES.has(status)) await applyActivitySystemChange(change);
        // An update from before the end: if the call has ended meanwhile, the one that ended it writes the
        // activity. The call can't end between this look and the write.
        else await withTransaction({ id: actor.id, tenantId }, async (tx) => {
          const call = await queryOne<{ status: string }>(`select status from "TelephonyCallLog" where id = $1 and "tenantId" = $2 for share`, [callLogId, tenantId], tx);
          if (!call || !TERMINAL_STATUSES.has(call.status)) await applyActivitySystemChange(change, tx);
        });
      } else {
        const claimed = await queryOne<{ id: string }>(
          `update "TelephonyCallLog" set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('activityClaimedAt', now())
           where id = $1 and "tenantId" = $2 and "activityId" is null and not (coalesce(metadata, '{}'::jsonb) ? 'activityClaimedAt') returning id`,
          [callLogId, tenantId],
        );
        if (!claimed) return;
        const activity = await createActivityForTenant({ ...actor, changeSource: telephonySource(providerLabel, "create", callId) }, {
          typeId: await ensureSystemActivityType(actor, "CALL"),
          leadId: input.leadId ?? existing?.leadId,
          opportunityId: input.opportunityId ?? existing?.opportunityId,
          outcome: status === "completed" ? "SUCCESS" : status,
          notes,
          // Click-to-call has decided that this person may call this record; a first call or a campaign may give
          // them a lead they can't open.
        }, { system: true, linksChecked: true });
        activityId = activity.id;
        const call = await queryOne<{ status: string }>(`update "TelephonyCallLog" set "activityId" = $1 where id = $2 and "tenantId" = $3 returning status`, [activityId, callLogId, tenantId]);
        // It ended while this was being made, before there was an activity to write the outcome on.
        if (call && TERMINAL_STATUSES.has(call.status) && !TERMINAL_STATUSES.has(status)) {
          await applyActivitySystemChange({ tenantId, activityId: activity.id, patch: { outcome: call.status === "completed" ? "SUCCESS" : call.status }, source: telephonySource(providerLabel, "update", callId) });
        }
      }
    }
  };

  if (existing) {
    const updatedHasRecording = !!input.recordingUrl;
    const updatedRecordingExpiresAt = computeRecordingExpiresAt(setting?.config, updatedHasRecording, existing.startedAt);
    // A call that is over keeps its status: always when the update isn't final itself, and for Plivo also
    // when it is (the two legs report at once; the first outcome counts, and so does its reason).
    const keeps = `(provider <> 'manual' and status = any($16::text[]) and (provider = 'plivo' or not ($1 = any($16::text[]))))`;
    const save = (only: string) => queryOne<any>(
      `update "TelephonyCallLog"
       set status = case when ${keeps} then status else $1 end, duration = coalesce($2, duration), "recordingUrl" = coalesce($3, "recordingUrl"), "activityId" = coalesce("activityId", $4), "endedAt" = coalesce($5, "endedAt"), metadata = coalesce(metadata, '{}'::jsonb) || case when ${keeps} and status <> $1 then $6::jsonb - 'outcomeReason' else $6::jsonb end, "recordingExpiresAt" = coalesce($7, "recordingExpiresAt"),
           "leadId" = coalesce($9, "leadId"), "opportunityId" = coalesce($10, "opportunityId"), "agentId" = coalesce($11, "agentId"), "fromNumber" = coalesce($12, "fromNumber"), "toNumber" = coalesce($13, "toNumber"), "providerCallId" = coalesce("providerCallId", $14), "ringSeconds" = coalesce($15, "ringSeconds")
       where id = $8 and "tenantId" = $17 ${only}
       returning id, provider, "callId", direction, "fromNumber", "toNumber", status, duration,
                 "recordingUrl", "agentId", "leadId", "opportunityId", "activityId", metadata,
                 "startedAt", "endedAt", "createdAt", "recordingExpiresAt", transcript, "providerCallId", "ringSeconds"`,
      [
        requestedStatus,
        input.duration == null ? null : Number(input.duration),
        input.recordingUrl ? String(input.recordingUrl) : null,
        activityId,
        input.endedAt ? String(input.endedAt) : null,
        input.metadata ?? {},
        updatedRecordingExpiresAt,
        existing.id,
        input.leadId ? String(input.leadId) : null,
        input.opportunityId ? String(input.opportunityId) : null,
        input.agentId ? String(input.agentId) : null,
        input.fromNumber ? String(input.fromNumber) : null,
        input.toNumber ? String(input.toNumber) : null,
        providerCallIdValue,
        input.ringSeconds == null ? null : Number(input.ringSeconds),
        [...TERMINAL_STATUSES],
        tenantId,
      ],
    );
    const wasTerminalAlready = TERMINAL_STATUSES.has(existing.status);
    // This update ended the call: only one of several can.
    let updated = TERMINAL_STATUSES.has(requestedStatus) && !wasTerminalAlready ? await save(`and not (status = any($16::text[]))`) : null;
    const endedNow = !!updated;
    // This update named the call's lead or opportunity when it had none: for a call that is over its steps start now, once.
    let linkedNow = false;
    if (!updated && existing.leadId === null && existing.opportunityId === null && (input.leadId || input.opportunityId)) {
      updated = await save(`and "leadId" is null and "opportunityId" is null`);
      linkedNow = !!updated;
    }
    updated ??= await save("");
    const status = String(updated?.status ?? requestedStatus);
    const isTerminalNow = TERMINAL_STATUSES.has(status);
    const wasOver = wasTerminalAlready || (isTerminalNow && !endedNow);

    activityId = updated?.activityId ?? activityId;
    // The call is over in the table already and a repeat won't come this way again, so a fault in its activity
    // doesn't keep the other steps from running; the provider is told of it after them.
    let activityFault: unknown = null;
    if (endedNow || provider === "plivo") {
      try { await syncCallActivity(existing.id, status); } catch (error) { activityFault = error ?? new Error("CALL_ACTIVITY_FAILED"); }
    }
    if (updated && activityId) updated = { ...updated, activityId };
    await createAuditLog(actor, "UPDATE", "TELEPHONY_CALL_LOG", existing.id, null, updated, { status }).catch(() => undefined);
    if (isTerminalNow && (endedNow || linkedNow)) await fireCallOutcomeAutomations(actor, updated, status);
    // An inbound call that rang first and was missed afterwards (Plivo reports the outcome after
    // the first callback) goes to the missed-callback queue on that transition too.
    if (endedNow && existing.direction === "INBOUND" && MISSED_STATUSES.has(status)) {
      await queueMissedInboundCall(tenantId, setting?.config, updated).catch(() => undefined);
    }
    await tellFirstCalls(tenantId, updated, wasOver);
    if (activityFault) throw activityFault;
    return { ...updated, deduped: true };
  }

  const status = requestedStatus;
  const newStartedAt = input.startedAt ? String(input.startedAt) : now;
  const newRecordingExpiresAt = computeRecordingExpiresAt(setting?.config, !!input.recordingUrl, newStartedAt);
  const inserted = await queryOne<any>(
    `insert into "TelephonyCallLog" (
       id, "tenantId", provider, "callId", direction, "fromNumber", "toNumber", status, duration,
       "recordingUrl", "agentId", "leadId", "opportunityId", "activityId", metadata, "startedAt", "endedAt", "createdAt", "recordingExpiresAt", "providerCallId", "ringSeconds"
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
     on conflict ("tenantId", provider, "callId") do nothing
     returning id, provider, "callId", direction, "fromNumber", "toNumber", status, duration,
               "recordingUrl", "agentId", "leadId", "opportunityId", "activityId", metadata,
               "startedAt", "endedAt", "createdAt", "recordingExpiresAt", transcript, "providerCallId", "ringSeconds"`,
    [
      randomUUID(),
      tenantId,
      provider,
      callId,
      input.direction ? String(input.direction) : "OUTBOUND",
      input.fromNumber ? String(input.fromNumber) : null,
      input.toNumber ? String(input.toNumber) : null,
      status,
      input.duration == null ? null : Number(input.duration),
      input.recordingUrl ? String(input.recordingUrl) : null,
      agentForNewRow,
      input.leadId ? String(input.leadId) : null,
      input.opportunityId ? String(input.opportunityId) : null,
      null,
      input.metadata ?? {},
      newStartedAt,
      input.endedAt ? String(input.endedAt) : null,
      now,
      newRecordingExpiresAt,
      providerCallIdValue,
      input.ringSeconds == null ? null : Number(input.ringSeconds),
    ],
  );
  if (!inserted) {
    // Another callback for this call logged it a moment ago: apply this one as an update.
    if (!retried) return recordTelephonyCallEvent(tenantId, input, actorOverride, true);
    throw new Error("TELEPHONY_CALL_LOG_CREATE_FAILED");
  }
  await syncCallActivity(inserted.id, status);
  const created = activityId ? { ...inserted, activityId } : inserted;
  await createAuditLog(actor, "CREATE", "TELEPHONY_CALL_LOG", created.id, null, created, null).catch(() => undefined);
  if (TERMINAL_STATUSES.has(status)) await fireCallOutcomeAutomations(actor, created, status);
  await handleNewInboundCall(actor, tenantId, setting?.config, created, status).catch(() => undefined);
  await tellFirstCalls(tenantId, created, false);
  return { ...created, deduped: false };
}

export async function listTelephonyWebhookEventsForTenant(user: TenantUser, limit = 50) {
  if (!user.tenantId) return [];
  await assertTenantModule(user, "TELEPHONY");
  return query<any>(
    `select id, provider, "callId", status, "fromNumber", "toNumber", duration, "activityId", "createdAt"
     from "TelephonyCallLog"
     where "tenantId" = $1
     order by "createdAt" desc
     limit $2`,
    [user.tenantId, Math.min(200, Math.max(1, limit))],
  );
}
