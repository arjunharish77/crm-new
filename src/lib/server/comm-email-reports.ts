import { withTransaction, type TransactionClient } from "@/lib/db/transaction";
import { csvQuotedCell } from "@/lib/csv-safe";
import {
  EMAIL_REPORT_DATASETS,
  EMAIL_REPORT_METRIC_VERSION,
  NOT_APPLICABLE,
  emailReportDays,
  emailReportWindow,
  isEmailReportKey,
  parseEmailReportGroupBy,
  ratePercent,
  type EmailMessageDimension,
  type EmailReportDataset,
  type EmailReportKey,
} from "@/lib/communication-reports/datasets";
import { entryPointLabel } from "@/lib/communication-timeline/events";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { fieldPermissionMap } from "@/lib/server/field-permissions";
import { recordAccessLevel } from "@/lib/server/record-scope";
import { buildLeadWhere } from "@/lib/repositories/leads-postgres";
import { findPriceVersion, getIncludedQuotaStatus, loadCreditAccount } from "@/lib/server/comm-credits";
import { getAvailableCreditsNow } from "@/lib/server/comm-credit-admin";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { isTenantAdminPermissions } from "@/lib/tenant-admin";

// Communications P2 WP-M (P2_PLAN §7.9; spec §16; D10 basic, T23 basic, T01 report permissions): the
// server half of the basic tenant email report datasets (registry: src/lib/communication-reports/datasets.ts).
//
// - Access: the route sits under /api/reports, so requireCurrentUser already enforces the role's
//   Reports module level. On top of that, these are workspace-wide aggregates: WORKSPACE datasets need a
//   Tenant Admin or a user whose role sees all records; ADMIN datasets (credits, suppressions) need a
//   Tenant Admin, like the WP-I credit view and the WP-H suppression list. Partners never.
// - Scope: the workspace always comes from the session. Every statement filters on it and runs in
//   withTransaction (app.tenant_id set; the restricted login under ENFORCE_TENANT_RLS), so a forged id
//   can't widen anything.
// - Output: counts, rates and stable codes only. Never a recipient address, a subject, a body, or the
//   legacy free-text error (it can quote an address): reasons are stable codes or UNCLASSIFIED.
// - Live reads over the projection (no rollups yet; P3 WP-3L adds hourly/daily rollups). The window is
//   bounded (366 days) and every result says when it was read and what the latest change was.

export type EmailReportUser = {
  id: string;
  tenantId: string | null;
  roleId?: string | null;
  teamId?: string | null;
  role?: { permissions?: unknown } | string | null;
  permissionTemplates?: unknown[] | null;
  isTenantAdmin?: boolean | null;
  isPlatformAdmin?: boolean | null;
  isPartner?: boolean | null;
};

export class EmailReportError extends Error {
  constructor(readonly code: "FORBIDDEN" | "TENANT_REQUIRED" | "NOT_FOUND") {
    super(code);
    this.name = "EmailReportError";
  }
}

export type EmailReportResult = {
  reportKey: EmailReportKey;
  label: string;
  metricVersion: string;
  generatedAt: string;
  timeZone: string;
  window: { from: string; to: string; clamped: boolean };
  groupBy: EmailMessageDimension | null;
  freshness: { source: "LIVE"; readAt: string; latestMessageChangeAt: string | null; latestProviderEventAt: string | null };
  definitions: Readonly<Record<string, string>>;
  notes: string[];
  rows: Array<Record<string, unknown>>;
  summary?: Array<{ label: string; value: string | number | null }>;
};

function isAdmin(user: EmailReportUser) {
  const permissions = user.role && typeof user.role === "object" ? (user.role as { permissions?: unknown }).permissions : null;
  return user.isTenantAdmin === true || user.isPlatformAdmin === true || isTenantAdminPermissions(permissions);
}

/** T01: who may read which dataset (pure; exported for the tests). */
export function canReadEmailReport(user: EmailReportUser, dataset: EmailReportDataset): boolean {
  if (!user?.tenantId || user.isPartner) return false;
  const permissions = user.role && typeof user.role === "object" ? (user.role as { permissions?: { isPartnerRole?: unknown } }).permissions : null;
  if (permissions?.isPartnerRole) return false;
  if (isAdmin(user)) return true;
  return dataset.access === "WORKSPACE" && recordAccessLevel(user as Parameters<typeof recordAccessLevel>[0]) === "ALL";
}

