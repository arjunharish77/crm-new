import { createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { execute, jsonbParam, query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import type { SiteAccount } from "@/lib/portals/site-types";
import { translated } from "@/lib/portals/text";
import { smsReady } from "@/lib/server/sms/code";
import { askForCode, knownBrowser, takeCode, type CodeChannel, type CodeRow } from "./codes";
import { PortalError, portalInputError } from "./errors";
import { invited, markInvitationUsed, provenInvitation } from "./invitations";
import { noteOnLead, phoneFor, standIn } from "./people";
import { activePartner, hashToken, partnerWithEmail, shownAccount, type AccountRow, type Origin, type SiteContext } from "./site";
import { count } from "./submission-row";
import { ensureLead } from "./sync";
import { liveLead } from "@/lib/server/live-lead";

// Who the people of a portal are: signing in with a code, making an account, their own details. They are never users
// of the CRM. Whether an address is known here is only said to somebody who has just proved that it is theirs.

export const ACCOUNT_COLS = `a.id, a."tenantId", a."portalId", a."isTest", a.kind, a."partnerId", a.name, a.email, a."emailVerifiedAt", a.phone, a."phoneVerifiedAt", a.locale, a."leadId", a.source, a.status, a."createdAt"`;
export const EMAIL = /^[^\s@<>"']{1,64}@[^\s@<>"']+\.[^\s@<>"']{2,}$/;
const ipHash = (site: Pick<SiteContext, "portalId">, ip: string) => hashToken(`${site.portalId}:${ip}`).slice(0, 32);

/** An email address or a phone number as it is typed at sign-in, and how its code travels. */
async function contactOf(site: SiteContext, raw: { email?: unknown; phone?: unknown }): Promise<{ channel: CodeChannel; destination: string }> {
  const { signIn } = site.settings, email = typeof raw.email === "string" ? raw.email.trim().toLowerCase() : "", typed = typeof raw.phone === "string" ? raw.phone.trim() : "";
  if (email) {
    if (!EMAIL.test(email) || email.length > 254) throw new PortalError("Enter an email address such as name@example.com.", 400, { fields: { email: "Check this address" } });
    return { channel: "EMAIL", destination: email };
  }
  if (!typed) throw new PortalError("Enter your email address.", 400, { fields: { email: "Enter your email address" } });
  const phone = await phoneFor(site.tenantId, typed.slice(0, 40));
  if (!phone) throw new PortalError("Enter a phone number with its country code.", 400, { fields: { phone: "Check this number" } });
  if (signIn.phoneChannel === "SMS" && !(await smsReady(site.tenantId))) throw new PortalError("Codes by phone don't work at the moment. Use your email address.", 503);
  return { channel: signIn.phoneChannel, destination: phone };
}

export const provenBy = (site: Pick<SiteContext, "tenantId" | "portalId" | "isTest">, code: Pick<CodeRow, "channel" | "destination">, client?: Queryable) =>
  queryOne<AccountRow>(`select ${ACCOUNT_COLS} from "PortalAccount" a where a."tenantId" = $1 and a."portalId" = $2 and a."isTest" = $3 and a.status <> 'ERASED' and ${code.channel === "EMAIL" ? `a.email = $4 and a."emailVerifiedAt" is not null` : `a.phone = $4 and a."phoneVerifiedAt" is not null`} limit 1`, [site.tenantId, site.portalId, site.isTest, code.destination], client);

export async function askSignInCode(site: SiteContext, raw: { email?: unknown; phone?: unknown; invite?: unknown }, ip: string, browser: string | null = null) {
  if (raw.invite) {
    const found = await invited(site, raw.invite);
    if (!found) throw new PortalError("This link has ended. Enter your address instead.", 410, { code: "INVITE_ENDED" });
    const { challenge } = await askForCode(site, { channel: found.channel, destination: found.destination, purpose: "SIGN_IN", context: { invitationId: found.id }, ip, browser });
    await count(site, "CODE_SENT", found.channel);
    return { challenge, channel: found.channel };
  }
  if (raw.phone && !raw.email && site.settings.signIn.mode !== "EITHER") throw new PortalError("Sign in with your email address here.", 400, { fields: { email: "Enter your email address" } });
  const { channel, destination } = await contactOf(site, raw);
  const { challenge } = await askForCode(site, { channel, destination, purpose: "SIGN_IN", ip, browser });
  await count(site, "CODE_SENT", channel);
  return { challenge, channel };
}

export type SignedIn = { token: string; days: number; account: SiteAccount };
/** `origin`: it began with a sign-in link and not with a code. */
export async function openSession(site: SiteContext, accountId: string, about: { ip: string; userAgent: string | null }, client?: Queryable, origin: Origin | null = null): Promise<{ token: string; days: number }> {
  const token = randomBytes(32).toString("base64url"), { days } = site.settings.signIn;
  await execute(`insert into "PortalSession" (id, "tenantId", "portalId", "accountId", "tokenHash", "expiresAt", "userAgent", "ipHash", origin) values ($1, $2, $3, $4, $5, now() + make_interval(days => $6), $7, $8, $9::jsonb)`,
    [randomUUID(), site.tenantId, site.portalId, accountId, hashToken(token), days, about.userAgent?.slice(0, 300) ?? null, ipHash(site, about.ip), origin ? jsonbParam(origin) : null], client);
  await execute(`update "PortalAccount" set "lastSeenAt" = now() where "tenantId" = $1 and id = $2`, [site.tenantId, accountId], client);
  return { token, days };
}

/**
 * The right code: signed in when the address is known, or on to the last step of signing up. `mark`: for the cookie of a
 * browser that has proven this address, whatever comes of it.
 */
export async function checkSignInCode(site: SiteContext, challenge: string | null, typed: unknown, about: { ip: string; userAgent: string | null; browser?: string | null; onRight?: (mark: string) => void }): Promise<{ signedIn: SignedIn } | { next: "SIGN_UP"; known?: { name: string; phone: string } }> {
  const code = await takeCode(site, challenge, typed, ["SIGN_IN"], about);
  about.onRight?.(knownBrowser(site, code.destination));
  const known = await provenBy(site, code);
  if (known) {
    if (known.status !== "ACTIVE") throw new PortalError("This account is closed. Contact us if you think that is wrong.", 403, { code: "BLOCKED" });
    const session = await openSession(site, known.id, about);
    if (typeof code.context.invitationId === "string") await markInvitationUsed(site.tenantId, code.context.invitationId);
    await count(site, "SIGN_IN");
    return { signedIn: { ...session, account: shownAccount(known) } };
  }
  const { partners, signIn } = site.settings, partner = code.channel === "EMAIL" && (partners.mode === "FILL_CONFIRM" || partners.mode === "SUBMIT") ? await partnerWithEmail(site.tenantId, code.destination) : null;
  if (partner) {
    const account = await createAccount(site, code, { kind: "PARTNER", partnerId: partner.id, name: partner.name, source: {}, phone: null });
    const session = await openSession(site, account.id, about);
    return { signedIn: { ...session, account: shownAccount(account) } };
  }
  // Somebody a partner entered, or a known lead, is let in on a portal that isn't open to all.
  if (!signIn.openToAll && !(await isExpected(site, code))) throw new PortalError("We don't know this address yet. Use the one you gave us, or contact us.", 403, { code: "NOT_KNOWN" });
  // Proven for the next half hour in this browser: long enough to type a name, and only for this one step.
  await execute(`update "PortalCode" set context = context || '{"proven": true}'::jsonb, "expiresAt" = now() + interval '30 minutes' where "tenantId" = $1 and id = $2`, [site.tenantId, code.id]);
  // Sent from their lead, and the address proven: what the CRM has needn't be typed again.
  const invitation = await provenInvitation(site, code);
  return { next: "SIGN_UP", ...(invitation ? { known: { name: invitation.name, phone: invitation.phone } } : {}) };
}
export const waitingFor = (site: Pick<SiteContext, "tenantId" | "portalId" | "isTest">, code: Pick<CodeRow, "channel" | "destination">, client?: Queryable) =>
  code.channel !== "EMAIL" ? Promise.resolve(null) : queryOne<AccountRow>(`select ${ACCOUNT_COLS} from "PortalAccount" a where a."tenantId" = $1 and a."portalId" = $2 and a."isTest" = $3 and a.email = $4 and a."emailVerifiedAt" is null and a.status = 'ACTIVE' order by a."createdAt" limit 1`, [site.tenantId, site.portalId, site.isTest, code.destination], client);
const isExpected = async (site: SiteContext, code: CodeRow) => site.isTest || !!(await waitingFor(site, code))
  || !!(await queryOne(`select id from "Lead" where "tenantId" = $1 and ${liveLead()} and ${code.channel === "EMAIL" ? "lower(email) = $2" : "phone = $2"} limit 1`, [site.tenantId, code.destination]));

const campaignPart = z.string().trim().max(200);
const sourceInput = z.object({
  campaign: z.object({ utm_source: campaignPart, utm_medium: campaignPart, utm_campaign: campaignPart, utm_content: campaignPart, utm_term: campaignPart, gclid: campaignPart, fbclid: campaignPart }).partial().optional(),
  landing: z.string().max(300).optional(), referrer: z.string().max(300).optional(), ref: z.string().max(64).optional(),
}).catch({});
const agreeing = { consent: z.literal(true, "Please tick this to go on"), marketing: z.boolean().default(false), underAge: z.boolean().default(false), guardian: z.boolean().default(false), guardianName: z.string().trim().max(120).nullish(), locale: z.string().max(10).nullish() };
export const agreeInput = z.object(agreeing);
const finishInput = agreeInput.extend({ name: z.string().trim().min(2, "Write your full name").max(120), phone: z.string().trim().max(40).nullish(), source: sourceInput.optional() });

/** What somebody agreed to when they first came, checked. Answers with the step that writes it down. */
export function agreements(site: SiteContext, input: z.infer<typeof agreeInput>, ip: string) {
  const { privacy } = site.settings;
  if (privacy.guardianAge > 0 && input.underAge && (!input.guardian || !input.guardianName)) throw new PortalError("A parent or guardian has to agree as well.", 400, { fields: { ...(input.guardianName ? {} : { guardianName: "Write the name" }), ...(input.guardian ? {} : { guardian: "Please tick this to go on" }) } });
  // Kept as it was read: in the language of the page.
  const said = (name: "consentText" | "marketingText" | "guardianText") => translated(site.document.translations, input.locale ?? "", `settings.${name}`, privacy[name] ?? "");
  return async (tx: Queryable, account: Pick<AccountRow, "id" | "origin">) => {
    await saveConsent(tx, site, account, "PRIVACY", said("consentText"), ip);
    if (privacy.marketingText && input.marketing) await saveConsent(tx, site, account, "MARKETING", said("marketingText"), ip);
    if (privacy.guardianAge > 0 && input.underAge) await saveConsent(tx, site, account, "GUARDIAN", `${said("guardianText")}\n\n${input.guardianName}`, ip);
  };
}

export async function finishSignUp(site: SiteContext, challenge: string | null, raw: unknown, about: { ip: string; userAgent: string | null }): Promise<SignedIn> {
  const checked = finishInput.safeParse(raw);
  if (!checked.success) throw portalInputError(checked.error, "Check the marked fields.");
  const input = checked.data, agreed = agreements(site, input, about.ip);
  const phone = input.phone ? await phoneFor(site.tenantId, input.phone) : null;
  if (input.phone && !phone) throw new PortalError("Enter a phone number with its country code.", 400, { fields: { phone: "Check this number" } });
  // Used up in one statement: two clicks make one account.
  const code = challenge ? await queryOne<CodeRow>(`update "PortalCode" set context = context - 'proven', "expiresAt" = now() where "tenantId" = $1 and "portalId" = $2 and "isTest" = $3 and "challengeHash" = $4 and "usedAt" is not null and "expiresAt" > now() and context->>'proven' = 'true' returning id, purpose, channel, destination, "accountId", context`, [site.tenantId, site.portalId, site.isTest, hashToken(challenge)]) : null;
  if (!code) throw new PortalError("This took too long. Ask for a new code.", 400, { code: "CODE_ENDED" });
  const invitation = await provenInvitation(site, code);
  const ref = input.source?.ref, partner = ref && site.settings.partners.mode !== "OFF" ? await activePartner(site.tenantId, ref) : null;
  const account = await createAccount(site, code, {
    kind: "PERSON", partnerId: null, name: input.name, phone: code.channel === "EMAIL" ? phone : null, locale: input.locale ?? null,
    source: { ...(input.source?.campaign ? { campaign: input.source.campaign } : {}), ...(input.source?.landing ? { landing: input.source.landing } : {}), ...(input.source?.referrer ? { referrer: input.source.referrer } : {}), ...(partner ? { partnerId: partner.id } : {}) },
  }, async (tx, made) => {
    await agreed(tx, made);
    if (invitation && !made.leadId) await execute(`update "PortalAccount" set "leadId" = $3 where "tenantId" = $1 and id = $2 and "leadId" is null`, [site.tenantId, made.id, invitation.leadId], tx);
  });
  const session = await openSession(site, account.id, about);
  await count(site, "SIGN_UP");
  if (invitation) {
    await markInvitationUsed(site.tenantId, invitation.id);
    await noteOnLead(await standIn(site.tenantId, site.portal, [site.settings.lead.ownerId]), invitation.leadId, null, `Signed up on the portal "${site.portal.name}" with the link that was sent.`, invitation.id);
  }
  // The account is there whatever happens next; the worker makes the lead when this didn't.
  if (!site.isTest) await ensureLead(account, { ...site.portal, settings: site.settings, timeZone: site.timeZone }).catch(() => null);
  return { ...session, account: shownAccount(account) };
}

async function createAccount(site: SiteContext, code: Pick<CodeRow, "channel" | "destination">, about: { kind: "PERSON" | "PARTNER"; partnerId: string | null; name: string; phone: string | null; locale?: string | null; source: Record<string, unknown> }, also?: (tx: Queryable, account: AccountRow) => Promise<void>): Promise<AccountRow> {
  return withTransaction({ id: "", tenantId: site.tenantId }, async (tx) => {
    await query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`portal-account:${site.portalId}:${site.isTest}:${code.destination}`], tx);
    const known = await provenBy(site, code, tx);
    if (known) return known;
    // Entered by a partner before: what is there becomes theirs now that they proved the address.
    const waiting = about.kind === "PERSON" ? await waitingFor(site, code, tx) : null;
    let account: AccountRow | null;
    if (waiting) account = await queryOne<AccountRow>(`update "PortalAccount" a set name = $3, "emailVerifiedAt" = now(), phone = coalesce($4, a.phone), locale = coalesce($5, a.locale), "updatedAt" = now() where a."tenantId" = $1 and a.id = $2 returning ${ACCOUNT_COLS}`, [site.tenantId, waiting.id, about.name, about.phone, about.locale ?? null], tx);
    else {
      const byEmail = code.channel === "EMAIL";
      account = await queryOne<AccountRow>(`insert into "PortalAccount" as a (id, "tenantId", "portalId", "isTest", kind, "partnerId", name, email, "emailVerifiedAt", phone, "phoneVerifiedAt", locale, source) values ($1, $2, $3, $4, $5, $6, $7, $8, case when $9 then now() end, $10, case when $9 then null else now() end, $11, $12::jsonb) returning ${ACCOUNT_COLS}`,
        [randomUUID(), site.tenantId, site.portalId, site.isTest, about.kind, about.partnerId, about.name, byEmail ? code.destination : null, byEmail, byEmail ? about.phone : code.destination, about.locale ?? null, jsonbParam(about.source)], tx);
    }
    if (also) await also(tx, account!);
    return account!;
  });
}

