import { randomUUID } from "node:crypto";
import { blockedReasonLabel } from "@/lib/blocked-numbers";
import { query, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { writeAuditRow } from "@/lib/server/audit-write";
import { fieldPermissionMap, type FieldAccess } from "@/lib/server/field-permissions";
import { applyRecordScopeClause } from "@/lib/server/record-scope";
import { isFeatureEnabledForTenant } from "@/lib/server/entitlements";
import { normalizeRecipientForHash } from "@/lib/server/comm-suppression";
import { resetRecipientOptOutsForAddress } from "@/lib/server/comm-preferences";
import { flagHistoryForLead, recipientOptedOut, recordFlagChanges, type FlagChangeRow } from "@/lib/server/contact-flags";
import {
  BULK_CONTACT_FLAGS_BATCH_SIZE, BULK_CONTACT_FLAGS_MAX, CONTACT_FLAGS, contactFlagsOf, FLAG_FOR_CHANNEL, parseContactFlagChanges,
  type BulkSkipReason, type ContactFlag, type ContactFlagChanges, type ContactFlags,
} from "@/lib/contact-flags";

// Owner decision 14 December 2026 (P2 LEDGER, "simple do-not-contact flags", Q5): who can see and change the
// four lead flags, one record at a time (the lead and opportunity cards) or in bulk (Manage Leads, Manage
// Opportunities). Opportunities never hold a copy: they show and change their linked lead's flags.
//
// Permissions: the CRM's field-level permissions on the leads module (keys doNotEmail, doNotCall, doNotSms,
// doNotWhatsapp; Settings > Access > Permission templates). "hidden" hides the flag (card and responses);
// "readonly" shows it but refuses a change. Record access is the lists' own (workspace, not merged away,
// OWN/TEAM/ALL scope + shares): a lead must be visible to the user; an opportunity must be visible to the
// user, and then its linked lead is changed through it.
//
// Bulk: at most BULK_CONTACT_FLAGS_MAX records; deduped to leads; written in batches of
// BULK_CONTACT_FLAGS_BATCH_SIZE, one transaction each. Every record the user can't change is skipped and
// reported with a reason; nothing else stops the batch. Audit: one "LeadContactFlagChange" row per lead
// and flag (append-only) plus one "AuditLog" row per batch (bulk) or per lead (single change).
//
// Clearing Do not Email also resets the person's own unsubscribe of that address (comm-preferences.ts
// resetRecipientOptOutsForAddress), so the lead can be emailed again; suppressions stay (an admin lifts them).

export type FlagUser = {
  id: string;
  tenantId: string | null;
  role?: { permissions?: any } | string | null;
  permissionTemplates?: any[] | null;
  teamId?: string | null;
  isPlatformAdmin?: boolean;
  isImpersonating?: boolean | null;
  impersonatedBy?: string | null;
  apiKeyId?: string | null;
  recordScopeActorId?: string | null;
};

export type FlagEntityType = "LEAD" | "OPPORTUNITY";

export class ContactFlagError extends Error {
  constructor(readonly code: "TENANT_CONTEXT_REQUIRED" | "FLAGS_INVALID" | "FLAGS_EMPTY" | "IDS_REQUIRED" | "TOO_MANY" | "NOT_FOUND" | "FIELD_NOT_EDITABLE" | "OPPORTUNITIES_DISABLED") {
    super(code);
    this.name = "ContactFlagError";
  }
}

export const CONTACT_FLAG_ERROR_STATUS: Record<ContactFlagError["code"], number> = {
  TENANT_CONTEXT_REQUIRED: 400, FLAGS_INVALID: 400, FLAGS_EMPTY: 400, IDS_REQUIRED: 400, TOO_MANY: 400, NOT_FOUND: 404,
  FIELD_NOT_EDITABLE: 403, OPPORTUNITIES_DISABLED: 400,
};

export const CONTACT_FLAG_ERROR_MESSAGES: Record<ContactFlagError["code"], string> = {
  TENANT_CONTEXT_REQUIRED: "Open a workspace first.",
  FLAGS_INVALID: "Send only Do not Email, Do not Call, Do not SMS or Do not WhatsApp, each set to true or false.",
  FLAGS_EMPTY: "Choose at least one flag to set or clear.",
  IDS_REQUIRED: "Choose at least one record.",
  TOO_MANY: `At most ${BULK_CONTACT_FLAGS_MAX.toLocaleString("en")} records can be changed at once. Narrow the selection.`,
  NOT_FOUND: "Record not found.",
  FIELD_NOT_EDITABLE: "You don't have permission to change this field.",
  OPPORTUNITIES_DISABLED: "Opportunities is not enabled for this workspace.",
};

function requireTenant(user: FlagUser): string {
  if (!user?.id || !user.tenantId) throw new ContactFlagError("TENANT_CONTEXT_REQUIRED");
  return user.tenantId;
}

/** The user's access to each flag (field-level permissions, leads module; missing = editable). */
export function flagAccessFor(user: FlagUser): Record<ContactFlag, FieldAccess> {
  const map = fieldPermissionMap(user as never, "leads");
  return Object.fromEntries(CONTACT_FLAGS.map(flag => [flag, map[flag] ?? "editable"])) as Record<ContactFlag, FieldAccess>;
}

async function assertOpportunities(user: FlagUser, entityType: FlagEntityType) {
  if (entityType === "OPPORTUNITY" && !user.isPlatformAdmin && !(await isFeatureEnabledForTenant(user.tenantId, "opportunityEnabled"))) {
    throw new ContactFlagError("OPPORTUNITIES_DISABLED");
  }
}

/** Visible records -> their leads. Leads map to themselves; opportunities to their linked lead. */
async function resolveLeads(user: FlagUser, tenantId: string, entityType: FlagEntityType, ids: readonly string[], client?: Queryable): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  if (!ids.length) return out;
  const clauses = ['r."tenantId" = $1', 'r."mergedIntoId" is null', 'r.id = any($2::text[])'];
  const values: unknown[] = [tenantId, [...ids]];
  applyRecordScopeClause(clauses, values, user as never, entityType, 1, "r");
  const sql = entityType === "LEAD"
    ? `select r.id, r.id as "leadId" from "Lead" r where ${clauses.join(" and ")}`
    : `select r.id, l.id as "leadId" from "Opportunity" r left join "Lead" l on l."tenantId" = r."tenantId" and l.id = r."leadId" where ${clauses.join(" and ")}`;
  for (const row of await query<{ id: string; leadId: string | null }>(sql, values, client)) out.set(String(row.id), row.leadId ? String(row.leadId) : null);
  return out;
}