const iso = (value: unknown) => (value ? new Date(value as string).toISOString() : null);
const n = (value: unknown) => Number(value ?? 0);

// ---------------------------------------------------------------------------------------------
// Message dimensions (a keyed registry: P3 WP-3L adds campaign / run / variant here)
// ---------------------------------------------------------------------------------------------
const CODE = `'^[A-Z][A-Z0-9_]{0,63}$'`;
const DIMENSION_SQL: Readonly<Record<EmailMessageDimension, { key: string; label: string }>> = {
  status: { key: `o.status`, label: `o.status` },
  category: { key: `coalesce(o.category, 'UNCLASSIFIED')`, label: `coalesce(o.category, 'UNCLASSIFIED')` },
  sender: {
    key: `coalesce(o."senderIdentityId", '')`,
    label: `coalesce(case when s.id is null then null when coalesce(s.name, '') = '' then s.address else s.name || ' <' || s.address || '>' end, 'No sender recorded')`,
  },
  domain: {
    key: `coalesce(o."sendingDomainId", case when o.dispatcher = 'LEGACY' then 'LEGACY' else '' end)`,
    label: `coalesce(d."displayDomain", case when o.dispatcher = 'LEGACY' then 'Own connector (no domain recorded)' else 'No domain recorded' end)`,
  },
  day: { key: `to_char(o."createdAt" at time zone $2, 'YYYY-MM-DD')`, label: `to_char(o."createdAt" at time zone $2, 'YYYY-MM-DD')` },
  route: { key: `o.dispatcher`, label: `case o.dispatcher when 'COMM_SERVICE' then 'Unnatify email' else 'Own connector (legacy)' end` },
  entryPoint: { key: `coalesce(o."entryPoint", 'LEGACY')`, label: `coalesce(o."entryPoint", 'LEGACY')` },
  // Only stable codes: the legacy route stores free text in "error" (it can quote an address).
  reason: {
    key: `case when o.error is null then 'NONE' when o.error ~ ${CODE} then o.error else 'UNCLASSIFIED' end`,
    label: `case when o.error is null then 'NONE' when o.error ~ ${CODE} then o.error else 'UNCLASSIFIED' end`,
  },
};

const ENTRY_LABELS: Record<string, string> = { LEGACY: "Own connector (legacy)" };
function dimensionLabel(dimension: EmailMessageDimension, label: string): string {
  if (dimension === "entryPoint") return ENTRY_LABELS[label] ?? entryPointLabel(label) ?? label;
  return label;
}

// Emails of the workspace created in the window ($1 tenant, $2 time zone, $3 from day, $4 to day,
// inclusive). Amazon SES simulator test messages never count (spec §7/§10).
const WINDOW_JOINS = `from "CommunicationOutbox" o
  left join "SenderIdentity" s on s."tenantId" = o."tenantId" and s.id = o."senderIdentityId"
  left join "CommunicationDomain" d on d."tenantId" = o."tenantId" and d.id = o."sendingDomainId"`;
const WINDOW_WHERE = `where o."tenantId" = $1 and o.channel = 'EMAIL'
   and o."createdAt" >= ($3::date)::timestamp at time zone $2
   and o."createdAt" < ($4::date + 1)::timestamp at time zone $2
   and position('simulator.amazonses.com' in lower(o.recipient)) = 0`;
const WINDOW_FROM = `${WINDOW_JOINS}\n ${WINDOW_WHERE}`;

type Window = { from: string; to: string; clamped: boolean };

async function resolveWindow(tx: TransactionClient, timeZone: string, params: URLSearchParams): Promise<Window> {
  const today = String((await tx.query<{ today: string }>(`select to_char(now() at time zone $1, 'YYYY-MM-DD') as today`, [timeZone])).rows[0]?.today);
  return emailReportWindow({ from: params.get("from"), to: params.get("to") }, today);
}

function withTotal<T extends Record<string, unknown>>(rows: T[], total: T): T[] {
  return [total, ...rows];
}

function zeroFillDays<T extends { key: string }>(rows: T[], window: Window, empty: (day: string) => T): T[] {
  const byDay = new Map(rows.map(row => [row.key, row]));
  return emailReportDays(window).map(day => byDay.get(day) ?? empty(day));
}

