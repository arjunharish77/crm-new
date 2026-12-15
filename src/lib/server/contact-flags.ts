import { randomUUID } from "node:crypto";
import { domainToUnicode } from "node:url";
import type { Queryable } from "@/lib/db/query";
import { normalizeRecipientForHash, type NormalizedRecipient } from "@/lib/server/comm-suppression";
import { CONTACT_FLAGS, contactFlagsOf, type ContactFlag, type ContactFlags, type FlagChangeSource } from "@/lib/contact-flags";

// Owner decision 14 December 2026 (P2 LEDGER, "simple do-not-contact flags"; report
// docs/communications-p2/reports/DNC-FLAGS-REPORT.md): the low-level reads and writes of the four lead
// flags ("Lead"."doNotEmail" / "doNotCall" / "doNotSms" / "doNotWhatsapp", migration 0197).
//
// Everything here takes the caller's transaction (tenant-scoped, so row security applies when
// ENFORCE_TENANT_RLS=true) and never logs an address. Every flag change writes one append-only
// "LeadContactFlagChange" row (the audit for system changes, which have no user for "AuditLog").
//
// Address matching: P1's recipient-hash normalisation (comm-suppression.ts normalizeRecipientForHash).
// SQL narrows the candidates with the existing ("tenantId", lower(btrim(email))) index (0117,
// "Lead_dup_email_idx"); every candidate is then confirmed with the same JS normaliser, so the match is
// exactly "same normalised address".

type Tx = Queryable;
export type EntityRef = { entityType: string; entityId: string };

function rowsOf<T>(result: { rows?: T[] } | null | undefined): T[] {
  return Array.isArray(result?.rows) ? result.rows : [];
}

/** The lower(btrim(email)) values a lead with this normalised address can have (ASCII and Unicode domain). */
export function emailCandidates(recipient: Pick<NormalizedRecipient, "normalized" | "domain">): string[] {
  const out = new Set([recipient.normalized]);
  if (recipient.domain.includes("xn--")) {
    const unicode = domainToUnicode(recipient.domain);
    if (unicode && unicode !== recipient.domain) out.add(`${recipient.normalized.slice(0, recipient.normalized.lastIndexOf("@"))}@${unicode}`.toLowerCase());
  }
  return [...out];
}

/** Leads of the workspace whose email normalises to this address (confirmed with the JS normaliser). */
export async function leadsWithAddress(tx: Tx, tenantId: string, recipient: NormalizedRecipient, options: { forUpdate?: boolean; onlyFlag?: { flag: ContactFlag; value: boolean } } = {}) {
  const flagClause = options.onlyFlag ? ` and "${options.onlyFlag.flag}" = ${options.onlyFlag.value ? "true" : "false"}` : "";
  const rows = rowsOf(await tx.query<{ id: string; email: string | null } & Partial<ContactFlags>>(
    `select id, email, "doNotEmail", "doNotCall", "doNotSms", "doNotWhatsapp" from "Lead"
      where "tenantId" = $1 and lower(btrim(email)) = any($2::text[])${flagClause}
      order by id${options.forUpdate ? " for update" : ""}`,
    [tenantId, emailCandidates(recipient)]));
  return rows.filter(row => normalizeRecipientForHash(row.email)?.hash === recipient.hash);
}

/** The lead a record belongs to: the lead itself, or an opportunity's linked lead. Null when unknown. */
export async function leadIdForEntity(tx: Tx, tenantId: string, entity: EntityRef | null | undefined): Promise<string | null> {
  if (!entity?.entityId) return null;
  const type = String(entity.entityType ?? "").toUpperCase();
  if (type === "LEAD") {
    return rowsOf(await tx.query<{ id: string }>(`select id from "Lead" where "tenantId" = $1 and id = $2`, [tenantId, String(entity.entityId)]))[0]?.id ?? null;
  }
  if (type === "OPPORTUNITY") {
    return rowsOf(await tx.query<{ leadId: string | null }>(
      `select o."leadId" from "Opportunity" o join "Lead" l on l."tenantId" = o."tenantId" and l.id = o."leadId"
        where o."tenantId" = $1 and o.id = $2`, [tenantId, String(entity.entityId)]))[0]?.leadId ?? null;
  }
  return null;
}

