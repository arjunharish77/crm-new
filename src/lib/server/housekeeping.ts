import { executeAsSystem, queryAsSystem } from "@/lib/db/query";
import { reportWarning } from "@/lib/server/error-reporting";
import { logEvent } from "@/lib/server/logger";

// Round-2 plan B14: tables that only ever grew. Each rule removes rows that no screen or
// process needs any more, at most `limit` rows per table per run, so a backlog is cleared over
// a few runs without long locks. Recurring job "housekeeping.run" (scripts/worker.ts).
//
// Kept on purpose: sessions for 90 days after they end (login history shows them), impersonation
// sessions until reviewed and a year old, webhook and app deliveries for 30 days (the delivery
// history screens) and failed ones for 90.
export const HOUSEKEEPING_RULES: ReadonlyArray<{ table: string; where: string; label: string }> = [
  { table: "UserSession", label: "ended sessions", where: `"isImpersonation" = false and coalesce("revokedAt", "expiresAt") < now() - interval '90 days'` },
  { table: "UserSession", label: "reviewed impersonation sessions", where: `"isImpersonation" = true and "reviewedAt" is not null and coalesce("revokedAt", "expiresAt") < now() - interval '365 days'` },
  { table: "PasswordResetToken", label: "used or expired reset links", where: `coalesce("usedAt", "expiresAt") < now() - interval '7 days'` },
  { table: "TrustedDevice", label: "expired trusted devices", where: `"expiresAt" < now() - interval '7 days'` },
  // The browser asks for an answer again for ten minutes at most, and it can hold a copy of a record: it goes the next day.
  { table: "RequestIdempotencyKey", label: "answers kept for a second press", where: `source ~ '^(route|call|form):' and "createdAt" < now() - interval '1 day'` },
  { table: "RequestIdempotencyKey", label: "idempotency keys", where: `"createdAt" < now() - interval '30 days'` },
  { table: "JobDeadLetter", label: "failed background jobs", where: `"failedAt" < now() - interval '90 days'` },
  { table: "WebhookOutbox", label: "delivered webhooks", where: `status in ('DELIVERED', 'CANCELLED') and "updatedAt" < now() - interval '30 days'` },
  { table: "WebhookOutbox", label: "failed webhooks", where: `status = 'FAILED' and "updatedAt" < now() - interval '90 days'` },
  { table: "TenantAppDelivery", label: "delivered app events", where: `status in ('DELIVERED', 'CANCELLED') and "updatedAt" < now() - interval '30 days'` },
  { table: "TenantAppDelivery", label: "failed app events", where: `status = 'FAILED' and "updatedAt" < now() - interval '90 days'` },
  // Queued automation events, once run (each run is in AutomationExecution).
  { table: "AutomationEventBacklog", label: "processed automation events", where: `status = 'DONE' and "processedAt" < now() - interval '7 days'` },
  { table: "TelephonyWebhookNonce", label: "used Plivo callback nonces", where: `"createdAt" < now() - interval '2 days'` },
  // Who owned a record and which status it had, for counting targets (0216). A closed week or month keeps its result.
  { table: "RecordHistory", label: "record history", where: `at < now() - interval '400 days'` },
  // What was sent to the CRM and made no lead (refused, failed, a test): what was sent is kept for a while to look into.
  { table: "CaptureEvent", label: "captures that made no lead", where: `"leadId" is null and status <> 'WAITING' and "createdAt" < now() - interval '90 days'` },
  // What Meta and Google were told, as long as the history it was found in ("RecordHistory"): then nothing is found twice.
  { table: "FirstCall", label: "ended first calls", where: `"endedAt" < now() - interval '400 days'` },
  { table: "AdResult", label: "results told to the ads", where: `"createdAt" < now() - interval '400 days'` },
  // Codes of forms and portal enquiries: over, or used and no longer good for an entry ("BookingCode" goes in booking/sweep.ts).
  { table: "VisitorCode", label: "codes of visitors", where: `"expiresAt" < now() - interval '1 hour'` },
  // What an admin decided about messages and calls above the daily number, or nobody did (ATK-03): the lead shows it half a year.
  { table: "HeldContact", label: "decided messages and calls of public entries", where: `"state" <> 'WAITING' and "decidedAt" < now() - interval '180 days'` },
  // Their waiting steps, when the lead was deleted in the meantime: past the time in which somebody could have released them.
  { table: "AutomationQueue", label: "steps that waited for a deleted lead", where: `status = 'HELD' and record->'__entryHold'->>'held' = 'true' and "createdAt" < now() - interval '7 days' and not exists (select 1 from "HeldContact" h where h."tenantId" = "AutomationQueue"."tenantId" and h."state" = 'WAITING' and (h."queueId" = "AutomationQueue".id or h."payload" -> 'with' @> jsonb_build_array(jsonb_build_object('queueId', "AutomationQueue".id))))` },
  // How far visitors got in a form: no name or address in it (ATK-05). The drop-off report can look back half a year.
  { table: "FormProgressEvent", label: "steps of form visits", where: `"createdAt" < now() - interval '180 days'` },
  // Voice bot test calls (wave C) are for checking a bot while building it; a month is plenty.
  { table: "VoiceBotSession", label: "voice bot test calls", where: `kind = 'TEST' and "createdAt" < now() - interval '30 days'` },
];