// ---------------------------------------------------------------------------------------------
// email_messages
// ---------------------------------------------------------------------------------------------
const MESSAGE_METRICS = `count(*)::int as total,
  count(*) filter (where o.status in ('QUEUED', 'SENDING'))::int as queued,
  count(*) filter (where o.status = 'SENT')::int as accepted,
  count(*) filter (where o.status = 'UNKNOWN_ACCEPTANCE')::int as "unknownAcceptance",
  count(*) filter (where o.status = 'FAILED')::int as failed,
  count(*) filter (where o.status in ('SUPPRESSED', 'CANCELLED'))::int as blocked,
  count(*) filter (where o.status = 'EXPIRED')::int as expired,
  count(*) filter (where o."needsManualDecision")::int as "needsManualDecision",
  max(o."updatedAt") as "latestChange"`;

type MessageRow = { key: string; label: string; total: number; queued: number; accepted: number; unknownAcceptance: number; failed: number; blocked: number; expired: number; needsManualDecision: number };

function messageRow(raw: Record<string, unknown>, dimension: EmailMessageDimension | null): MessageRow {
  return {
    label: dimension ? dimensionLabel(dimension, String(raw.label ?? "")) : "All emails in the period",
    total: n(raw.total), queued: n(raw.queued), accepted: n(raw.accepted), unknownAcceptance: n(raw.unknownAcceptance),
    failed: n(raw.failed), blocked: n(raw.blocked), expired: n(raw.expired), needsManualDecision: n(raw.needsManualDecision),
    key: dimension ? String(raw.key ?? "") : "__TOTAL__",
  } as MessageRow;
}

async function messagesReport(tx: TransactionClient, tenantId: string, timeZone: string, window: Window, groupBy: EmailMessageDimension) {
  const dim = DIMENSION_SQL[groupBy];
  const args = [tenantId, timeZone, window.from, window.to];
  const totals = (await tx.query(`select ${MESSAGE_METRICS} ${WINDOW_FROM}`, args)).rows[0] ?? {};
  const grouped = (await tx.query(
    `select ${dim.key} as key, ${dim.label} as label, ${MESSAGE_METRICS} ${WINDOW_FROM} group by 1, 2 order by ${groupBy === "day" ? "1 asc" : "3 desc, 1 asc"} limit 500`, args)).rows;
  let rows = grouped.map(row => messageRow(row, groupBy));
  if (groupBy === "day") rows = zeroFillDays(rows, window, day => ({ label: day, total: 0, queued: 0, accepted: 0, unknownAcceptance: 0, failed: 0, blocked: 0, expired: 0, needsManualDecision: 0, key: day }));
  return { rows: withTotal(rows, messageRow(totals, null)), latestChange: iso(totals.latestChange) };
}

// ---------------------------------------------------------------------------------------------
// email_delivery
// ---------------------------------------------------------------------------------------------
// The send cohort: Unnatify email (COMM_SERVICE) messages created in the window and accepted (SENT).
// Outcomes come from the message history (CommunicationMessageEvent, simulator rows excluded), with the
// projected delivery state as a fallback for delivery and complaints.
const DELIVERY_FROM = `${WINDOW_JOINS}
  left join lateral (
    select bool_or(e."eventType" = 'DELIVERY') as delivered,
           bool_or(e."eventType" = 'BOUNCE' and e."bounceType" = 'PERMANENT') as hard,
           bool_or(e."eventType" = 'BOUNCE' and e."bounceType" <> 'PERMANENT') as soft,
           bool_or(e."eventType" = 'COMPLAINT') as complained,
           bool_or(e."eventType" in ('REJECT', 'RENDERING_FAILURE')) as rejected,
           max(e."recordedAt") as "latestEvent"
      from "CommunicationMessageEvent" e
     where e."tenantId" = o."tenantId" and e."outboxId" = o.id and e.source = 'PROVIDER' and not e."isSimulator"
       and o.dispatcher = 'COMM_SERVICE' and o.status = 'SENT'
  ) ev on true
 ${WINDOW_WHERE}`;

