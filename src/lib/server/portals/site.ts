import { createHash } from "node:crypto";
import { query, queryOne } from "@/lib/db/query";
import { beginRequestContext, enterTenantContext } from "@/lib/db/tenant-context";
import { documentSchema, type PortalDocument } from "@/lib/portals/document";
import { dayIn } from "@/lib/booking/times";
import { timeZoneFromFeatureFlags } from "@/lib/server/date-format";
import { readPortalSettings, type PortalSettings } from "@/lib/portals/settings";
import type { SiteAccount } from "@/lib/portals/site-types";
import { PORTALS_MODULE_KEY } from "@/lib/module-availability";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { requestHostname } from "@/lib/server/tenant-branding-rules";
import { PortalError } from "./errors";
import { portalForHostname, type PortalHost } from "./hosts";
import { assertStaffMay, staffSees, staffSession, type StaffAccount, type StaffSession } from "./staff-session";

// What a request to a portal's own web address is about: the workspace, the portal, staging or live, the published
// version and, when signed in, the person. All of it comes from the Host header and the session cookie.

export type SitePortal = { id: string; name: string; packKey: string; status: "ACTIVE" | "PAUSED" };
export type SiteContext = {
  tenantId: string; portalId: string; environment: "STAGING" | "LIVE"; isTest: boolean;
  portal: SitePortal; version: { id: string; number: number }; document: PortalDocument; settings: PortalSettings;
  /** The workspace's own clock: what "today" is, and the hours of interviews. */
  timeZone: string;
  /** "https://apply.example.com": where links in messages and payment returns go. */
  origin: string; hostname: string;
  /** For a request: a staff member looking at somebody's part or filling in for them. Left out: not looked at yet. */
  staff?: StaffAccount | null;
};
/** What a session or an agreement began with: a sign-in link an admin made, or staff who filled in. Never the token. */
export type Origin = { kind: "LINK" | "STAFF"; id: string; userId: string; userName: string };
export type AccountRow = {
  id: string; tenantId: string; portalId: string; isTest: boolean; kind: "PERSON" | "PARTNER"; partnerId: string | null; name: string; email: string | null; emailVerifiedAt: Date | null;
  phone: string | null; phoneVerifiedAt: Date | null; locale: string | null; leadId: string | null; source: Record<string, unknown>; status: "ACTIVE" | "BLOCKED" | "ERASED"; createdAt: Date;
  /** This session began with a link (accountForSession). */
  origin?: Origin | null;
  /** Not the person: a staff member, on their part (staff-session.ts). */
  staff?: StaffSession;
};

const isLocal = (hostname: string) => process.env.NODE_ENV !== "production" || /(?:^|\.)localhost$/.test(hostname);
export function siteOrigin(hostname: string): string {
  // Only a developer's own computer answers without https, and on its own port.
  const base = new URL(process.env.APP_URL || "http://localhost:3000");
  return isLocal(hostname) && base.protocol === "http:" ? `http://${hostname}${base.port ? `:${base.port}` : ""}` : `https://${hostname}`;
}

// A version never changes, so one that was read once stays right.
const versions = new Map<string, PortalDocument>();
export async function versionDocument(tenantId: string, portalId: string, versionId: string): Promise<PortalDocument> {
  const known = versions.get(versionId);
  if (known) return known;
  const row = await queryOne<{ document: unknown }>(`select document from "PortalVersion" where "tenantId" = $1 and "portalId" = $2 and id = $3`, [tenantId, portalId, versionId]);
  if (!row) throw new PortalError("This page isn't available.", 404);
  const document = documentSchema.parse(row.document);
  if (versions.size >= 60) versions.delete(versions.keys().next().value!);
  versions.set(versionId, document);
  return document;
}

export const siteClosed = (text?: string) => new PortalError(text || "This page is closed at the moment. Please come back later.", 503, { code: "CLOSED" });

/** The day it is for the workspace now: what a form, an intake and a date count with. */
export const todayOf = (site: Pick<SiteContext, "timeZone">) => dayIn(Date.now(), site.timeZone);