// Voice bot conversations (wave C): unclaimed tokens expire, and a conversation the bot service
// never reported on is closed as failed.
export const VOICE_BOT_SESSION_CLOSING = [
  `update "VoiceBotSession" set status = 'EXPIRED', "updatedAt" = now() where status = 'PENDING' and "expiresAt" < now()`,
  `update "VoiceBotSession" set status = 'FAILED', error = 'The bot service never reported how this conversation ended.', "endedAt" = now(), "updatedAt" = now()
   where status = 'ACTIVE' and "claimedAt" < now() - interval '45 minutes'`,
];

// An import that failed, was rejected or was cancelled keeps its counts, errors and row report, but not
// the rows of the file: names, phones and emails (owner, 28 Dec 2026). Today they go at once (crm.ts);
// this takes the older ones, and those the queue itself gave up on (scripts/worker.ts).
export const ENDED_IMPORT_ROWS = `update "ImportJob" set rows = null
   where id in (select id from "ImportJob" where status in ('FAILED', 'REJECTED', 'CANCELLED') and rows is not null and "updatedAt" < now() - interval '14 days' order by "updatedAt" limit $1)
     and status in ('FAILED', 'REJECTED', 'CANCELLED')`;

// How many messages and calls public entries set off on a day (no id column: one row per workspace, day and kind).
export const OLD_ENTRY_COUNTS = `delete from "PublicEntryCount" where ctid in (select ctid from "PublicEntryCount" where "day" < current_date - 90 limit $1)`;

/** Approved, invoiced and paid payouts whose total isn't the sum of their entries, per workspace: there should be none (INT-04). */
export const payoutsNotAddingUp = () => queryAsSystem<{ tenantId: string; payouts: number }>(
  `select p."tenantId", count(*)::int as payouts from "Payout" p
    where p.status <> 'DRAFT' and p."totalCommissionAmount" <> (
      select coalesce(sum(case when l."entryType" = 'CORRECTION_DEBIT' then -l."commissionAmount" else l."commissionAmount" end), 0)
        from "PayoutEntry" e join "CommissionLedger" l on l.id = e."ledgerEntryId" where e."payoutId" = p.id)
    group by p."tenantId"`,
);

export async function runHousekeeping(limit = 5000) {
  const removed: Record<string, number> = {};
  for (const statement of VOICE_BOT_SESSION_CLOSING) await executeAsSystem(statement, []);
  for (const rule of HOUSEKEEPING_RULES) {
    const count = await executeAsSystem(
      `delete from "${rule.table}" where id in (select id from "${rule.table}" where ${rule.where} limit $1)`,
      [limit],
    );
    removed[`${rule.table}: ${rule.label}`] = count;
  }
  removed["ImportJob: rows of ended imports"] = await executeAsSystem(ENDED_IMPORT_ROWS, [limit]);
  removed["PublicEntryCount: old days"] = await executeAsSystem(OLD_ENTRY_COUNTS, [limit]);
  for (const { tenantId, payouts } of await payoutsNotAddingUp()) {
    logEvent("warn", "PAYOUTS_NOT_ADDING_UP", { tenantId, payouts });
    reportWarning("A payout's total isn't the sum of its entries", `payouts-not-adding-up:${tenantId}`, { tenantId, payouts });
  }
  return removed;
}