const SES = `o.dispatcher = 'COMM_SERVICE' and o.status = 'SENT'`;
const DELIVERED = `(coalesce(ev.delivered, false) or o."deliveryState" in ('DELIVERED', 'COMPLAINED'))`;
const DELIVERY_METRICS = `count(*) filter (where ${SES})::int as accepted,
  count(*) filter (where ${SES} and ${DELIVERED})::int as delivered,
  count(*) filter (where ${SES} and coalesce(o."deliveryState", 'NONE') in ('NONE', 'DELAYED') and not ${DELIVERED}
                     and not coalesce(ev.hard, false) and not coalesce(ev.soft, false) and not coalesce(ev.rejected, false))::int as pending,
  count(*) filter (where ${SES} and coalesce(ev.hard, false))::int as "hardBounced",
  count(*) filter (where ${SES} and coalesce(ev.soft, false) and not coalesce(ev.hard, false))::int as "softBounced",
  count(*) filter (where ${SES} and (coalesce(ev.complained, false) or o."deliveryState" = 'COMPLAINED'))::int as complained,
  count(*) filter (where ${SES} and (coalesce(ev.rejected, false) or o."deliveryState" = 'REJECTED'))::int as rejected,
  count(*) filter (where o.dispatcher = 'LEGACY' and o.status = 'SENT')::int as "legacySent",
  max(ev."latestEvent") as "latestEvent",
  max(o."updatedAt") as "latestChange"`;

function deliveryRow(raw: Record<string, unknown>, dimension: EmailMessageDimension | null) {
  const accepted = n(raw.accepted);
  const legacySent = n(raw.legacySent);
  return {
    label: dimension ? dimensionLabel(dimension, String(raw.label ?? "")) : "All emails in the period",
    accepted,
    delivered: n(raw.delivered),
    deliveryRatePct: ratePercent(n(raw.delivered), accepted),
    hardBounced: n(raw.hardBounced),
    bounceRatePct: ratePercent(n(raw.hardBounced), accepted),
    complained: n(raw.complained),
    complaintRatePct: ratePercent(n(raw.complained), accepted),
    pending: n(raw.pending),
    softBounced: n(raw.softBounced),
    rejected: n(raw.rejected),
    legacySent,
    // Unsupported, not zero: the legacy route has no provider delivery events (spec §16).
    legacyDeliveryRatePct: legacySent > 0 ? NOT_APPLICABLE : null,
    key: dimension ? String(raw.key ?? "") : "__TOTAL__",
  };
}

async function deliveryReport(tx: TransactionClient, tenantId: string, timeZone: string, window: Window, groupBy: EmailMessageDimension) {
  const dim = DIMENSION_SQL[groupBy];
  const args = [tenantId, timeZone, window.from, window.to];
  const totals = (await tx.query(`select ${DELIVERY_METRICS} ${DELIVERY_FROM}`, args)).rows[0] ?? {};
  const grouped = (await tx.query(
    `select ${dim.key} as key, ${dim.label} as label, ${DELIVERY_METRICS} ${DELIVERY_FROM} group by 1, 2 order by ${groupBy === "day" ? "1 asc" : "3 desc, 1 asc"} limit 500`, args)).rows;
  let rows = grouped.map(row => deliveryRow(row, groupBy));
  if (groupBy === "day") rows = zeroFillDays(rows, window, day => deliveryRow({ key: day, label: day }, groupBy));
  return { rows: withTotal(rows, deliveryRow(totals, null)), latestChange: iso(totals.latestChange), latestEvent: iso(totals.latestEvent) };
}