/** For a partner: the person they fill it in for. An account of that address, proven or not, or a new unproven one. */
export async function accountForPartner(site: SiteContext, partner: AccountRow, person: { name: string; email: string; phone?: string | null }): Promise<AccountRow> {
  if (!EMAIL.test(person.email)) throw new PortalError("Enter the person's email address.", 400, { fields: { email: "Check this address" } });
  if (person.email === partner.email) throw new PortalError("Enter the person's own email address, not yours.", 400, { fields: { email: "Use the person's own address" } });
  const phone = person.phone ? await phoneFor(site.tenantId, person.phone) : null;
  if (person.phone && !phone) throw new PortalError("Enter a phone number with its country code.", 400, { fields: { phone: "Check this number" } });
  return withTransaction({ id: "", tenantId: site.tenantId }, async (tx) => {
    await query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`portal-account:${site.portalId}:${site.isTest}:${person.email}`], tx);
    const code = { channel: "EMAIL" as const, destination: person.email }, found = (await provenBy(site, code, tx)) ?? (await waitingFor(site, code, tx));
    if (found) {
      if (found.kind === "PARTNER" || found.status !== "ACTIVE") throw new PortalError("This address can't be used here. Enter the person's own address.", 400, { fields: { email: "Use another address" } });
      // The partner sees what they typed themselves, never what the account says.
      return { ...found, name: person.name, email: person.email, phone };
    }
    return (await queryOne<AccountRow>(`insert into "PortalAccount" as a (id, "tenantId", "portalId", "isTest", kind, name, email, phone, source) values ($1, $2, $3, $4, 'PERSON', $5, $6, $7, $8::jsonb) returning ${ACCOUNT_COLS}`, [randomUUID(), site.tenantId, site.portalId, site.isTest, person.name, person.email, phone, jsonbParam({ partnerId: partner.partnerId, byPartner: true })], tx))!;
  });
}

