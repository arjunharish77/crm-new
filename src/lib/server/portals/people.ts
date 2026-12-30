import { randomUUID } from "node:crypto";
import { execute, query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { bestEffort } from "@/lib/db/transaction-safety";
import { cleanSource, type ChangeSource } from "@/lib/change-source";
import type { PortalSettings } from "@/lib/portals/settings";
import { customFieldsByRecord, saveCustomFieldValues } from "@/lib/repositories/custom-field-values-postgres";
import { ensureSystemActivityType } from "@/lib/repositories/activities-postgres";
import type { CreateUnitOfWork } from "@/lib/repositories/create-unit-of-work";
import { findFormDuplicateLead, getObjectId, insertReturning, updateReturning } from "@/lib/repositories/forms-postgres";
import { resolveLeadStatusForWrite } from "@/lib/repositories/lead-statuses-postgres";
import { runLeadCreatedAfterCommit } from "@/lib/repositories/leads-postgres";
import { writeAuditRow } from "@/lib/server/audit-write";
import { backgroundStep } from "@/lib/server/background-step";
import { distributeRecord } from "@/lib/server/distribution-engine";
import { loadActiveLeadScoringRules, refreshLeadRuleScore, ruleScoreForLead } from "@/lib/server/lead-rule-score";
import { recordAttributionTouch } from "@/lib/server/marketing-journeys";
import { tenantPhoneColumns } from "@/lib/server/phone";
import { enqueueWebhookEvent } from "@/lib/server/webhook-outbox";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";

// The people of a portal in the CRM: which lead an account belongs to, and under whose name the CRM's own records are
// written. A visitor is never a CRM user, so what they cause is written by a stand-in (the lead's owner, or an
// admin) and marked "Portal: <name>".

export type PortalRef = { id: string; name: string };
export type StandIn = { id: string; tenantId: string; isTenantAdmin: true; changeSource: ChangeSource };
export const portalSource = (portal: PortalRef): ChangeSource => ({ kind: "PORTAL", id: portal.id, label: portal.name });

/** E.164, or null when it isn't a phone number. */
export async function phoneFor(tenantId: string, value: unknown, client?: Queryable): Promise<string | null> {
  try { return (await tenantPhoneColumns(tenantId, value, client)).phone; } catch { return null; }
}

export async function standIn(tenantId: string, portal: PortalRef, preferred: Array<string | null | undefined>, client?: Queryable): Promise<StandIn> {
  const wanted = preferred.filter((id): id is string => !!id);
  const row = await queryOne<{ id: string }>(
    `select u.id from "User" u left join "Role" r on r.id = u."roleId" where u."tenantId" = $1 and u.status = 'ACTIVE' and u."deletedAt" is null and coalesce(r.permissions->>'isPartnerRole', 'false') <> 'true'
      order by array_position($2::text[], u.id) nulls last, ${TENANT_ADMIN_ROLE_SQL} desc nulls last, u."createdAt" limit 1`, [tenantId, wanted], client);
  if (!row) throw new Error("PORTAL_NOBODY_ACTIVE");
  return { id: row.id, tenantId, isTenantAdmin: true, changeSource: portalSource(portal) };
}

/** The lead an id stands for now: merged ones followed; null when it was deleted. */
export async function currentLead(tenantId: string, leadId: string | null, client?: Queryable): Promise<{ id: string; ownerId: string | null } | null> {
  let id = leadId;
  for (let step = 0; id && step < 10; step += 1) {
    const row: { id: string; ownerId: string | null; mergedIntoId: string | null; deletedAt: Date | null } | null = await queryOne(`select id, "ownerId", "mergedIntoId", "deletedAt" from "Lead" where "tenantId" = $1 and id = $2`, [tenantId, id], client);
    if (!row) return null;
    if (!row.mergedIntoId) return row.deletedAt ? null : { id: row.id, ownerId: row.ownerId };
    id = row.mergedIntoId;
  }
  return null;
}

export type Newcomer = {
  name: string; email: string | null; phone: string | null; company?: string | null;
  /** Only what the person proved is theirs changes a lead that was there; the rest is only written down. */
  emailProven: boolean; phoneProven: boolean;
  /** An enquiry: what was typed may find the lead it belongs to (so that the question lands there), and changes nothing on it. */
  matchSaid?: boolean;
  custom?: Record<string, unknown>; campaign?: Record<string, unknown>;
  /** The partner who brought them: owns a new lead. */
  partnerUserId?: string | null;
};
const SKIP_WRONG = { skipInvalid: true, rules: { parentsFromWriteOnly: true } } as const;
const cut = (value: unknown, most = 200) => (typeof value === "string" && value.trim() ? value.trim().slice(0, most) : null);

async function note(tx: Queryable, actor: StandIn, leadId: string, opportunityId: string | null, words: string, id: string = randomUUID()) {
  const typeId = await ensureSystemActivityType(actor as never, "FORM_SUBMISSION", tx);
  await execute(
    `insert into "Activity" (id, "tenantId", "objectId", "typeId", "leadId", "opportunityId", outcome, notes, "completedAt", "slaStatus", "isRecurring", "createdBy", "createdAt", "updatedAt", "createdSource")
     values ($1, $2, $3, $4, $5, $6, 'SUCCESS', $7, now(), 'PENDING', false, $8, now(), now(), $9) on conflict (id) do nothing`,
    [id, actor.tenantId, await getObjectId(actor as never, "activity", tx), typeId, leadId, opportunityId, words.slice(0, 8000), actor.id, cleanSource(actor.changeSource)], tx);
}
/** On the lead's timeline. Never undoes or fails what it is about. `id`: the same news twice makes one entry. */
export const noteOnLead = (actor: StandIn, leadId: string, opportunityId: string | null, words: string, id?: string) =>
  backgroundStep("portal_timeline", () => withTransaction({ id: actor.id, tenantId: actor.tenantId }, (tx) => note(tx, actor, leadId, opportunityId, words, id))).catch(() => undefined);

const digits = (value: string | null | undefined) => (value ?? "").replace(/\D/g, "");
/**
 * They proved the lead's own email or phone, or signing up made this lead, or staff made the account for this lead
 * (`forLeadId`) and it still has the lead's own address. A lead that a duplicate rule tied to an account isn't enough.
 */
async function isTheirs(tenantId: string, lead: { id: string; email: string | null; phone: string | null }, person: Pick<Newcomer, "email" | "phone" | "emailProven" | "phoneProven">, accountId?: string, tx?: Queryable): Promise<boolean> {
  return (person.emailProven && !!person.email && lead.email?.trim().toLowerCase() === person.email.toLowerCase())
    || (person.phoneProven && digits(person.phone).length > 5 && digits(lead.phone) === digits(person.phone))
    || (!!accountId && !!(await queryOne(`select id from "PortalAccount" where "tenantId" = $1 and id = $2 and (source->>'madeLeadId' = $3 or (source->>'forLeadId' = $3 and lower(email) = lower($4)))`, [tenantId, accountId, lead.id, lead.email?.trim() ?? null], tx)));
}
type Whose = { id: string; email: string | null; emailVerifiedAt: Date | null; phone: string | null; phoneVerifiedAt: Date | null };
/** The lead behind an account's submission, for showing something of it: null unless it is there and proven to be theirs. */
export async function ownLeadId(tenantId: string, account: Whose, leadId: string | null, client?: Queryable): Promise<string | null> {
  const now = await currentLead(tenantId, leadId, client), lead = now ? await queryOne<{ id: string; email: string | null; phone: string | null }>(`select id, email, phone from "Lead" where "tenantId" = $1 and id = $2`, [tenantId, now.id], client) : null;
  return lead && (await isTheirs(tenantId, lead, { email: account.email, phone: account.phone, emailProven: !!account.emailVerifiedAt, phoneProven: !!account.phoneVerifiedAt }, account.id, client)) ? lead.id : null;
}
export const NOT_CONFIRMED = "The email address or phone number typed here wasn't confirmed as this person's, so nothing on this lead was changed.";
/**
 * Only for the person whose lead it is: they proved the lead's own email or phone, or signing up made this lead. Anybody
 * can type somebody else's address, so without that nothing changes. Then: name, email, phone and company are filled
 * in where the lead has none, and their answers go into the lead fields they belong to. Status, source and owner are
 * never touched. False when it isn't their lead.
 */
async function fillLead(tx: Queryable, actor: StandIn, leadId: string, person: Newcomer, accountId?: string): Promise<boolean> {
  const before = await queryOne<{ name: string | null; email: string | null; phone: string | null; company: string | null }>(`select name, email, phone, company from "Lead" where "tenantId" = $1 and id = $2 for update`, [actor.tenantId, leadId], tx);
  if (!before) return false;
  if (!(await isTheirs(actor.tenantId, { id: leadId, ...before }, person, accountId, tx))) return false;
  const patch: Record<string, unknown> = {};
  if (!cut(before.name) && cut(person.name)) patch.name = cut(person.name);
  if (!cut(before.email) && person.email && person.emailProven) patch.email = person.email;
  if (!cut(before.company) && cut(person.company)) patch.company = cut(person.company);
  if (!cut(before.phone) && person.phone) {
    const parts = await tenantPhoneColumns(actor.tenantId, person.phone, tx).catch(() => null);
    if (parts?.phone) Object.assign(patch, parts, { phoneReviewReason: null });
  }
  let after: Record<string, unknown> | null = null;
  // A duplicate rule may refuse it (the lead would match another one): the lead then stays as it was.
  if (Object.keys(patch).length) after = await bestEffort(tx, "portal_lead_fill", (client) => updateReturning<Record<string, unknown>>("Lead", { ...patch, updatedAt: new Date().toISOString() }, 'where "tenantId" = $1 and id = $2', [actor.tenantId, leadId], "name, email, phone, company", client)) ?? null;
  const fields = async () => (await customFieldsByRecord(actor.tenantId, "LEAD", [leadId], tx)).get(leadId)?.customFields ?? {};
  const said = !!person.custom && Object.keys(person.custom).length > 0, had = said ? await fields() : {};
  if (said) await bestEffort(tx, "portal_lead_fields", (client) => saveCustomFieldValues(actor.tenantId, "LEAD", leadId, null, person.custom, client, SKIP_WRONG));
  const has = said ? await fields() : {}, diff: Record<string, { before: unknown; after: unknown }> = {};
  const compare = (key: string, was: unknown, is: unknown) => { if (JSON.stringify(was ?? null) !== JSON.stringify(is ?? null)) diff[key] = { before: was ?? null, after: is ?? null }; };
  if (after) for (const key of ["name", "email", "phone", "company"] as const) compare(key, before[key], after[key]);
  for (const key of new Set([...Object.keys(had), ...Object.keys(has)])) compare(`customFields.${key}`, had[key], has[key]);
  if (Object.keys(diff).length) {
    await writeAuditRow({ ...actor } as never, { action: "UPDATE", entityType: "LEAD", entityId: leadId, before: { ...before, customFields: had }, after: { ...before, ...after, customFields: has }, diff }, tx);
    await bestEffort(tx, "portal_lead_score", (client) => refreshLeadRuleScore(actor.tenantId, leadId, client));
  }
  return true;
}

/**
 * The lead for somebody who signed up, sent an enquiry or was entered by a partner: one the workspace already has (by
 * its own duplicate rules), or a new one, assigned like any other new lead. `words`: what the timeline says.
 */
export async function leadFor(tenantId: string, portal: PortalRef, settings: PortalSettings, person: Newcomer, words: string, accountId?: string): Promise<{ leadId: string; ownerId: string | null; isNew: boolean }> {
  const actor = await standIn(tenantId, portal, [settings.lead.ownerId]);
  const hooks: Array<() => Promise<unknown>> = [];
  const result = await withTransaction({ id: actor.id, tenantId }, async (tx) => {
    const unit: CreateUnitOfWork = { tx, afterCommit: hooks };
    // Two sign-ups of one person at once make one lead.
    await query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`portal-lead:${tenantId}:${person.email ?? person.phone ?? person.name}`], tx);
    // Asked twice for one account at once: the second gets the first one's lead.
    if (accountId) {
      const account = await queryOne<{ leadId: string | null }>(`select "leadId" from "PortalAccount" where "tenantId" = $1 and id = $2 for update`, [tenantId, accountId], tx);
      const known = await currentLead(tenantId, account?.leadId ?? null, tx);
      if (known) return { leadId: known.id, ownerId: known.ownerId, isNew: false };
    }
    const keep = async (leadId: string, made = false) => { if (accountId) await execute(`update "PortalAccount" set "leadId" = $3, source = case when $4 then source || jsonb_build_object('madeLeadId', $3::text) else source end, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, accountId, leadId, made], tx); };
    const source = settings.lead.source.trim() || "Portal";
    const statusKey = settings.lead.statusId ? (await queryOne<{ key: string }>(`select key from "LeadStatusDefinition" where "tenantId" = $1 and id = $2 and "isActive"`, [tenantId, settings.lead.statusId], tx))?.key : null;
    const status = await resolveLeadStatusForWrite(tenantId, statusKey ?? null, null, tx);
    const parts = await tenantPhoneColumns(tenantId, person.phone, tx).catch(() => ({ phone: null, phoneCountryCode: null, phoneNational: null }));
    const name = cut(person.name) ?? person.email ?? parts.phone ?? "Portal visitor";
    const full = { name, email: person.email, phone: parts.phone, company: cut(person.company), source, status };
    const proven = { ...full, email: person.emailProven ? person.email : null, phone: person.phoneProven ? parts.phone : null };
    let found = proven.email || proven.phone ? await findFormDuplicateLead(tenantId, proven, tx) : null;
    // A rule of the workspace that forbids a second lead also counts for what isn't proven: the insert would be refused.
    if (!found) { const said = await findFormDuplicateLead(tenantId, full, tx); if (said && (said.blocking || person.matchSaid)) found = said; }
    if (found) {
      if (!(await fillLead(tx, actor, found.id, person, accountId))) words = `${words}\n${NOT_CONFIRMED}`;
      const lead = await currentLead(tenantId, found.id, tx);
      await bestEffort(tx, "portal_timeline", (client) => note(client!, actor, found!.id, null, words));
      await keep(lead?.id ?? found.id);
      return { leadId: lead?.id ?? found.id, ownerId: lead?.ownerId ?? null, isNew: false };
    }
    const now = new Date().toISOString(), id = randomUUID();
    const owner = person.partnerUserId ?? settings.lead.ownerId ?? null;
    const created = await insertReturning<Record<string, any> & { id: string }>("Lead", {
      id, tenantId, objectId: await getObjectId(actor as never, "lead", tx), ...full, phoneCountryCode: parts.phoneCountryCode, phoneNational: parts.phoneNational,
      score: ruleScoreForLead(await loadActiveLeadScoringRules(tenantId, tx), full), tags: [], ...(owner ? { ownerId: owner } : {}), createdBy: null, createdAt: now, updatedAt: now,
    }, 'id, name, email, phone, company, source, status, score, tags, "createdBy", "createdAt", "updatedAt", "ownerId"', tx);
    if (person.custom && Object.keys(person.custom).length) await bestEffort(tx, "portal_lead_fields", (client) => saveCustomFieldValues(tenantId, "LEAD", id, null, person.custom, client, SKIP_WRONG));
    await writeAuditRow(actor as never, { action: "CREATE", entityType: "LEAD", entityId: id, after: created }, tx);
    const assigned = owner ? null : await bestEffort(tx, "portal_lead_distribution", () => distributeRecord(actor as never, "LEAD", id, created, unit));
    const lead = { ...created, ownerId: assigned?.assignedUserId ?? created.ownerId ?? null };
    await bestEffort(tx, "portal_timeline", (client) => note(client!, actor, id, null, words));
    await bestEffort(tx, "portal_lead_webhook", (client) => enqueueWebhookEvent(tenantId, "LEAD_CREATED", lead, client));
    await keep(id, true);
    hooks.push(() => runLeadCreatedAfterCommit(actor as never, lead, { enquiryCall: true }));
    return { leadId: id, ownerId: lead.ownerId as string | null, isNew: true };
  });
  for (const hook of hooks) await backgroundStep("portal_lead_after", hook).catch(() => undefined);
  const campaign = person.campaign ?? {};
  if (cut(campaign.utm_source) || cut(campaign.utm_campaign)) {
    await recordAttributionTouch(actor as never, { recordType: "LEAD", recordId: result.leadId, channel: "FORM_SUBMISSION", source: cut(campaign.utm_source), medium: cut(campaign.utm_medium), campaign: cut(campaign.utm_campaign), metadata: { portalId: portal.id, ...campaign } }).catch(() => undefined);
  }
  return result;
}

/** Answers that belong to the lead, on the lead it already has, when it is this account's own; false when it isn't. */
export async function updateLeadFrom(tenantId: string, portal: PortalRef, leadId: string, person: Newcomer, accountId: string): Promise<boolean> {
  const actor = await standIn(tenantId, portal, []);
  return withTransaction({ id: actor.id, tenantId }, (tx) => fillLead(tx, actor, leadId, person, accountId));
}