// ---------------------------------------------------------------------------------------------
// email_credits
// ---------------------------------------------------------------------------------------------
async function creditsReport(tx: TransactionClient, tenantId: string, timeZone: string, window: Window) {
  const account = await loadCreditAccount(tx, tenantId);
  if (!account) {
    return { rows: [] as Array<Record<string, unknown>>, summary: [{ label: "Email credits", value: "Not set up for this workspace" }], latestChange: null, configured: false };
  }
  const now = (await tx.query<{ now: Date }>("select now() as now")).rows[0].now;
  const raw = (await tx.query(
    `select to_char(e."createdAt" at time zone $2, 'YYYY-MM-DD') as key,
            coalesce(sum(e.credits) filter (where e."entryType" = 'RESERVE'), 0)::bigint as reserved,
            coalesce(sum(e.credits) filter (where e."entryType" = 'CAPTURE'), 0)::bigint as used,
            coalesce(sum(e.credits) filter (where e."entryType" = 'RELEASE'), 0)::bigint as released,
            coalesce(sum(e.credits) filter (where e."entryType" = 'GRANT'), 0)::bigint as granted,
            coalesce(sum(e.credits) filter (where e."entryType" = 'EXPIRE'), 0)::bigint as expired,
            coalesce(sum(e.credits) filter (where e."entryType" = 'ADJUST'), 0)::bigint as adjusted,
            max(e."createdAt") as "latestChange"
       from "CommunicationCreditEntry" e
      where e."tenantId" = $1
        and e."createdAt" >= ($3::date)::timestamp at time zone $2
        and e."createdAt" < ($4::date + 1)::timestamp at time zone $2
      group by 1 order by 1`, [tenantId, timeZone, window.from, window.to])).rows;
  const row = (r: Record<string, unknown>, label: string, key: string) => ({
    label, used: n(r.used), reserved: n(r.reserved), released: n(r.released), granted: n(r.granted), expired: n(r.expired), adjusted: n(r.adjusted), key,
  });
  const days = zeroFillDays(raw.map(r => row(r, String(r.key), String(r.key))), window, day => row({}, day, day));
  const total = days.reduce((sum, d) => ({ ...sum, used: sum.used + d.used, reserved: sum.reserved + d.reserved, released: sum.released + d.released, granted: sum.granted + d.granted, expired: sum.expired + d.expired, adjusted: sum.adjusted + d.adjusted }),
    row({}, "All days in the period", "__TOTAL__"));
  const included = await getIncludedQuotaStatus(tx, tenantId, now);
  const price = await findPriceVersion(tx, tenantId, account.currency, now);
  const prepaid = (await tx.query<{ n: string }>(
    `select coalesce(sum("grantedCredits" - "reservedCredits" - "capturedCredits" - "expiredCredits"), 0)::text as n
       from "CommunicationCreditBucket" where "tenantId" = $1 and kind = 'PREPAID' and ("expiresAt" is null or "expiresAt" > $2)`, [tenantId, now])).rows[0]?.n ?? "0";
  const held = (await tx.query<{ n: number }>(`select count(*)::int as n from "CommunicationCreditReservation" where "tenantId" = $1 and state = 'HELD'`, [tenantId])).rows[0]?.n ?? 0;
  const availableNow = await getAvailableCreditsNow(tx, tenantId);
  const latest = raw.reduce<string | null>((acc, r) => { const at = iso(r.latestChange); return at && (!acc || at > acc) ? at : acc; }, null);
  return {
    rows: [total, ...days] as Array<Record<string, unknown>>,
    summary: [
      { label: "Available now", value: availableNow },
      { label: "Used in the period", value: total.used },
      { label: `Included this month (${included.period})`, value: `${Math.max(0, included.remaining)} of ${included.granted} left` },
      { label: "Prepaid available", value: Math.max(0, Number(prepaid)) },
      { label: "Postpaid", value: account.postpaidEnabled ? `Up to ${account.postpaidCapCredits} a month` : "Not available" },
      { label: "Waiting for provider confirmation", value: held },
      { label: "Price", value: price ? "Set" : "Not set: sending isn't available yet" },
    ],
    latestChange: latest,
    configured: true,
  };
}

// ---------------------------------------------------------------------------------------------
// email_suppressions
// ---------------------------------------------------------------------------------------------
async function columnExists(tx: TransactionClient, table: string, column: string) {
  return (await tx.query<{ ok: boolean }>(
    `select exists (select 1 from pg_attribute where attrelid = to_regclass($1) and attname = $2 and not attisdropped) as ok`, [`public."${table}"`, column])).rows[0]?.ok === true;
}

const SUPPRESSION_REASONS: Array<[string, string]> = [["HARD_BOUNCE", "Hard bounce"], ["COMPLAINT", "Spam complaint"], ["UNSUBSCRIBE", "Unsubscribed"], ["MANUAL", "Added by an admin"]];
const FLAG_SOURCES: Record<string, string> = {
  USER: "Changed by a user", BULK: "Bulk update", UNSUBSCRIBE: "Unsubscribe link", UNSUBSCRIBE_UNDO: "Unsubscribe undone", HARD_BOUNCE: "Hard bounce",
  COMPLAINT: "Spam complaint", SUPPRESSED_ADDRESS: "Suppressed address", LEGACY_LINK: "Old unsubscribe link", LEGACY_ADMIN: "Old suppression list", MIGRATION: "Moved from earlier opt-outs",
};