/** The four flags of the lead behind a record (an opportunity reads its linked lead), or null. */
export async function flagsForEntity(tx: Tx, tenantId: string, entity: EntityRef | null | undefined): Promise<(ContactFlags & { leadId: string }) | null> {
  const leadId = await leadIdForEntity(tx, tenantId, entity);
  if (!leadId) return null;
  const row = rowsOf(await tx.query<Partial<ContactFlags>>(
    `select "doNotEmail", "doNotCall", "doNotSms", "doNotWhatsapp" from "Lead" where "tenantId" = $1 and id = $2`, [tenantId, leadId]))[0];
  return row ? { ...contactFlagsOf(row), leadId } : null;
}

/** True when the person unsubscribed this address through a preference link (a current recipient-level opt-out). */
export async function recipientOptedOut(tx: Tx, tenantId: string, recipient: NormalizedRecipient): Promise<boolean> {
  const row = rowsOf(await tx.query<{ found: boolean }>(
    `select exists (
       select 1 from "CommunicationConsentState" s
         join "CommunicationRecipient" r on r."tenantId" = s."tenantId" and s."subjectKey" = 'r:' || r.id
        where r."tenantId" = $1 and r.channel = 'EMAIL' and r."addressHash" = $2 and s.channel = 'EMAIL' and s.status = 'OPTED_OUT'
     ) as found`, [tenantId, recipient.hash]))[0];
  return row?.found === true;
}

/**
 * The Do not Email fact for one message: the record's lead (an opportunity's linked lead) has the flag;
 * or ANY lead of the workspace with this address has it (review P2-P3 I-2, coordinator ruling: Do not
 * Email blocks the mailbox, as campaign audiences already decide - a record no longer narrows the check
 * to its own lead, so attaching an unflagged duplicate can't bypass a manual flag); or the person
 * unsubscribed the address through a preference link. Read-only.
 */
export async function doNotEmailFact(tx: Tx, tenantId: string, input: { recipient: NormalizedRecipient | null; entity?: EntityRef | null }): Promise<boolean> {
  const flags = await flagsForEntity(tx, tenantId, input.entity ?? null);
  if (flags?.doNotEmail) return true;
  if (!input.recipient) return false;
  if ((await leadsWithAddress(tx, tenantId, input.recipient, { onlyFlag: { flag: "doNotEmail", value: true } })).length) return true;
  return recipientOptedOut(tx, tenantId, input.recipient);
}

/**
 * Do not Call / SMS / WhatsApp for one call or message: the record's lead has the flag, or (with no
 * record) a lead of the workspace with this phone number (digits compared, as the do-not-call list and
 * the "Lead_dup_phone_idx" index do) has it.
 */
export async function phoneChannelBlockedByFlag(tx: Tx, tenantId: string, flag: Exclude<ContactFlag, "doNotEmail">, input: { entity?: EntityRef | null; phone?: string | null }): Promise<boolean> {
  const flags = await flagsForEntity(tx, tenantId, input.entity ?? null);
  if (flags) return flags[flag];
  const digits = String(input.phone ?? "").replace(/[^0-9]/g, "");
  if (digits.length < 6) return false;
  const row = rowsOf(await tx.query<{ found: boolean }>(
    `select exists (select 1 from "Lead" where "tenantId" = $1 and regexp_replace(phone, '[^0-9]', '', 'g') = $2 and "${flag}" = true) as found`,
    [tenantId, digits]))[0];
  return row?.found === true;
}

// ---------------------------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------------------------

export type FlagChangeRow = {
  leadId: string;
  flag: ContactFlag;
  oldValue: boolean;
  newValue: boolean;
};

export type FlagChangeContext = {
  source: FlagChangeSource;
  actor: { kind: "SYSTEM" | "RECIPIENT" } | { kind: "USER"; userId: string };
  via?: { entityType: "LEAD" | "OPPORTUNITY"; entityId: string } | null;
  sourceRef?: string | null;
  batchId?: string | null;
};

const SOURCE_REF = /^[A-Za-z0-9._:-]{1,200}$/;