export async function saveConsent(tx: Queryable, site: Pick<SiteContext, "tenantId" | "portalId" | "version">, account: Pick<AccountRow, "id" | "origin">, kind: "PRIVACY" | "TERMS" | "MARKETING" | "GUARDIAN" | "DECLARATION", wording: string, ip: string, submissionId: string | null = null) {
  await execute(`insert into "PortalConsent" (id, "tenantId", "portalId", "accountId", kind, wording, "wordingHash", "versionId", "submissionId", "ipHash", origin) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)`,
    [randomUUID(), site.tenantId, site.portalId, account.id, kind, wording, createHash("sha256").update(wording).digest("hex"), site.version.id, submissionId, ipHash(site, ip), account.origin ? jsonbParam(account.origin) : null], tx);
}

// ---- Their own details --------------------------------------------------------------------------------------
const profileInput = z.object({ name: z.string().trim().min(2, "Write your full name").max(120).optional(), locale: z.string().max(10).nullish() });
export async function saveProfile(site: SiteContext, account: AccountRow, raw: unknown): Promise<SiteAccount> {
  const checked = profileInput.safeParse(raw);
  if (!checked.success) throw portalInputError(checked.error);
  const { name, locale } = checked.data, { languages } = site.document;
  if (locale && ![languages.main, ...languages.others].includes(locale)) throw new PortalError("Choose a language from the list.");
  // A partner's name comes from the CRM.
  const row = await queryOne<AccountRow>(`update "PortalAccount" a set name = coalesce($3, a.name), locale = coalesce($4, a.locale), "updatedAt" = now() where a."tenantId" = $1 and a.id = $2 returning ${ACCOUNT_COLS}`, [site.tenantId, account.id, account.kind === "PARTNER" ? null : name ?? null, locale ?? null]);
  return shownAccount(row!);
}
/** A new email or phone is only taken over once its own code was typed in. */
export async function askContactCode(site: SiteContext, account: AccountRow, raw: { email?: unknown; phone?: unknown }, ip: string) {
  if (account.kind === "PARTNER") throw new PortalError("Your address comes from your partner account.", 403);
  if (raw.phone && !raw.email && site.settings.signIn.mode === "EMAIL") throw new PortalError("A phone number can't be confirmed here.", 400);
  const { channel, destination } = await contactOf(site, raw);
  const { challenge } = await askForCode(site, { channel, destination, purpose: "ADD_CONTACT", accountId: account.id, ip });
  return { challenge, channel };
}
export async function checkContactCode(site: SiteContext, account: AccountRow, challenge: string | null, typed: unknown, session: string | null, ip: string): Promise<SiteAccount> {
  const code = await takeCode(site, challenge, typed, ["ADD_CONTACT"], { ip });
  if (code.accountId !== account.id) throw new PortalError("This code has ended. Ask for a new one.", 400, { code: "CODE_ENDED" });
  const other = await provenBy(site, code);
  if (other && other.id !== account.id) throw new PortalError("There is another account with this address. Sign in with it instead.", 409);
  const row = await queryOne<AccountRow>(code.channel === "EMAIL" ? `update "PortalAccount" a set email = $3, "emailVerifiedAt" = now(), "updatedAt" = now() where a."tenantId" = $1 and a.id = $2 returning ${ACCOUNT_COLS}` : `update "PortalAccount" a set phone = $3, "phoneVerifiedAt" = now(), "updatedAt" = now() where a."tenantId" = $1 and a.id = $2 returning ${ACCOUNT_COLS}`, [site.tenantId, account.id, code.destination]);
  // Whoever else was signed in to this account has to sign in again when its email changes.
  if (code.channel === "EMAIL" && account.email && account.email !== code.destination) await execute(`update "PortalSession" set "revokedAt" = now() where "tenantId" = $1 and "accountId" = $2 and "revokedAt" is null and "tokenHash" <> $3`, [site.tenantId, account.id, session ? hashToken(session) : ""]);
  return shownAccount(row!);
}
export async function signOut(site: Pick<SiteContext, "tenantId" | "portalId">, token: string | null, everywhere: AccountRow | null = null) {
  if (everywhere) await execute(`update "PortalSession" set "revokedAt" = now() where "tenantId" = $1 and "accountId" = $2 and "revokedAt" is null`, [site.tenantId, everywhere.id]);
  else if (token) await execute(`update "PortalSession" set "revokedAt" = now() where "tenantId" = $1 and "portalId" = $2 and "tokenHash" = $3 and "revokedAt" is null`, [site.tenantId, site.portalId, hashToken(token)]);
}