async function suppressionsReport(tx: TransactionClient, user: EmailReportUser, tenantId: string, timeZone: string, window: Window) {
  const args = [tenantId, timeZone, window.from, window.to];
  const inWindow = (column: string) => `${column} >= ($3::date)::timestamp at time zone $2 and ${column} < ($4::date + 1)::timestamp at time zone $2`;
  const rows: Array<Record<string, unknown>> = [];
  const notes: string[] = [];
  const suppression = (await tx.query<{ reason: string; active: number; added: number; removed: number; latest: Date | null }>(
    `select reason,
            count(*) filter (where "revokedAt" is null and ("expiresAt" is null or "expiresAt" > now()))::int as active,
            count(*) filter (where ${inWindow(`"createdAt"`)})::int as added,
            count(*) filter (where "revokedAt" is not null and ${inWindow(`"revokedAt"`)})::int as removed,
            greatest(max("createdAt"), max("revokedAt")) as latest
       from "CommunicationSuppressionEntry" where "tenantId" = $1 and channel = 'EMAIL' group by reason`, args)).rows;
  let latest: string | null = null;
  const track = (value: unknown) => { const at = iso(value); if (at && (!latest || at > latest)) latest = at; };
  for (const [reason, label] of SUPPRESSION_REASONS) {
    const r = suppression.find(row => row.reason === reason);
    track(r?.latest);
    rows.push({ group: "Suppression list", label, active: n(r?.active), addedInPeriod: n(r?.added), removedInPeriod: n(r?.removed), key: `SUPPRESSION:${reason}` });
  }
  const legacy = (await tx.query<{ active: number; added: number }>(
    `select count(*) filter (where "expiresAt" is null or "expiresAt" > now())::int as active,
            count(*) filter (where ("createdAt" at time zone 'UTC') >= ($3::date)::timestamp at time zone $2 and ("createdAt" at time zone 'UTC') < ($4::date + 1)::timestamp at time zone $2)::int as added
       from "CommunicationSuppression" where "tenantId" = $1 and channel = 'EMAIL'`, args)).rows[0];
  // The legacy list keeps no removal history: removals are unsupported (N/A), not zero.
  rows.push({ group: "Older suppression list", label: "Own-connector suppressions", active: n(legacy?.active), addedInPeriod: n(legacy?.added), removedInPeriod: NOT_APPLICABLE, key: "LEGACY_SUPPRESSION:EMAIL" });

  const hasFlag = await columnExists(tx, "Lead", "doNotEmail");
  const hidden = fieldPermissionMap(user as never, "leads", null)?.doNotEmail === "hidden";
  if (!hasFlag || hidden) {
    rows.push({ group: "Do not Email", label: "Leads marked Do not Email", active: NOT_APPLICABLE, addedInPeriod: NOT_APPLICABLE, removedInPeriod: NOT_APPLICABLE, key: "DO_NOT_EMAIL:LEADS" });
    notes.push(hidden ? "Do not Email counts are N/A: your field permissions hide that field." : "Do not Email counts are N/A: the Do not Email field isn't available in this workspace yet.");
  } else {
    // The leads this user may see (record scope, merges excluded), not deleted.
    const scope = buildLeadWhere(user as never, null);
    const flagged = (await tx.query<{ n: number }>(
      `select count(*)::int as n from "Lead" ${scope.sql ? `${scope.sql} and` : "where"} "doNotEmail" = true and "deletedAt" is null and "tenantId" = $${scope.values.length + 1}`,
      [...scope.values, tenantId])).rows[0]?.n ?? 0;
    const hasHistory = (await tx.query<{ ok: boolean }>(`select to_regclass('public."LeadContactFlagChange"') is not null as ok`)).rows[0]?.ok === true;
    const changes = hasHistory ? (await tx.query<{ source: string; added: number; removed: number; latest: Date | null }>(
      `select source, count(*) filter (where "newValue")::int as added, count(*) filter (where not "newValue")::int as removed, max("createdAt") as latest
         from "LeadContactFlagChange" where "tenantId" = $1 and flag = 'doNotEmail' and ${inWindow(`"createdAt"`)} group by source order by source`, args)).rows : [];
    const sum = (key: "added" | "removed") => changes.reduce((acc, row) => acc + n(row[key]), 0);
    rows.push({ group: "Do not Email", label: "Leads marked Do not Email", active: flagged, addedInPeriod: hasHistory ? sum("added") : NOT_APPLICABLE, removedInPeriod: hasHistory ? sum("removed") : NOT_APPLICABLE, key: "DO_NOT_EMAIL:LEADS" });
    for (const change of changes) {
      track(change.latest);
      // Per-source "in force now" isn't tracked (a later change can override it): N/A, not zero.
      rows.push({ group: "Do not Email changes by source", label: FLAG_SOURCES[change.source] ?? change.source, active: NOT_APPLICABLE, addedInPeriod: n(change.added), removedInPeriod: n(change.removed), key: `DO_NOT_EMAIL_SOURCE:${change.source}` });
    }
  }
  return { rows, notes, latestChange: latest as string | null };
}