/** The channel part of a history reference (P3 WP-3M labels); never the full reference (ids stay server-side). */
function sourceKindOf(sourceRef: string | null | undefined): string | null {
  const ref = sourceRef ?? "";
  if (ref.startsWith("import:")) return "import:";
  if (ref.startsWith("api-key:")) return "api-key:";
  if (ref === "api:leads" || ref === "inbound-webhook") return ref;
  return null;
}

export type ContactFlagsCard = {
  leadId: string;
  viaEntityType: FlagEntityType;
  flags: Partial<ContactFlags>;
  access: Record<ContactFlag, FieldAccess>;
  /** Active suppressions of the lead's email (reasons only) and the person's own unsubscribe. */
  email: { suppressedReasons: string[]; unsubscribed: boolean } | null;
  /** The switches whose list of blocked numbers holds the lead's phone number, whatever the switch says. */
  blocked: Partial<Record<ContactFlag, string>>;
  history: Array<{ id: string; flag: ContactFlag; newValue: boolean; source: string; sourceKind: string | null; actorUserId: string | null; viaEntityType: string | null; createdAt: string | null }>;
};

/** What the lead / opportunity card shows. Hidden flags (and their history) are left out. */
export async function getContactFlagsCard(user: FlagUser, entityType: FlagEntityType, id: string): Promise<ContactFlagsCard> {
  const tenantId = requireTenant(user);
  await assertOpportunities(user, entityType);
  const leadId = (await resolveLeads(user, tenantId, entityType, [String(id)])).get(String(id));
  if (!leadId) throw new ContactFlagError("NOT_FOUND");
  const access = flagAccessFor(user);
  return withTransaction({ id: user.id, tenantId }, async tx => {
    const lead = (await tx.query<{ email: string | null; phone: string | null } & Partial<ContactFlags>>(
      `select email, phone, "doNotEmail", "doNotCall", "doNotSms", "doNotWhatsapp" from "Lead" where "tenantId" = $1 and id = $2`, [tenantId, leadId])).rows[0];
    if (!lead) throw new ContactFlagError("NOT_FOUND");
    const all = contactFlagsOf(lead);
    const flags: Partial<ContactFlags> = {};
    for (const flag of CONTACT_FLAGS) if (access[flag] !== "hidden") flags[flag] = all[flag];
    let email: ContactFlagsCard["email"] = null;
    const recipient = access.doNotEmail !== "hidden" ? normalizeRecipientForHash(lead.email) : null;
    if (recipient) {
      const reasons = (await tx.query<{ reason: string }>(
        `select distinct reason from "CommunicationSuppressionEntry" where "tenantId" = $1 and channel = 'EMAIL' and "addressHash" = $2 and "revokedAt" is null
           and ("expiresAt" is null or "expiresAt" > now()) order by reason`, [tenantId, recipient.hash])).rows.map(row => row.reason);
      email = { suppressedReasons: reasons, unsubscribed: await recipientOptedOut(tx, tenantId, recipient) };
    }
    // A lead added again after a STOP reply or a privacy deletion has its switches off and is blocked all the same.
    const blocked: ContactFlagsCard["blocked"] = {};
    const digits = String(lead.phone ?? "").replace(/\D/g, "");
    if (digits) for (const row of (await tx.query<{ channel: string; reason: string | null }>(
      `select channel, reason from "CommunicationSuppression" where "tenantId" = $1 and channel in ('PHONE', 'SMS', 'WHATSAPP') and regexp_replace(address, '[^0-9]', '', 'g') = $2 order by "createdAt"`, [tenantId, digits])).rows) {
      const flag = FLAG_FOR_CHANNEL[row.channel as keyof typeof FLAG_FOR_CHANNEL];
      if (access[flag] !== "hidden") blocked[flag] = blockedReasonLabel(row.reason);
    }
    const history = (await flagHistoryForLead(tx, tenantId, leadId, 20))
      .filter(row => access[row.flag] !== "hidden")
      .map(row => ({ id: row.id, flag: row.flag, newValue: row.newValue, source: row.source, sourceKind: sourceKindOf(row.sourceRef), actorUserId: row.actorUserId, viaEntityType: row.viaEntityType, createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null }));
    return { leadId, viaEntityType: entityType, flags, access, email, blocked, history };
  });
}

