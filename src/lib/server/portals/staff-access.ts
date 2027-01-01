import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { execute, jsonbParam, query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { ACCESS_TOKEN, HANDOVER_SECONDS, SIGN_IN_LINK_HOURS, SIGN_IN_LINK_PATH, STAFF_MINUTES, STAFF_PATH, staffLink, type StaffMode } from "@/lib/portals/staff-access";
import { placesOf } from "@/lib/portals/document";
import { packOf } from "@/lib/portals/packs";
import type { SiteProgramme } from "@/lib/portals/site-types";
import { getLeadForTenant } from "@/lib/repositories/leads-postgres";
import { AccessDeniedError } from "@/lib/server/module-access-error";
import { connectionOf } from "@/lib/server/client-ip";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { assertPortals, findPortal, type PortalUser } from "./access";
import { ACCOUNT_COLS, agreeInput, agreements, EMAIL, openSession, provenBy, waitingFor, type SignedIn } from "./accounts";
import { programmes } from "./catalogue";
import { PortalError, portalInputError } from "./errors";
import { accountPageLink } from "./mail";
import { currentLead, ownLeadId, phoneFor, portalSource } from "./people";
import { hashToken, isTester, partnerWithEmail, shownAccount, siteForPortal, type AccountRow, type Origin, type SiteContext } from "./site";
import { openSubmission } from "./staff";
import { endStaffSession, mayFillIn, mayMakeLinks, STAFF_COOKIE, staffSession, whyNot, type StaffSession } from "./staff-session";
import { logPortal } from "./store";
import { addEvent, count, submissionById } from "./submission-row";
import { startForms, startSubmission } from "./submissions";
import { accountById } from "./sync";

// Staff on somebody's part of a portal (docs/crm/PORTALS_2_PLAN.md, decisions 14 to 16): a link that signs a person in
// without a code, looking at the portal as they see it, and filling something in for them. Only a hash of a token is
// kept; the token itself is in the answer to whoever asked for it, once, and never in a log or a record.

const nameOf = (user: PortalUser) => user.name?.trim() || user.email || "";
/** A person of this workspace who is here themselves: not a partner, not "view as" of the CRM, not an AI app. */
function assertThemselves(user: PortalUser) {
  if (user.isPartner) throw new AccessDeniedError("Partners can't do this.");
  if (user.isImpersonating) throw new AccessDeniedError("You are signed in as somebody else. Go back to your own account to do this.");
  if (user.changeSource && ["AI_APP", "AI_AGENT"].includes(user.changeSource.kind)) throw new AccessDeniedError("An AI app can't do this. Do it in the CRM.");
}
async function assertLinks(user: PortalUser): Promise<string> {
  const tenantId = await assertPortals(user);
  assertThemselves(user);
  if (!mayMakeLinks(user)) throw new AccessDeniedError("Only a workspace admin can make a sign-in link.");
  return tenantId;
}
async function notTooMany(limits: Array<[key: string, limit: number, seconds: number]>) {
  for (const [key, limit, windowSeconds] of limits) if (!(await checkRateLimit({ key: `portal-access:${key}`, limit, windowSeconds })).allowed) throw new PortalError("That's a lot in a short time. Try again later.", 429);
}
/** The portal as the person reaches it now, or why nobody can. */
async function openSite(tenantId: string, portalId: string, account: Pick<AccountRow, "isTest" | "email" | "phone">): Promise<SiteContext> {
  const site = await siteForPortal(tenantId, portalId, account.isTest);
  if (!site) throw new PortalError(account.isTest ? "The test version of this portal has no address or no version yet." : "This portal has no live address or no live version yet.", 409);
  if (!account.isTest && site.portal.status === "PAUSED") throw new PortalError("This portal is closed at the moment. Open it first.", 409);
  if (account.isTest && !(await isTester({ tenantId, portalId }, account))) throw new PortalError("Only testers can open the test version. Add this person's address to the testers first.", 409);
  return site;
}
const NOT_ACTIVE: Partial<Record<AccountRow["status"], string>> = { BLOCKED: "This person is blocked on this portal. Unblock them first.", ERASED: "This person's data was erased." };
async function personAccount(tenantId: string, accountId: string): Promise<AccountRow> {
  const account = await accountById(tenantId, accountId);
  if (!account || account.kind !== "PERSON") throw new PortalError("This person doesn't have an account of their own on this portal.", 404);
  if (account.status !== "ACTIVE") throw new PortalError(NOT_ACTIVE[account.status]!, 409);
  return account;
}
const newToken = () => randomBytes(32).toString("base64url");

// ---- An account for a lead that has none ----------------------------------------------------------------------------
/** The lead's account on the live portal. Made the way a partner's entry makes one: the address isn't proven yet. */
async function accountForLead(user: PortalUser, portalId: string, leadId: string): Promise<AccountRow> {
  const tenantId = user.tenantId!, seen = await getLeadForTenant(user as never, leadId);
  const lead = seen ? await queryOne<{ id: string; name: string | null; email: string | null; phone: string | null }>(`select id, name, email, phone from "Lead" where "tenantId" = $1 and id = $2 and "deletedAt" is null`, [tenantId, leadId]) : null;
  if (!lead) throw new PortalError("This lead isn't there, or you can't open it.", 404);
  await findPortal(tenantId, portalId);
  const usable = (row: AccountRow) => { if (row.status !== "ACTIVE") throw new PortalError(NOT_ACTIVE[row.status]!, 409); return row; };
  // Only one that is the lead's own: somebody else who typed this lead's phone number can be tied to it too.
  const theirs = async (client?: Queryable) => {
    const tied = await query<AccountRow>(`select ${ACCOUNT_COLS} from "PortalAccount" a where a."tenantId" = $1 and a."portalId" = $2 and not a."isTest" and a.kind = 'PERSON' and a."leadId" = $3 and a.status <> 'ERASED' order by a."createdAt" limit 50`, [tenantId, portalId, lead.id], client);
    for (const row of tied) if (await ownLeadId(tenantId, row, lead.id, client)) return row;
    return null;
  };
  const known = await theirs();
  if (known) return usable(known);
  const email = lead.email?.trim().toLowerCase() ?? "";
  if (!EMAIL.test(email)) throw new PortalError("This lead has no account on this portal and no email address to make one with. Add the email address to the lead first.", 409);
  if (await partnerWithEmail(tenantId, email)) throw new PortalError("This email address belongs to a partner, so it can't be a person's account.", 409);
  const phone = lead.phone ? await phoneFor(tenantId, lead.phone) : null, site = { tenantId, portalId, isTest: false }, code = { channel: "EMAIL" as const, destination: email };
  return withTransaction({ id: user.id, tenantId }, async (tx) => {
    // The same lock as signing up and a partner's entry: one account per address.
    await query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`portal-account:${portalId}:false:${email}`], tx);
    const found = (await theirs(tx)) ?? (await provenBy(site, code, tx)) ?? (await waitingFor(site, code, tx));
    if (found) {
      usable(found);
      if (found.kind !== "PERSON") throw new PortalError("This email address belongs to a partner, so it can't be a person's account.", 409);
      if (found.leadId && (await currentLead(tenantId, found.leadId, tx))?.id !== lead.id) throw new PortalError("Another lead's account on this portal uses this email address.", 409);
      if (found.leadId !== lead.id) await execute(`update "PortalAccount" set "leadId" = $3, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, found.id, lead.id], tx);
      return { ...found, leadId: lead.id };
    }
    return (await queryOne<AccountRow>(`insert into "PortalAccount" as a (id, "tenantId", "portalId", "isTest", kind, name, email, phone, "leadId", source) values ($1, $2, $3, false, 'PERSON', $4, $5, $6, $7, $8::jsonb) returning ${ACCOUNT_COLS}`,
      [randomUUID(), tenantId, portalId, lead.name?.trim().slice(0, 120) || email, email, phone, lead.id, jsonbParam({ byStaff: true, forLeadId: lead.id })], tx))!;
  });
}

// ---- The sign-in link -----------------------------------------------------------------------------------------------
const LIVE_LINK = `"kind" = 'SIGN_IN' and "usedAt" is null and "revokedAt" is null and "expiresAt" > now()`;
export type SignInLink = { createdAt: Date; createdByName: string; expiresAt: Date };
/** The link that would still work, without the link itself: that was shown once. */
export async function signInLink(user: PortalUser, accountId: string): Promise<{ link: SignInLink | null; hours: number }> {
  const tenantId = await assertLinks(user);
  return { link: await queryOne<SignInLink>(`select "createdAt", "createdByName", "expiresAt" from "PortalAccess" where "tenantId" = $1 and "accountId" = $2 and ${LIVE_LINK}`, [tenantId, accountId]), hours: SIGN_IN_LINK_HOURS };
}
export async function makeSignInLink(user: PortalUser, accountId: string): Promise<{ url: string; expiresAt: Date; hours: number; accountId: string }> {
  const tenantId = await assertLinks(user), account = await personAccount(tenantId, accountId), site = await openSite(tenantId, account.portalId, account);
  await notTooMany([[`link:${accountId}`, 10, 3600], [`link-by:${user.id}`, 60, 3600]]);
  const token = newToken(), id = randomUUID();
  const made = await withTransaction({ id: user.id, tenantId }, async (tx) => {
    // The account first, here and when it is used or blocked: one after another.
    const now = await queryOne<{ status: string }>(`select status from "PortalAccount" where "tenantId" = $1 and id = $2 for update`, [tenantId, accountId], tx);
    if (now?.status !== "ACTIVE") throw new PortalError(NOT_ACTIVE.BLOCKED!, 409);
    await execute(`update "PortalAccess" set "revokedAt" = now() where "tenantId" = $1 and "accountId" = $2 and "kind" = 'SIGN_IN' and "usedAt" is null and "revokedAt" is null`, [tenantId, accountId], tx);
    const row = await queryOne<{ expiresAt: Date }>(`insert into "PortalAccess" (id, "tenantId", "portalId", "accountId", "isTest", "kind", "tokenHash", "expiresAt", "createdBy", "createdByName") values ($1, $2, $3, $4, $5, 'SIGN_IN', $6, now() + make_interval(hours => $7), $8, $9) returning "expiresAt"`,
      [id, tenantId, account.portalId, accountId, account.isTest, hashToken(token), SIGN_IN_LINK_HOURS, user.id, nameOf(user)], tx);
    await logPortal(tx, user, tenantId, account.portalId, "LINK_MADE", null, { accountId, accessId: id, ...(account.leadId ? { leadId: account.leadId } : {}), ...(account.isTest ? { test: true } : {}) });
    return row!;
  });
  return { url: staffLink(site.origin, SIGN_IN_LINK_PATH, token), expiresAt: made.expiresAt, hours: SIGN_IN_LINK_HOURS, accountId };
}
export async function makeSignInLinkForLead(user: PortalUser, portalId: string, raw: unknown) {
  await assertLinks(user);
  const { leadId } = leadInput(raw);
  await notTooMany([[`link-by:${user.id}`, 60, 3600]]);
  return makeSignInLink(user, (await accountForLead(user, portalId, leadId)).id);
}
const leadInput = (raw: unknown) => { const checked = z.object({ leadId: z.string().min(1, "Choose a lead").max(64) }).safeParse(raw); if (!checked.success) throw portalInputError(checked.error, "Choose a lead."); return checked.data; };
export async function cancelSignInLink(user: PortalUser, accountId: string) {
  const tenantId = await assertLinks(user);
  await withTransaction({ id: user.id, tenantId }, async (tx) => {
    const gone = await query<{ id: string; portalId: string }>(`update "PortalAccess" set "revokedAt" = now() where "tenantId" = $1 and "accountId" = $2 and ${LIVE_LINK} returning id, "portalId"`, [tenantId, accountId], tx);
    for (const { id, portalId } of gone) await logPortal(tx, user, tenantId, portalId, "LINK_CANCELLED", null, { accountId, accessId: id });
  });
  return { ok: true };
}

const ended = () => new PortalError("This link has ended. Ask for a new one.", 410, { code: "LINK_ENDED" });
const useInput = z.object({ token: z.string().regex(ACCESS_TOKEN), agree: z.unknown().optional() });
/**
 * The button on the link's page. Somebody who never agreed to the privacy notice is asked first, and the link isn't
 * used up by that. The session and what is agreed to in it say that it began with a link, and whose.
 */
export async function signInWithLink(site: SiteContext, raw: unknown, about: { ip: string; userAgent: string | null }): Promise<{ signedIn: SignedIn } | { next: "CONSENT" }> {
  if (!(await checkRateLimit({ key: `portal-link-use:${site.portalId}:${connectionOf(about.ip)}`, limit: 30, windowSeconds: 600 })).allowed) throw new PortalError("Too many tries. Please wait a few minutes.", 429);
  const checked = useInput.safeParse(raw);
  if (!checked.success) throw ended();
  const args = [site.tenantId, site.portalId, site.isTest, hashToken(checked.data.token)], own = `"tenantId" = $1 and "portalId" = $2 and "isTest" = $3 and "tokenHash" = $4 and ${LIVE_LINK}`;
  const found = await queryOne<{ accountId: string; agreed: boolean }>(`select "accountId", exists (select 1 from "PortalConsent" c where c."tenantId" = $1 and c."accountId" = x."accountId" and c.kind = 'PRIVACY') as agreed from "PortalAccess" x where ${own}`, args);
  if (!found) throw ended();
  const agree = found.agreed ? null : agreeInput.safeParse(checked.data.agree ?? {});
  if (agree && checked.data.agree === undefined) { if (!(await stillIn(site, found.accountId))) throw ended(); return { next: "CONSENT" }; }
  if (agree && !agree.success) throw portalInputError(agree.error, "Check the marked fields.");
  const save = agree ? agreements(site, agree.data, about.ip) : null;
  const done = await withTransaction({ id: "", tenantId: site.tenantId }, async (tx) => {
    const account = await stillIn(site, found.accountId, tx);
    // Used up in one statement: of two who press at once, one gets in.
    const link = account ? await queryOne<{ id: string; createdBy: string; createdByName: string }>(`update "PortalAccess" set "usedAt" = now() where ${own} returning id, "createdBy", "createdByName"`, args, tx) : null;
    if (!account || !link) throw ended();
    const origin: Origin = { kind: "LINK", id: link.id, userId: link.createdBy, userName: link.createdByName };
    if (save) await save(tx, { id: account.id, origin });
    const session = await openSession(site, account.id, about, tx, origin);
    await logPortal(tx, { id: link.createdBy, tenantId: site.tenantId, name: "Whoever had the link", changeSource: portalSource(site.portal) }, site.tenantId, site.portalId, "LINK_USED", null, { accountId: account.id, accessId: link.id, madeBy: link.createdByName });
    return { ...session, account: shownAccount(account) };
  });
  await count(site, "SIGN_IN");
  return { signedIn: done };
}
/** The account may still come in: not blocked or erased, and on staging still a tester. Locked with a client. */
async function stillIn(site: SiteContext, accountId: string, client?: Queryable): Promise<AccountRow | null> {
  const account = await queryOne<AccountRow>(`select ${ACCOUNT_COLS} from "PortalAccount" a where a."tenantId" = $1 and a."portalId" = $2 and a."isTest" = $3 and a.id = $4 and a.kind = 'PERSON' and a.status = 'ACTIVE'${client ? " for update" : ""}`, [site.tenantId, site.portalId, site.isTest, accountId], client);
  return account && (!site.isTest || (await isTester(site, account))) ? account : null;
}

// ---- Looking and filling in -------------------------------------------------------------------------------------------
/** A way in for one minute or two, for the browser of whoever asked: the session begins on the portal's own address. */
async function handOver(user: PortalUser, account: AccountRow, mode: StaffMode, submissionId: string): Promise<{ url: string }> {
  const tenantId = user.tenantId!, refused = await whyNot(user, mode, account, submissionId);
  if (refused) throw new AccessDeniedError(refused);
  const site = await openSite(tenantId, account.portalId, account);
  await notTooMany([[`staff:${user.id}`, 100, 3600]]);
  const token = newToken();
  await execute(`insert into "PortalAccess" (id, "tenantId", "portalId", "accountId", "isTest", "kind", "submissionId", "tokenHash", "expiresAt", "createdBy", "createdByName") values ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(secs => $9), $10, $11)`,
    [randomUUID(), tenantId, account.portalId, account.id, account.isTest, mode, submissionId, hashToken(token), HANDOVER_SECONDS, user.id, nameOf(user)]);
  return { url: staffLink(site.origin, STAFF_PATH, token) };
}
export async function startView(user: PortalUser, submissionId: string) {
  assertThemselves(user);
  const row = await openSubmission(user, submissionId);
  return handOver(user, await personAccount(row.tenantId, row.accountId), "VIEW", row.id);
}
const NOT_NOW: Record<string, string> = {
  SUBMITTED: "This was sent in. Ask for a change first, then you can fill it in.", WAITING_CONFIRM: "The person has to check and confirm this now, so you can't change it.", WAITING_PAYMENT: "This is complete and waits for the payment, so it can't be changed.", WITHDRAWN: "This was withdrawn.", CLOSED: "This is closed.",
};
export async function startFill(user: PortalUser, submissionId: string) {
  assertThemselves(user);
  const row = await openSubmission(user, submissionId);
  if (NOT_NOW[row.status]) throw new PortalError(NOT_NOW[row.status], 409);
  return handOver(user, await personAccount(row.tenantId, row.accountId), "FILL", row.id);
}
async function assertFills(user: PortalUser, portalId: string) {
  const tenantId = await assertPortals(user);
  assertThemselves(user);
  if (!mayFillIn(user)) throw new AccessDeniedError("Your role can't change leads, so it can't fill something in for somebody.");
  const portal = await findPortal(tenantId, portalId), site = await openSite(tenantId, portalId, { isTest: false, email: null, phone: null });
  return { portal, site };
}
/** What can be started for somebody: the same forms and programmes as on the portal. */
export async function fillChoices(user: PortalUser, portalId: string): Promise<{ words: { one: string }; forms: Array<{ id: string; name: string }>; programmes: SiteProgramme[] | null }> {
  const { portal, site } = await assertFills(user, portalId), pack = packOf(portal.packKey);
  return { words: { one: pack.words.one }, forms: startForms(site).map(({ id, name }) => ({ id, name })), programmes: pack.key === "education" ? await programmes(site, null) : null };
}
/** Starts one for a lead, or finds the one that is there, and hands over to its form. */
export async function startNew(user: PortalUser, portalId: string, raw: unknown) {
  const { site } = await assertFills(user, portalId), { leadId } = leadInput(raw);
  await notTooMany([[`staff:${user.id}`, 100, 3600]]);
  const account = await accountForLead(user, portalId, leadId), staff: StaffSession = { id: "", mode: "FILL", submissionId: null, user, name: nameOf(user), until: new Date() };
  const { leadId: _leadId, ...wanted } = raw as Record<string, unknown>, made = await startSubmission(site, { ...account, staff }, { ...wanted, person: null }), row = await submissionById(user.tenantId!, made.id);
  if (!row || NOT_NOW[row.status]) throw new PortalError(`This person has this ${packOf(site.portal.packKey).words.one} already${row ? `, no. ${row.number}` : ""}. ${row ? NOT_NOW[row.status] : ""}`.trim(), 409);
  return { ...(await handOver(user, account, "FILL", made.id)), existing: made.existing, submissionId: made.id };
}

// ---- On the portal ------------------------------------------------------------------------------------------------------
/** The browser that was sent here: its session begins, and the token is used up. */
export async function openStaffAccess(site: SiteContext, raw: unknown): Promise<{ token: string; minutes: number; to: string }> {
  const checked = z.object({ token: z.string().regex(ACCESS_TOKEN) }).safeParse(raw), over = () => new PortalError("This link has ended. Open it again from the CRM.", 410, { code: "LINK_ENDED" });
  if (!checked.success) throw over();
  const token = newToken();
  const row = await queryOne<{ id: string; mode: StaffMode; accountId: string; submissionId: string; createdBy: string }>(
    `update "PortalAccess" x set "usedAt" = now(), "sessionHash" = $5, "sessionExpiresAt" = now() + make_interval(mins => case when x."kind" = 'VIEW' then $6 else $7 end::int)
      where x."tenantId" = $1 and x."portalId" = $2 and x."isTest" = $3 and x."tokenHash" = $4 and x."kind" in ('VIEW', 'FILL') and x."usedAt" is null and x."revokedAt" is null and x."expiresAt" > now() returning x.id, x."kind" as mode, x."accountId", x."submissionId", x."createdBy"`,
    [site.tenantId, site.portalId, site.isTest, hashToken(checked.data.token), hashToken(token), STAFF_MINUTES.VIEW, STAFF_MINUTES.FILL]);
  if (!row) throw over();
  // The one this browser had: there is one at a time.
  if (site.staff) await endStaffSession(site.tenantId, site.staff.staff.id);
  // Read the way every request will read it: rights are asked again, and whoever lost them gets nothing.
  const account = await staffSession(site, new Headers({ cookie: `${STAFF_COOKIE}=${token}` }));
  if (!account) throw over();
  const { user } = account.staff, submission = (await submissionById(site.tenantId, row.submissionId))!;
  await logPortal(undefined, user, site.tenantId, site.portalId, row.mode === "VIEW" ? "VIEWED_AS" : "FILLING_FOR", null, { accountId: row.accountId, submissionId: row.submissionId, accessId: row.id, ...(site.isTest ? { test: true } : {}) });
  if (row.mode === "VIEW") await addEvent(undefined, submission, "STAFF_LOOKED", { kind: "STAFF", id: user.id, name: account.staff.name }, false);
  const form = site.document.pages.find((page) => page.id === placesOf(site.document).form), to = row.mode === "FILL" && form ? `/${form.path}/${row.submissionId}` : accountPageLink(site, row.submissionId).slice(site.origin.length);
  return { token, minutes: STAFF_MINUTES[row.mode], to };
}
export const endStaffAccess = async (site: SiteContext) => { if (site.staff) await endStaffSession(site.tenantId, site.staff.staff.id); };