// ---------------------------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------------------------
export async function getEmailReportForTenant(user: EmailReportUser, reportKey: string, params: URLSearchParams = new URLSearchParams()): Promise<EmailReportResult> {
  if (!isEmailReportKey(reportKey)) throw new EmailReportError("NOT_FOUND");
  const dataset = EMAIL_REPORT_DATASETS[reportKey];
  if (!user?.tenantId) throw new EmailReportError("TENANT_REQUIRED");
  // The Reports module gate (module-gate audit): a workspace with Reports switched off sees no report.
  await assertTenantModule({ tenantId: user.tenantId, isPlatformAdmin: user.isPlatformAdmin === true }, "REPORTS");
  if (!canReadEmailReport(user, dataset)) throw new EmailReportError("FORBIDDEN");
  const tenantId = user.tenantId;
  const groupBy = parseEmailReportGroupBy(dataset, params.get("groupBy"));
  return withTransaction({ id: user.id, tenantId, roleId: user.roleId ?? null }, async tx => {
    const timeZone = await getTenantTimeZone(tenantId, tx);
    const window = await resolveWindow(tx, timeZone, params);
    const readAt = (await tx.query<{ now: Date }>("select now() as now")).rows[0].now.toISOString();
    const base = {
      reportKey, label: dataset.label, metricVersion: EMAIL_REPORT_METRIC_VERSION, generatedAt: readAt, timeZone, window, groupBy, definitions: dataset.definitions,
    };
    const notes: string[] = [];
    if (window.clamped) notes.push("The period was shortened to the most recent 366 days.");
    if (reportKey === "email_messages") {
      const result = await messagesReport(tx, tenantId, timeZone, window, groupBy ?? "status");
      return { ...base, freshness: { source: "LIVE", readAt, latestMessageChangeAt: result.latestChange, latestProviderEventAt: null }, notes, rows: result.rows };
    }
    if (reportKey === "email_delivery") {
      const result = await deliveryReport(tx, tenantId, timeZone, window, groupBy ?? "day");
      notes.push("Rates count Unnatify email only. Emails sent through your own connector have no delivery events, so their rates are N/A.");
      return { ...base, freshness: { source: "LIVE", readAt, latestMessageChangeAt: result.latestChange, latestProviderEventAt: result.latestEvent }, notes, rows: result.rows };
    }
    if (reportKey === "email_credits") {
      const result = await creditsReport(tx, tenantId, timeZone, window);
      if (!result.configured) notes.push("Email credits aren't set up for this workspace.");
      return { ...base, freshness: { source: "LIVE", readAt, latestMessageChangeAt: result.latestChange, latestProviderEventAt: null }, notes, rows: result.rows, summary: result.summary };
    }
    const result = await suppressionsReport(tx, user, tenantId, timeZone, window);
    return { ...base, freshness: { source: "LIVE", readAt, latestMessageChangeAt: result.latestChange, latestProviderEventAt: null }, notes: [...notes, ...result.notes], rows: result.rows };
  });
}

/** CSV of a result's rows, every cell through csvQuotedCell (formula-injection safe). */
export function emailReportCsv(result: Pick<EmailReportResult, "rows">): string {
  if (!result.rows.length) return "";
  const headers = Object.keys(result.rows[0]);
  return [headers.map(csvQuotedCell).join(","), ...result.rows.map(row => headers.map(header => csvQuotedCell(row[header] ?? "")).join(","))].join("\r\n");
}