/** Appends one history row per change (append-only table; the database clock stamps the time). */
export async function recordFlagChanges(tx: Tx, tenantId: string, changes: readonly FlagChangeRow[], context: FlagChangeContext): Promise<void> {
  const real = changes.filter(change => change.oldValue !== change.newValue);
  if (!real.length) return;
  const sourceRef = context.sourceRef && SOURCE_REF.test(context.sourceRef) ? context.sourceRef : null;
  const actorUserId = context.actor.kind === "USER" ? context.actor.userId : null;
  await tx.query(
    `insert into "LeadContactFlagChange" (id, "tenantId", "leadId", flag, "oldValue", "newValue", source, "actorKind", "actorUserId", "viaEntityType", "viaEntityId", "sourceRef", "batchId")
     select x.id, $1, x."leadId", x.flag, x."oldValue", x."newValue", $2, $3, $4, $5, $6, $7, $8
       from unnest($9::text[], $10::text[], $11::text[], $12::boolean[], $13::boolean[]) as x(id, "leadId", flag, "oldValue", "newValue")`,
    [tenantId, context.source, context.actor.kind, actorUserId, context.via?.entityType ?? null, context.via?.entityId ?? null, sourceRef, context.batchId ?? null,
      real.map(() => randomUUID()), real.map(change => change.leadId), real.map(change => change.flag), real.map(change => change.oldValue), real.map(change => change.newValue)],
  );
}

/**
 * The CRM's own Do not Email (owner decision Q3/Q4): unsubscribe, hard bounce, spam complaint, an old
 * unsubscribe link, or a lead created with a suppressed address. Sets the flag on EVERY lead of the
 * workspace whose email has this normalised address and doesn't have it yet; one history row each
 * (actor SYSTEM, or RECIPIENT for the person's own unsubscribe). Idempotent. Returns the leads changed.
 */
export async function setDoNotEmailForAddress(tx: Tx, tenantId: string, recipient: NormalizedRecipient, context: Omit<FlagChangeContext, "via"> & { onlyLeadIds?: readonly string[] }): Promise<string[]> {
  let leads = await leadsWithAddress(tx, tenantId, recipient, { forUpdate: true, onlyFlag: { flag: "doNotEmail", value: false } });
  if (context.onlyLeadIds) {
    const only = new Set(context.onlyLeadIds);
    leads = leads.filter(lead => only.has(lead.id));
  }
  if (!leads.length) return [];
  const ids = leads.map(lead => lead.id);
  await tx.query(`update "Lead" set "doNotEmail" = true, "updatedAt" = now() where "tenantId" = $1 and id = any($2::text[]) and "doNotEmail" = false`, [tenantId, ids]);
  await recordFlagChanges(tx, tenantId, ids.map(leadId => ({ leadId, flag: "doNotEmail" as const, oldValue: false, newValue: true })), context);
  return ids;
}

/**
 * "I unsubscribed by mistake": clears Do not Email on the leads that the person's own unsubscribe
 * (history rows with source UNSUBSCRIBE or LEGACY_LINK and one of these references) set, when nothing changed the flag
 * since. A flag set by a bounce, a complaint or a team member stays. Returns the leads cleared.
 */
export async function clearUnsubscribeDoNotEmail(tx: Tx, tenantId: string, sourceRefs: readonly string[]): Promise<string[]> {
  const refs = sourceRefs.filter(ref => SOURCE_REF.test(ref));
  if (!refs.length) return [];
  const rows = rowsOf(await tx.query<{ leadId: string; sourceRef: string }>(
    `select distinct on (h."leadId") h."leadId", h."sourceRef"
       from "LeadContactFlagChange" h
       join "Lead" l on l."tenantId" = h."tenantId" and l.id = h."leadId" and l."doNotEmail" = true
      where h."tenantId" = $1 and h.flag = 'doNotEmail' and h.source in ('UNSUBSCRIBE', 'LEGACY_LINK') and h."newValue" = true and h."sourceRef" = any($2::text[])
        and not exists (select 1 from "LeadContactFlagChange" n
                         where n."tenantId" = h."tenantId" and n."leadId" = h."leadId" and n.flag = 'doNotEmail' and n."createdAt" > h."createdAt")
      order by h."leadId", h."createdAt" desc`, [tenantId, refs]));
  if (!rows.length) return [];
  const ids = rows.map(row => row.leadId);
  const locked = rowsOf(await tx.query<{ id: string }>(
    `select id from "Lead" where "tenantId" = $1 and id = any($2::text[]) and "doNotEmail" = true order by id for update`, [tenantId, ids])).map(row => row.id);
  if (!locked.length) return [];
  await tx.query(`update "Lead" set "doNotEmail" = false, "updatedAt" = now() where "tenantId" = $1 and id = any($2::text[])`, [tenantId, locked]);
  await recordFlagChanges(tx, tenantId, locked.map(leadId => ({ leadId, flag: "doNotEmail" as const, oldValue: true, newValue: false })), {
    source: "UNSUBSCRIBE_UNDO", actor: { kind: "RECIPIENT" }, sourceRef: rows.find(row => row.leadId === locked[0])?.sourceRef ?? null,
  });
  return locked;
}

