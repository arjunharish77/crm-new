import { queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import type { CreateUnitOfWork } from "@/lib/repositories/create-unit-of-work";
import { createLeadForTenant } from "@/lib/repositories/leads-postgres";
import { MOST_NAME } from "@/lib/lead-limits";
import { backgroundStep } from "@/lib/server/background-step";
import { captureOpportunity, findLead, followUpRepeat, lockPerson, recordCapture, updateKnownLead, type CaptureOrigin, type LeadCapture, type OpportunityCapture } from "@/lib/server/capture/capture";
import { cleanLead, incomingToNew } from "@/lib/server/capture/incoming";
import { loadCaptureSettings } from "@/lib/server/capture/settings";
import type { CapturedField } from "@/lib/capture/rules";
import { newFields } from "@/lib/capture/rules";
import { currentLead, NOT_CONFIRMED, noteOnLead } from "@/lib/server/portals/people";
import { activeStandIn } from "@/lib/server/stand-in";
import { errorDetail, logEvent } from "@/lib/server/logger";
import type { Proof } from "./codes";
import { hashOf, isToken } from "./codes";
import { pageSource, type PageRow } from "./pages";

// Who a visitor is in the CRM. Somebody with a link we sent is that lead. Anybody else proves an email or a phone
// number and becomes a lead under the workspace's capture rules: only what they proved finds a lead that is there and
// may change it. Everything is written by a stand-in and marked "Booking page: <name>".

/** `bulkCreate`: they booked a time, so neither a first call rule nor the voice bot calls them now. */
export type Actor = { id: string; tenantId: string; isTenantAdmin: true; bulkCreate: true; changeSource: ReturnType<typeof pageSource> };
export async function actorFor(tenantId: string, page: { name: string }, preferred: Array<string | null | undefined>, client?: Queryable): Promise<Actor> {
  const id = await activeStandIn(tenantId, preferred, client);
  if (!id) throw new Error("BOOKING_NOBODY_ACTIVE");
  return { id, tenantId, isTenantAdmin: true, bulkCreate: true, changeSource: pageSource(page) };
}
export const noteOnTimeline = async (tenantId: string, page: { name: string }, leadId: string, opportunityId: string | null, words: string, key: string) => {
  const hash = hashOf(`booking-note:${key}`);
  await backgroundStep("booking_timeline", async () => noteOnLead((await actorFor(tenantId, page, [])) as never, leadId, opportunityId, words, `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`)).catch(() => undefined);
};

// ---- With a link from the CRM -------------------------------------------------------------------------------------------
export type KnownVisitor = { leadId: string; opportunityId: string | null; ownerId: string | null; name: string; email: string | null; phone: string | null };
/** The lead a link belongs to, on the page it was made for. */
export async function visitorByLink(page: Pick<PageRow, "tenantId" | "id">, token: string | undefined | null, client?: Queryable): Promise<KnownVisitor | null> {
  if (!isToken(token)) return null;
  const link = await queryOne<{ leadId: string; opportunityId: string | null }>(`select "leadId", "opportunityId" from "BookingLink" where "tenantId" = $1 and "pageId" = $2 and "tokenHash" = $3 and "expiresAt" > now()`, [page.tenantId, page.id, hashOf(token)], client);
  const now = link ? await currentLead(page.tenantId, link.leadId, client) : null;
  const lead = now ? await queryOne<{ name: string | null; email: string | null; phone: string | null }>(`select name, email, phone from "Lead" where "tenantId" = $1 and id = $2`, [page.tenantId, now.id], client) : null;
  return link && now && lead ? { leadId: now.id, ownerId: now.ownerId, opportunityId: link.opportunityId, name: lead.name?.trim() ?? "", email: lead.email?.trim() || null, phone: lead.phone?.trim() || null } : null;
}
/** The first time it is opened is noted. Answers with the seconds it still lasts. */
export const markLinkUsed = async (page: Pick<PageRow, "tenantId" | "id">, token: string) => (await queryOne<{ left: number }>(`update "BookingLink" set "usedAt" = coalesce("usedAt", now()) where "tenantId" = $1 and "pageId" = $2 and "tokenHash" = $3 and "expiresAt" > now() returning extract(epoch from "expiresAt" - now())::int as left`, [page.tenantId, page.id, hashOf(token)]))?.left ?? null;

/** A name that is an address or a number isn't one to greet with. */
export const firstNameOf = (name: string) => { const first = name.split(/\s+/)[0] ?? ""; return /^[\p{L}\p{M}.'’-]{1,40}$/u.test(first) ? first : ""; };

/** What a known visitor added because the lead had none. The number may be the lead's first; an email nobody proved is only written down. */
export async function addWhatWasMissing(unit: CreateUnitOfWork, actor: Actor, page: PageRow, known: KnownVisitor, given: { phone: string | null; email: string | null }): Promise<void> {
  const lead = { ...(known.phone ? {} : { phone: given.phone }), ...(known.email ? {} : { email: given.email }) };
  if (!Object.values(lead).some(Boolean)) return;
  const { tenantId } = page, settings = await loadCaptureSettings(tenantId, unit.tx), origin: CaptureOrigin = { ...originOf(page), unproven: ["email"], own: { lead: { phone: "IF_EMPTY" } } };
  const cleaned = await cleanLead(tenantId, lead, { lenient: true }, unit.tx);
  const capture = await updateKnownLead({ actor, origin, settings, unit, lead: {}, leadId: known.leadId, matchedBy: "the link we sent", cleaned });
  await recordCapture(unit.tx, { actor, tenantId, origin, lead: capture });
}

// ---- Somebody who proved an address -----------------------------------------------------------------------------------------
export type Newcomer = { name: string; email: string; phone: string; proof: Proof };
export type Found = { id: string; matchedBy: string; ownerId: string | null; /** They proved an address of this lead. */ isProven: boolean };
// "FORM" is the nearest way there is for something somebody filled in on a public page; the label says which page.
const originOf = (page: PageRow): CaptureOrigin => ({ way: "FORM", lenient: true });

/** The lead they are already, or null. Takes the lock of one person first, so that two bookings of somebody new make one lead. */
export async function findVisitor(tx: Queryable, page: PageRow, person: Newcomer): Promise<Found | null> {
  const { tenantId } = page, { email, phone } = person, isEmail = person.proof.channel === "EMAIL";
  await lockPerson(tx, tenantId, { email, phone });
  const all = { name: person.name, email, phone }, proven = { name: person.name, email: isEmail ? email : null, phone: isEmail ? null : phone };
  let found = await findLead(tenantId, proven, tx), isProven = !!found;
  if (found) {
    // A duplicate rule may also go by the name: only the lead's own address or number makes it theirs.
    const lead = await queryOne<{ email: string | null; phone: string | null }>(`select email, phone from "Lead" where "tenantId" = $1 and id = $2`, [tenantId, found.id], tx);
    isProven = isEmail ? lead?.email?.trim().toLowerCase() === email : !!lead?.phone && lead.phone.replace(/\D/g, "") === phone.replace(/\D/g, "");
    if (!isProven && !found.blocking) found = null;
  }
  // A rule of the workspace that forbids a second lead also counts for what isn't proven: a new one would be refused.
  if (!found) { const said = await findLead(tenantId, all, tx); if (said?.blocking) { found = said; isProven = false; } }
  const now = found ? await currentLead(tenantId, found.id, tx) : null;
  return found && now ? { id: now.id, matchedBy: found.matchedBy, ownerId: now.ownerId, isProven } : null;
}

/** Writes them down as a lead: a new one for whoever holds the booking, or the one that is there by the capture rules. */
export async function captureVisitor(unit: CreateUnitOfWork, actor: Actor, page: PageRow, person: Newcomer, found: Found | null, hostId: string): Promise<{ leadId: string; opportunityId: string | null }> {
  const { tx } = unit, { tenantId } = page, settings = await loadCaptureSettings(tenantId, tx), isEmail = person.proof.channel === "EMAIL", origin: CaptureOrigin = { ...originOf(page), unproven: [isEmail ? "phone" : "email"] };
  const cleaned = await cleanLead(tenantId, { name: person.name, email: person.email, phone: person.phone, ...(found ? {} : { source: `Booking page: ${page.name}` }) }, { lenient: true }, tx);
  let lead: LeadCapture;
  if (!found) {
    const made = await createLeadForTenant(actor as never, { ...cleaned.payload, name: cleaned.payload.name ?? person.email.slice(0, MOST_NAME) }, null, unit, { ownerId: hostId });
    lead = { result: "CREATED", leadId: made.id, fields: newFields(incomingToNew(cleaned)), matchedBy: null, ownerId: hostId, lead: null, left: cleaned.left };
  } else if (found.isProven) lead = await updateKnownLead({ actor, origin, settings, unit, lead: {}, leadId: found.id, matchedBy: found.matchedBy, cleaned });
  else lead = { result: "UNCHANGED", leadId: found.id, fields: cleaned.incoming.map(({ key, label, value, invalid }): CapturedField => ({ key, label, value, outcome: invalid ? "INVALID" : "KEPT" })), matchedBy: found.matchedBy, ownerId: found.ownerId, lead: null, left: cleaned.left };
  const opportunity = page.settings.opportunityTypeId && (!found || found.isProven) ? await enquiry(unit, actor, page, lead.leadId, page.settings.opportunityTypeId, !found, found?.ownerId ?? hostId) : null;
  await recordCapture(tx, { actor, tenantId, origin, lead, opportunity, note: found && !found.isProven ? NOT_CONFIRMED : null });
  // Whoever works on it hears of the booking itself; here only a lead nobody has is shared out again.
  if (found) followUpRepeat(unit, { actor, origin, settings, leadId: found.id, told: true });
  return { leadId: lead.leadId, opportunityId: opportunity?.opportunityId ?? null };
}
/** The opportunity that goes with it. One that can't be made never costs somebody their booking. */
async function enquiry(unit: CreateUnitOfWork, actor: Actor, page: PageRow, leadId: string, typeId: string, alwaysNew: boolean, ownerId: string): Promise<OpportunityCapture | null> {
  const { tx } = unit, hooks = unit.afterCommit.length, settings = await loadCaptureSettings(page.tenantId, tx);
  await tx.query("savepoint booking_enquiry");
  try {
    const made = await captureOpportunity({ actor, origin: originOf(page), settings, unit, leadId, typeId, opportunity: {}, alwaysNew, standInTitle: `Booking page: ${page.name}`, ownerId });
    await tx.query("release savepoint booking_enquiry");
    return made;
  } catch (error) {
    await tx.query("rollback to savepoint booking_enquiry");
    unit.afterCommit.length = hooks;
    logEvent("warn", "booking_enquiry_not_made", { tenantId: page.tenantId, pageId: page.id, error: errorDetail(error) });
    return null;
  }
}

/** Runs `work` in one transaction and then what has to follow the commit. */
export async function inOneGo<T>(tenantId: string, work: (unit: CreateUnitOfWork) => Promise<T>): Promise<T> {
  const afterCommit: CreateUnitOfWork["afterCommit"] = [], result = await withTransaction({ id: "", tenantId }, (tx) => work({ tx, afterCommit }));
  for (const hook of afterCommit) await backgroundStep("booking_after", async () => { await hook(); }).catch(() => undefined);
  return result;
}
