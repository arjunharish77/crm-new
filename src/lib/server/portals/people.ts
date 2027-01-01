import { randomUUID } from "node:crypto";
import { execute, query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { bestEffort } from "@/lib/db/transaction-safety";
import { cleanSource, type ChangeSource } from "@/lib/change-source";
import { MOST_NAME, tidySentLead } from "@/lib/record-input";
import type { PublicEntry } from "@/lib/public-entry";
import { changedSomething, customCaptureKey, newFields, ruleOf, sameValue, type CapturedField, type IncomingField } from "@/lib/capture/rules";
import type { CaptureSettings } from "@/lib/capture/settings";
import type { PortalSettings } from "@/lib/portals/settings";
import { saveCustomFieldValues } from "@/lib/repositories/custom-field-values-postgres";
import { ensureSystemActivityType } from "@/lib/repositories/activities-postgres";
import type { CreateUnitOfWork } from "@/lib/repositories/create-unit-of-work";
import { getObjectId, insertReturning } from "@/lib/repositories/forms-postgres";
import { resolveLeadStatusForWrite } from "@/lib/repositories/lead-statuses-postgres";
import { runLeadCreatedAfterCommit } from "@/lib/repositories/leads-postgres";
import { writeAuditRow } from "@/lib/server/audit-write";
import { backgroundStep } from "@/lib/server/background-step";
import { findLead, followUpRepeat, lockPerson, mayCorrect, recordCapture, saidBefore, saysNothingNew, updateKnownLead, type CaptureOrigin, type LeadCapture } from "@/lib/server/capture/capture";
import { cleanLead } from "@/lib/server/capture/incoming";
import { loadCaptureSettings } from "@/lib/server/capture/settings";
import { distributeRecord } from "@/lib/server/distribution-engine";
import { loadActiveLeadScoringRules, ruleScoreForLead } from "@/lib/server/lead-rule-score";
import { recordAttributionTouch } from "@/lib/server/marketing-journeys";
import { tenantPhoneColumns } from "@/lib/server/phone";
import { enqueueWebhookEvent } from "@/lib/server/webhook-outbox";
import { activeStandIn } from "@/lib/server/stand-in";
import { entryOriginOf, withEntryOrigin } from "@/lib/server/entry-origin";
import { spendVisitorProof, type Proof } from "@/lib/server/visitor-codes/engine";

// The people of a portal in the CRM: which lead an account belongs to, and under whose name the CRM's own records are
// written. A visitor is never a CRM user, so what they cause is written by a stand-in (the lead's owner, or an
// admin) and marked "Portal: <name>".

export type PortalRef = { id: string; name: string };
export type StandIn = { id: string; tenantId: string; isTenantAdmin: true; changeSource: ChangeSource; /** What they do comes from an enquiry (lib/public-entry.ts). */ publicEntry?: PublicEntry };
export const portalSource = (portal: PortalRef): ChangeSource => ({ kind: "PORTAL", id: portal.id, label: portal.name });

/** E.164, or null when it isn't a phone number. */
export async function phoneFor(tenantId: string, value: unknown, client?: Queryable): Promise<string | null> {
  try { return (await tenantPhoneColumns(tenantId, value, client)).phone; } catch { return null; }
}

export async function standIn(tenantId: string, portal: PortalRef, preferred: Array<string | null | undefined>, client?: Queryable): Promise<StandIn> {
  const id = await activeStandIn(tenantId, preferred, client);
  if (!id) throw new Error("PORTAL_NOBODY_ACTIVE");
  return { id, tenantId, isTenantAdmin: true, changeSource: portalSource(portal) };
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
  /** Sent without signing in. `proof`: the code they proved their address with, used up in the same transaction; null without one. */
  enquiry?: { proof: Proof | null };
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
 * What the person said, on a lead that is there, by the workspace's capture rules. Only for the person whose lead it is:
 * they proved the lead's own email or phone, or signing up made this lead. Anybody can type somebody else's address, so
 * without that nothing changes and it is only noted. An address or number that wasn't proven never replaces one, and an
 * unproven address is never filled in. Status, source and owner are never touched.
 */
async function captureOnLead(unit: CreateUnitOfWork, actor: StandIn, settings: CaptureSettings, leadId: string, person: Newcomer, matchedBy: string | null, options: { accountId?: string; externalId?: string } = {}): Promise<{ capture: LeadCapture; origin: CaptureOrigin; theirs: boolean } | null> {
  const { tx } = unit, { tenantId } = actor;
  const before = await queryOne<{ name: string | null; email: string | null; phone: string | null; company: string | null }>(`select name, email, phone, company from "Lead" where "tenantId" = $1 and id = $2 for no key update`, [tenantId, leadId], tx);
  if (!before) return null;
  const theirs = await isTheirs(tenantId, { id: leadId, ...before }, person, options.accountId, tx);
  const cleaned = await cleanLead(tenantId, { name: cut(person.name), email: person.email, phone: person.phone, company: cut(person.company), customFields: person.custom }, { lenient: true, mode: { parentsFromWriteOnly: true } }, tx);
  const origin: CaptureOrigin = { way: "PORTAL", externalId: options.externalId ?? null, lenient: true };
  const kept = (fields: IncomingField[]): CapturedField[] => fields.map(({ key, label, value, invalid }) => ({ key, label, value, outcome: invalid ? "INVALID" : "KEPT" }));
  if (!theirs) return { capture: { result: "UNCHANGED", leadId, fields: kept(cleaned.incoming), matchedBy, ownerId: null, lead: null, left: cleaned.left }, origin, theirs };
  const loose = person.emailProven ? [] : cleaned.incoming.filter((field) => field.key === "email" && !sameValue("email", field.value, before.email));
  // The custom answers are only the changed ones; a name or number comes along each time, so there the rules decide.
  const said = new Map([...(options.externalId ? await saidBefore(tx, tenantId, { leadId }, options.externalId) : [])].filter(([key]) => customCaptureKey(key)));
  // It is their own lead: a number they didn't prove may be its first one, but never takes the place of another.
  origin.own = { lead: { ...mayCorrect(said), ...(!person.phoneProven && ruleOf("phone", settings.lead.rules) === "OVERWRITE" ? { phone: "IF_EMPTY" as const } : {}) } };
  const capture = await updateKnownLead({ actor, origin, settings, unit, said, lead: {}, leadId, matchedBy, cleaned: { ...cleaned, incoming: cleaned.incoming.filter((field) => !loose.includes(field)) } });
  return { capture: { ...capture, fields: [...capture.fields, ...kept(loose)] }, origin, theirs };
}

/**
 * The lead for somebody who signed up, sent an enquiry or was entered by a partner: one the workspace already has (by
 * its own duplicate rules), or a new one, assigned like any other new lead. `words`: what the timeline says.
 */
export async function leadFor(tenantId: string, portal: PortalRef, settings: PortalSettings, person: Newcomer, words: string, accountId?: string): Promise<{ leadId: string; ownerId: string | null; isNew: boolean }> {
  const actor = await standIn(tenantId, portal, [settings.lead.ownerId]);
  if (person.enquiry) actor.publicEntry = { source: "PORTAL", sourceId: portal.id, provenBy: person.enquiry.proof?.channel ?? null };
  const hooks: Array<() => Promise<unknown>> = [];
  // An enquiry without a code: whatever it sets off counts against the day's number, now and later (entry-hold.ts).
  const entry = entryOriginOf(actor.publicEntry);
  const result = await withEntryOrigin(entry, () => withTransaction({ id: actor.id, tenantId }, async (tx) => {
    const unit: CreateUnitOfWork = { tx, afterCommit: hooks }, rules = await loadCaptureSettings(tenantId, tx);
    if (person.enquiry?.proof) await spendVisitorProof(tx, { kind: "PORTAL", tenantId }, person.enquiry.proof);
    // Two sign-ups of one person at once make one lead.
    await query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`portal-lead:${tenantId}:${person.email ?? person.phone ?? person.name}`], tx);
    // Asked twice for one account at once: the second gets the first one's lead.
    if (accountId) {
      const account = await queryOne<{ leadId: string | null }>(`select "leadId" from "PortalAccount" where "tenantId" = $1 and id = $2 for update`, [tenantId, accountId], tx);
      const known = await currentLead(tenantId, account?.leadId ?? null, tx);
      if (known) return { leadId: known.id, ownerId: known.ownerId, isNew: false };
    }
    await lockPerson(tx, tenantId, person);
    const keep = async (leadId: string, made = false) => { if (accountId) await execute(`update "PortalAccount" set "leadId" = $3, source = case when $4 then source || jsonb_build_object('madeLeadId', $3::text) else source end, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, accountId, leadId, made], tx); };
    const source = settings.lead.source.trim() || "Portal";
    const statusKey = settings.lead.statusId ? (await queryOne<{ key: string }>(`select key from "LeadStatusDefinition" where "tenantId" = $1 and id = $2 and "isActive"`, [tenantId, settings.lead.statusId], tx))?.key : null;
    const status = await resolveLeadStatusForWrite(tenantId, statusKey ?? null, null, tx);
    const parts = await tenantPhoneColumns(tenantId, person.phone, tx).catch(() => ({ phone: null, phoneCountryCode: null, phoneNational: null }));
    // What every new lead goes by (lib/record-input.ts): this one is written here and not by createLeadForTenant.
    const { values } = tidySentLead({ name: cut(person.name), email: person.email, company: cut(person.company), source });
    const name = values.name ?? values.email?.slice(0, MOST_NAME) ?? parts.phone ?? "Portal visitor";
    const full = { name, email: values.email ?? null, phone: parts.phone, company: values.company ?? null, source: values.source ?? "Portal", status };
    const proven = { ...full, email: person.emailProven ? person.email : null, phone: person.phoneProven ? parts.phone : null };
    let found = proven.email || proven.phone ? await findLead(tenantId, proven, tx) : null;
    // A rule of the workspace that forbids a second lead also counts for what isn't proven: the insert would be refused.
    if (!found) { const said = await findLead(tenantId, full, tx); if (said && (said.blocking || person.matchSaid)) found = said; }
    if (found) {
      const came = await captureOnLead(unit, actor, rules, found.id, person, found.matchedBy, { accountId });
      if (came) {
        await recordCapture(tx, { actor, tenantId, origin: came.origin, lead: came.capture, note: came.theirs ? words : `${words}\n${NOT_CONFIRMED}` });
        // Whoever works on it hears of an enquiry or a submission itself; here only a lead nobody has is shared out again.
        followUpRepeat(unit, { actor, origin: came.origin, settings: rules, leadId: found.id, told: true });
      }
      const lead = await currentLead(tenantId, found.id, tx);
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
    const { incoming, left } = await cleanLead(tenantId, { ...full, source: null, status: null, name: cut(person.name), email: person.email, customFields: person.custom }, { lenient: true, mode: { parentsFromWriteOnly: true } }, tx);
    await recordCapture(tx, { actor, tenantId, origin: { way: "PORTAL" }, lead: { result: "CREATED", leadId: id, fields: newFields(incoming), matchedBy: null, left }, note: words });
    await bestEffort(tx, "portal_lead_webhook", (client) => enqueueWebhookEvent(tenantId, "LEAD_CREATED", lead, client));
    await keep(id, true);
    hooks.push(() => runLeadCreatedAfterCommit(actor as never, lead, { enquiryCall: true }));
    return { leadId: id, ownerId: lead.ownerId as string | null, isNew: true };
  }));
  await withEntryOrigin(entry, async () => { for (const hook of hooks) await backgroundStep("portal_lead_after", hook).catch(() => undefined); });
  const campaign = person.campaign ?? {};
  if (cut(campaign.utm_source) || cut(campaign.utm_campaign)) {
    await recordAttributionTouch(actor as never, { recordType: "LEAD", recordId: result.leadId, channel: "FORM_SUBMISSION", source: cut(campaign.utm_source), medium: cut(campaign.utm_medium), campaign: cut(campaign.utm_campaign), metadata: { portalId: portal.id, ...campaign } }).catch(() => undefined);
  }
  return result;
}

/** Answers of something that was sent in, on the lead it already has, when it is this account's own; false when it isn't. */
export async function updateLeadFrom(tenantId: string, portal: PortalRef, leadId: string, person: Newcomer, accountId: string, sent: { id: string; words: string }): Promise<boolean> {
  const actor = await standIn(tenantId, portal, []), afterCommit: CreateUnitOfWork["afterCommit"] = [];
  const theirs = await withTransaction({ id: actor.id, tenantId }, async (tx) => {
    const externalId = `submission:${sent.id}`, came = await captureOnLead({ tx, afterCommit }, actor, await loadCaptureSettings(tenantId, tx), leadId, person, null, { accountId, externalId });
    const fields = came?.capture.fields ?? [], news = changedSomething(fields) || fields.some((field) => customCaptureKey(field.key));
    if (came && news && !(await saysNothingNew(tx, tenantId, { leadId }, externalId, fields))) await recordCapture(tx, { actor, tenantId, origin: came.origin, lead: came.capture, note: sent.words });
    return !!came?.theirs;
  });
  for (const hook of afterCommit) await backgroundStep("portal_lead_after", async () => { await hook(); }).catch(() => undefined);
  return theirs;
}