/** For an address that is known to be a portal's; the caller already runs as its workspace. */
export async function siteForHost(host: PortalHost, options: { allowPaused?: boolean } = {}): Promise<SiteContext> {
  const row = await queryOne<{ name: string; packKey: string; status: "ACTIVE" | "PAUSED"; settings: unknown; general: unknown; versionId: string | null; number: number | null }>(
    `select p.name, p."packKey", p.status, p.settings, (select c."featureFlags"->'generalSettings' from "TenantConfig" c where c."tenantId" = p."tenantId" limit 1) as general, v.id as "versionId", v.number from "Portal" p
       left join "PortalVersion" v on v."tenantId" = p."tenantId" and v."portalId" = p.id and v.id = ${host.environment === "LIVE" ? `p."liveVersionId"` : `p."stagingVersionId"`}
      where p."tenantId" = $1 and p.id = $2 and p.status <> 'ARCHIVED'`, [host.tenantId, host.portalId]);
  if (!row) throw new PortalError("This page isn't available.", 404);
  const settings = readPortalSettings(row.settings);
  if (!row.versionId || (row.status === "PAUSED" && host.environment === "LIVE" && !options.allowPaused)) throw siteClosed(settings.closedText);
  return {
    tenantId: host.tenantId, portalId: host.portalId, environment: host.environment, isTest: host.environment === "STAGING",
    portal: { id: host.portalId, name: row.name, packKey: row.packKey, status: row.status }, version: { id: row.versionId, number: row.number! },
    document: await versionDocument(host.tenantId, host.portalId, row.versionId), settings, timeZone: timeZoneFromFeatureFlags({ generalSettings: row.general }), origin: siteOrigin(host.hostname), hostname: host.hostname,
  };
}

/** For a route on the portal's own address. From here on everything the request reads and writes is that workspace's. */
export async function siteContext(request: Request): Promise<SiteContext> {
  beginRequestContext(request.headers.get("x-request-id")); // Before any await, so that what follows sees it.
  const host = await portalForHostname(requestHostname(request));
  if (!host) throw new PortalError("This page isn't available.", 404);
  enterTenantContext({ tenantId: host.tenantId, userId: null, roleId: null });
  const site = await siteForHost(host), staff = await staffSession(site, request.headers);
  if (staff) assertStaffMay(staff.staff, request);
  return { ...site, staff };
}