/** True when the address is suppressed in this workspace (an active suppression of any reason, or a recipient opt-out). */
export async function addressIsSuppressed(tx: Tx, tenantId: string, recipient: NormalizedRecipient): Promise<{ suppressed: boolean; ref: string | null }> {
  const entry = rowsOf(await tx.query<{ id: string }>(
    `select id from "CommunicationSuppressionEntry" where "tenantId" = $1 and channel = 'EMAIL' and "addressHash" = $2 and "revokedAt" is null
       and ("expiresAt" is null or "expiresAt" > now()) order by "createdAt" limit 1`, [tenantId, recipient.hash]))[0];
  if (entry) return { suppressed: true, ref: `suppression:${entry.id}` };
  return { suppressed: await recipientOptedOut(tx, tenantId, recipient), ref: null };
}

/**
 * Owner decision Q3: a lead created (or imported, or given a new email) with a suppressed address gets
 * Do not Email at once, in the caller's transaction. Only this lead; history source SUPPRESSED_ADDRESS.
 */
export async function applySuppressedAddressToLead(tx: Tx, tenantId: string, leadId: string, email: unknown): Promise<boolean> {
  const recipient = normalizeRecipientForHash(email);
  if (!recipient) return false;
  const state = await addressIsSuppressed(tx, tenantId, recipient);
  if (!state.suppressed) return false;
  const changed = await setDoNotEmailForAddress(tx, tenantId, recipient, { source: "SUPPRESSED_ADDRESS", actor: { kind: "SYSTEM" }, sourceRef: state.ref, onlyLeadIds: [leadId] });
  return changed.length > 0;
}

/**
 * Merging duplicate leads never drops an opt-out: every flag the merged-away lead had is set on the survivor
 * (history source USER, the person who merged, through the merged-away lead). Unmerging restores only the
 * merge fields (dedupe-postgres.ts), so a carried flag stays on (the safe direction). Returns the flags set.
 */
export async function carryFlagsOnMerge(tx: Tx, tenantId: string, survivorId: string, loser: Partial<Record<ContactFlag, unknown>> & { id?: unknown }, actorUserId: string): Promise<ContactFlag[]> {
  const survivor = rowsOf(await tx.query<Partial<ContactFlags>>(
    `select "doNotEmail", "doNotCall", "doNotSms", "doNotWhatsapp" from "Lead" where "tenantId" = $1 and id = $2 for update`, [tenantId, survivorId]))[0];
  if (!survivor) return [];
  const current = contactFlagsOf(survivor);
  const carried = CONTACT_FLAGS.filter(flag => loser[flag] === true && !current[flag]);
  if (!carried.length) return [];
  await tx.query(`update "Lead" set ${carried.map(flag => `"${flag}" = true`).join(", ")}, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, survivorId]);
  const loserId = typeof loser.id === "string" ? loser.id : null;
  await recordFlagChanges(tx, tenantId, carried.map(flag => ({ leadId: survivorId, flag, oldValue: false, newValue: true })), {
    source: "USER", actor: { kind: "USER", userId: actorUserId }, via: loserId ? { entityType: "LEAD", entityId: loserId } : null, sourceRef: loserId ? `merge:${loserId}` : null,
  });
  return carried;
}

/** Recent changes of one lead's flags (newest first), for the lead card. */
export async function flagHistoryForLead(tx: Tx, tenantId: string, leadId: string, limit = 20) {
  return rowsOf(await tx.query<{ id: string; flag: ContactFlag; oldValue: boolean; newValue: boolean; source: FlagChangeSource; actorKind: string; actorUserId: string | null; viaEntityType: string | null; sourceRef: string | null; createdAt: Date }>(
    `select id, flag, "oldValue", "newValue", source, "actorKind", "actorUserId", "viaEntityType", "sourceRef", "createdAt"
       from "LeadContactFlagChange" where "tenantId" = $1 and "leadId" = $2 order by "createdAt" desc, id desc limit $3`,
    [tenantId, leadId, Math.min(Math.max(Math.trunc(limit) || 20, 1), 100)]));
}

export { CONTACT_FLAGS };