export type ContactFlagUpdateResult = {
  requested: number;
  /** Records whose lead changed. */
  updated: number;
  /** Records whose lead already had the requested values. */
  unchanged: number;
  /** Distinct leads changed. */
  leadsUpdated: number;
  skipped: Array<{ id: string; reason: BulkSkipReason }>;
};

/**
 * Sets / clears flags on leads, or on opportunities' linked leads (deduped). Every requested record is
 * permission-checked (field edit permission on each requested flag; record visibility); a record that
 * fails is skipped and reported. `mode` "single" writes a per-lead AuditLog row; "bulk" one per batch.
 */
export async function updateContactFlags(
  user: FlagUser,
  input: { entityType: FlagEntityType; ids: unknown; changes: unknown; mode: "single" | "bulk" },
): Promise<ContactFlagUpdateResult> {
  const tenantId = requireTenant(user);
  const parsed = parseContactFlagChanges(input.changes);
  if (!parsed.ok) throw new ContactFlagError(parsed.code);
  const changes: ContactFlagChanges = parsed.changes;
  const ids = Array.isArray(input.ids) ? [...new Set(input.ids.filter((value): value is string => typeof value === "string" && value.length > 0 && value.length <= 128))] : [];
  if (!ids.length) throw new ContactFlagError("IDS_REQUIRED");
  if (ids.length > BULK_CONTACT_FLAGS_MAX) throw new ContactFlagError("TOO_MANY");
  await assertOpportunities(user, input.entityType);

  const result: ContactFlagUpdateResult = { requested: ids.length, updated: 0, unchanged: 0, leadsUpdated: 0, skipped: [] };
  const access = flagAccessFor(user);
  const requested = Object.keys(changes) as ContactFlag[];
  // Field edit permission, per record (leads have no type, so the answer is the same for every record).
  if (requested.some(flag => access[flag] !== "editable")) {
    if (input.mode === "single") throw new ContactFlagError("FIELD_NOT_EDITABLE");
    result.skipped = ids.map(id => ({ id, reason: "FIELD_NOT_EDITABLE" as const }));
    return result;
  }

  const recordToLead = await resolveLeads(user, tenantId, input.entityType, ids);
  const recordsByLead = new Map<string, string[]>();
  for (const id of ids) {
    if (!recordToLead.has(id)) { result.skipped.push({ id, reason: "NOT_FOUND" }); continue; }
    const leadId = recordToLead.get(id);
    if (!leadId) { result.skipped.push({ id, reason: "NO_LINKED_LEAD" }); continue; }
    recordsByLead.set(leadId, [...(recordsByLead.get(leadId) ?? []), id]);
  }
  if (input.mode === "single" && result.skipped.length) throw new ContactFlagError("NOT_FOUND");

  const leadIds = [...recordsByLead.keys()];
  for (let start = 0; start < leadIds.length; start += BULK_CONTACT_FLAGS_BATCH_SIZE) {
    const batch = leadIds.slice(start, start + BULK_CONTACT_FLAGS_BATCH_SIZE);
    const batchId = randomUUID();
    const changedLeads = await withTransaction({ id: user.id, tenantId }, async tx => {
      const rows = (await tx.query<{ id: string; email: string | null } & Partial<ContactFlags>>(
        `select id, email, "doNotEmail", "doNotCall", "doNotSms", "doNotWhatsapp" from "Lead"
          where "tenantId" = $1 and id = any($2::text[]) order by id for update`, [tenantId, batch])).rows;
      const changed: Array<{ id: string; email: string | null; rows: FlagChangeRow[]; before: ContactFlags }> = [];
      for (const row of rows) {
        const before = contactFlagsOf(row);
        const diff = requested.filter(flag => before[flag] !== changes[flag]).map(flag => ({ leadId: String(row.id), flag, oldValue: before[flag], newValue: changes[flag] as boolean }));
        if (diff.length) changed.push({ id: String(row.id), email: row.email, rows: diff, before });
      }
      if (!changed.length) return [];
      const sets = requested.map((flag, index) => `"${flag}" = $${index + 3}`);
      await tx.query(
        `update "Lead" set ${sets.join(", ")}, "updatedAt" = now() where "tenantId" = $1 and id = any($2::text[])`,
        [tenantId, changed.map(item => item.id), ...requested.map(flag => changes[flag])]);
      for (const item of changed) {
        const firstRecord = recordsByLead.get(item.id)?.[0] ?? item.id;
        await recordFlagChanges(tx, tenantId, item.rows, {
          source: input.mode === "bulk" ? "BULK" : "USER", actor: { kind: "USER", userId: user.id },
          via: { entityType: input.entityType, entityId: firstRecord }, batchId,
        });
        if (changes.doNotEmail === false && item.before.doNotEmail) await resetRecipientOptOutsForAddress(tx, tenantId, item.email, user.id);
        if (input.mode === "single") {
          const after = { ...item.before, ...Object.fromEntries(item.rows.map(change => [change.flag, change.newValue])) };
          await writeAuditRow(user, {
            action: "UPDATE", entityType: "LEAD", entityId: item.id, before: item.before, after,
            diff: Object.fromEntries(item.rows.map(change => [change.flag, { before: change.oldValue, after: change.newValue }])),
            extraMetadata: { contactFlags: true, via: input.entityType, viaId: firstRecord },
          }, tx);
        }
      }
      if (input.mode === "bulk") {
        await writeAuditRow(user, {
          action: "BULK_UPDATE", entityType: "LEAD_CONTACT_FLAGS", entityId: batchId,
          after: { changes, via: input.entityType, leadIds: changed.map(item => item.id) },
          extraMetadata: { contactFlags: true, batchId, leads: changed.length },
        }, tx);
      }
      return changed.map(item => item.id);
    });
    const changedSet = new Set(changedLeads);
    result.leadsUpdated += changedLeads.length;
    for (const leadId of batch) {
      const records = recordsByLead.get(leadId) ?? [];
      if (changedSet.has(leadId)) result.updated += records.length;
      else result.unchanged += records.length;
    }
  }
  return result;
}