// ---- Who is signed in -------------------------------------------------------------------------------------
export const SESSION_COOKIE = "__Host-portal_session";
export const CODE_COOKIE = "__Host-portal_code";
/** An address was proven in this browser before (knownBrowser in codes.ts). It stays after signing out. */
export const KNOWN_COOKIE = "__Host-portal_known";
export const hashToken = (value: string) => createHash("sha256").update(value).digest("hex");
export function cookieOf(headers: Headers, name: string): string | null {
  for (const part of (headers.get("cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) { const value = part.slice(at + 1).trim(); return /^[A-Za-z0-9_-]{20,200}$/.test(value) ? value : null; }
  }
  return null;
}

/** The person of this browser's session: only on the portal, and on the side (staging or live), it was made for. */
export async function accountForSession(site: Pick<SiteContext, "tenantId" | "portalId" | "isTest" | "staff">, headers: Headers): Promise<AccountRow | null> {
  // Nothing is written for a staff member who looks: no "last seen" either.
  const staff = site.staff === undefined ? await staffSession(site, headers) : site.staff;
  if (staff) return staff;
  const token = cookieOf(headers, SESSION_COOKIE);
  if (!token) return null;
  const row = await queryOne<AccountRow & { sessionId: string; stale: boolean }>(
    `select a.id, a."tenantId", a."portalId", a."isTest", a.kind, a."partnerId", a.name, a.email, a."emailVerifiedAt", a.phone, a."phoneVerifiedAt", a.locale, a."leadId", a.source, a.status, a."createdAt",
            s.origin, s.id as "sessionId", s."lastSeenAt" < now() - interval '10 minutes' as stale
       from "PortalSession" s join "PortalAccount" a on a."tenantId" = s."tenantId" and a.id = s."accountId"
      where s."tenantId" = $1 and s."portalId" = $2 and s."tokenHash" = $3 and s."revokedAt" is null and s."expiresAt" > now() and a."portalId" = $2 and a."isTest" = $4 and a.status = 'ACTIVE'`,
    [site.tenantId, site.portalId, hashToken(token), site.isTest]);
  if (!row) return null;
  if (row.stale) {
    await queryOne(`with seen as (update "PortalSession" set "lastSeenAt" = now() where "tenantId" = $1 and id = $2) update "PortalAccount" set "lastSeenAt" = now() where "tenantId" = $1 and id = $3 returning id`, [site.tenantId, row.sessionId, row.id]).catch(() => null);
  }
  // Somebody taken off the testers' list, or a partner who was switched off, is out at once.
  if (row.isTest && !(await isTester(site, row))) return null;
  if (row.kind === "PARTNER" && !(await activePartner(site.tenantId, row.partnerId))) return null;
  return row;
}
export const isTester = async (site: Pick<SiteContext, "tenantId" | "portalId">, person: { email: string | null; phone: string | null }) =>
  !!(await queryOne(`select id from "PortalTester" where "tenantId" = $1 and "portalId" = $2 and (($3::text is not null and email = $3) or ($4::text is not null and phone = $4)) limit 1`, [site.tenantId, site.portalId, person.email, person.phone]));
export type ActivePartner = { id: string; name: string; userId: string; email: string | null };
const PARTNER_SQL = `select p.id, p."legalBusinessName" as name, p."userId", lower(u.email) as email from "PartnerProfile" p join "User" u on u.id = p."userId" and u."tenantId" = p."tenantId" and u.status = 'ACTIVE' and u."deletedAt" is null where p."tenantId" = $1 and p.status = 'ACTIVE'`;
/** A partner login's own email: how a partner is known when they sign in to a portal. */
export const partnerWithEmail = (tenantId: string, email: string) => queryOne<ActivePartner>(`${PARTNER_SQL} and lower(u.email) = $2 limit 1`, [tenantId, email]);
/** The partners a link of their own can be made for. */
export const activePartners = async (tenantId: string) => (await query<ActivePartner>(`${PARTNER_SQL} order by p."legalBusinessName" limit 2000`, [tenantId])).map(({ id, name }) => ({ id, name }));
export const activePartner = async (tenantId: string, partnerId: string | null) =>
  partnerId ? queryOne<ActivePartner>(`${PARTNER_SQL} and p.id = $2`, [tenantId, partnerId]) : null;

/** Staging is for its testers: what a live portal shows everybody, staging shows somebody who signed in. */
export async function assertOpen(site: SiteContext, headers: Headers) {
  if (site.isTest && !(await accountForSession(site, headers))) throw new PortalError("This is the test version of this page. Sign in as one of its testers.", 401, { code: "TESTERS_ONLY" });
}
export async function requireSitePerson(request: Request): Promise<{ site: SiteContext; account: AccountRow }> {
  const site = await siteContext(request);
  const account = await accountForSession(site, request.headers);
  if (!account) throw new PortalError("Please sign in again.", 401, { code: "SIGN_IN" });
  return { site, account };
}
export const shownAccount = (row: AccountRow): SiteAccount => staffSees(row, {
  id: row.id, name: row.name, email: row.email, phone: row.phone, emailVerified: !!row.emailVerifiedAt, phoneVerified: !!row.phoneVerifiedAt, kind: row.kind, locale: row.locale,
});

/** The site as the worker sees it, without a request: its main address, or none when it has no address (any more). */
export async function siteForPortal(tenantId: string, portalId: string, isTest: boolean): Promise<SiteContext | null> {
  const environment = isTest ? "STAGING" as const : "LIVE" as const;
  // Switched off for the workspace: its pages are gone, so no message may lead to them.
  if (!(await isModuleEnabledForTenant(tenantId, PORTALS_MODULE_KEY))) return null;
  const row = await queryOne<{ hostname: string }>(`select hostname from "PortalDomain" where "tenantId" = $1 and "portalId" = $2 and environment = $3 and status = 'CONNECTED' order by "isMain" desc, "createdAt" limit 1`, [tenantId, portalId, environment]);
  if (!row) return null;
  return siteForHost({ tenantId, portalId, environment, hostname: row.hostname, isMain: true, mainHostname: row.hostname }, { allowPaused: true }).catch(() => null);
}
