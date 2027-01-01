import { cache } from "react";
import { headers } from "next/headers";
import type { Metadata } from "next";
import { queryOne } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { documentSchema, matchPage, pageOfKind, type PortalDocument, type PortalPage } from "@/lib/portals/document";
import { readPortalSettings } from "@/lib/portals/settings";
import type { SitePage } from "@/lib/portals/site-types";
import { SIGN_IN_LINK_PATH, STAFF_PATH } from "@/lib/portals/staff-access";
import { requestHostname } from "@/lib/server/tenant-branding-rules";
import { openLink } from "./assets";
import { PortalError } from "./errors";
import { portalForHostname } from "./hosts";
import { timeZoneFromFeatureFlags } from "@/lib/server/date-format";
import { buildSitePage, languageFor } from "./page";
import { accountForSession, siteForHost, type AccountRow, type SiteContext } from "./site";
import { count } from "./submission-row";

// Which page of a portal an address shows, for the server page that draws it. Everything is read here, once per
// request, as the workspace of the Host header.

export type Shown =
  | { kind: "PAGE"; site: SiteContext; page: PortalPage; data: SitePage }
  | { kind: "GO"; to: string }
  | { kind: "CLOSED"; text: string }
  | { kind: "NONE" };

const SYNTHETIC: Record<"start" | "payReturn" | "payLink" | "signInLink" | "staffOpen", { title: string }> = { start: { title: "Start" }, payReturn: { title: "Payment" }, payLink: { title: "Payment" }, signInLink: { title: "Sign in" }, staffOpen: { title: "Opening" } };
/** Where the links of staff-access.ts lead: open on staging too, as their own keys are behind the #. */
const LINK_PAGES = [SIGN_IN_LINK_PATH, STAFF_PATH];
/** Pages every portal has without anybody drawing them: starting something, and paying. */
function builtIn(document: PortalDocument, parts: string[], search: URLSearchParams): PortalPage | null {
  const make = (kind: keyof typeof SYNTHETIC, props: Record<string, unknown>): PortalPage => ({
    id: `built-in-${kind}`, path: parts.join("/"), title: SYNTHETIC[kind].title, kind: "PUBLIC", noindex: true, hideHeader: kind === "staffOpen", hideFooter: kind === "staffOpen",
    sections: [{ id: `built-in-${kind}-s`, type: "section", props: { width: "narrow" }, style: { base: { padding: { top: 48, bottom: 64 } }, phone: { padding: { top: 20, bottom: 40 } } }, children: [{ id: `built-in-${kind}-b`, type: kind === "start" ? "startForm" : kind, props }] }],
  } as PortalPage);
  const short = (name: string) => { const value = search.get(name); return value && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : undefined; };
  if (parts.length === 1 && parts[0] === "start") return make("start", { formId: short("form"), programId: short("programme"), text: "Start", open: true });
  if (parts.length === 1 && LINK_PAGES.includes(parts[0])) return make(parts[0] === STAFF_PATH ? "staffOpen" : "signInLink", {});
  if (parts[0] !== "pay" || parts.length !== 2) return null;
  return parts[1] === "return" ? make("payReturn", { ref: short("ref") ?? short("order_id") ?? "" }) : /^[A-Za-z0-9_-]{16,100}$/.test(parts[1]) ? make("payLink", { token: parts[1] }) : null;
}
/** Only an address on this portal: never another site, whatever a link says. */
export const safeNext = (value: string | null | undefined): string | null => (value && value.length <= 500 && /^\/(?![/\\])[^\s\\]*$/.test(value) ? value : null);
const addressOf = (page: PortalPage) => `/${page.path}`;
export const homeOfPerson = (document: PortalDocument) => document.pages.find((page) => page.kind === "SIGNED_IN" && !page.param) ?? null;

export const showPage = cache(async (path: string, search: string): Promise<Shown> => {
  const incoming = await headers(), host = await portalForHostname(requestHostname(new Request("http://localhost/", { headers: { host: incoming.get("host") ?? "" } })));
  if (!host) return { kind: "NONE" };
  return runInWorkspace(host.tenantId, async (): Promise<Shown> => {
    let site: SiteContext;
    try { site = await siteForHost(host); } catch (error) {
      if (error instanceof PortalError) return error.code === "CLOSED" ? { kind: "CLOSED", text: error.message } : { kind: "NONE" };
      throw error;
    }
    const query = new URLSearchParams(search), account = await accountForSession(site, incoming), { document } = site, parts = path.split("/").filter(Boolean);
    const cookie = /(?:^|;\s*)portal_lang=([A-Za-z-]{2,12})/.exec(incoming.get("cookie") ?? "")?.[1];
    const language = languageFor(document, [query.get("lang"), cookie, account?.locale, ...(incoming.get("accept-language") ?? "").split(",").flatMap((entry) => { const tag = entry.split(";")[0].trim(); return [tag, tag.split("-")[0]]; }).slice(0, 12)]);
    const own = builtIn(document, parts, query), match = own ? { page: own, param: null } : matchPage(document, path);
    const draw = (page: PortalPage, param: string | null): Shown => ({ kind: "PAGE", site, page, data: buildSitePage({ ...site, document: own ? { ...document, pages: [...document.pages, own] } : document }, { mode: site.isTest ? "staging" : "live", pageId: page.id, param, language, account }) });
    const toSignIn = (signIn: PortalPage): Shown => ({ kind: "GO", to: `${addressOf(signIn)}?next=${encodeURIComponent(`/${path}`)}` });
    // Staging opens for its testers only. Paying stays open: its links carry their own key.
    if (site.isTest && !account && match?.page.kind !== "SIGN_IN" && parts[0] !== "pay" && !LINK_PAGES.includes(parts[0])) {
      const door = pageOfKind(document, "SIGN_IN");
      return door ? toSignIn(door) : { kind: "CLOSED", text: "This is the test version of this page. Only its testers can open it, and it has no sign-in page yet." };
    }
    if (!match) { const none = pageOfKind(document, "NOT_FOUND"); return none && path !== "?" ? draw(none, null) : { kind: "NONE" }; }
    const { page, param } = match, signIn = pageOfKind(document, "SIGN_IN");
    if (!account && (page.kind === "SIGNED_IN" || page.param === "submission")) return signIn ? toSignIn(signIn) : { kind: "NONE" };
    if (account && page.kind === "SIGN_IN") { const home = homeOfPerson(document); return { kind: "GO", to: safeNext(query.get("next")) ?? (home ? addressOf(home) : "/") }; }
    return draw(page, param);
  });
});
// ---- The private preview --------------------------------------------------------------------------------------
const SAMPLE = { id: "sample", name: "Sample Person", email: "sample@example.com", phone: "+91 98765 43210", emailVerified: true, phoneVerified: true, kind: "PERSON", locale: null } as const;
export type Preview = { data: SitePage; title: string; portal: string; isDraft: boolean };
/** The draft as it is this moment, or one version, for whoever holds the link. Nothing in it can be sent. */
export const showPreview = cache(async (token: string, path: string, search: string): Promise<Preview | null> => {
  const link = await openLink(token, "PREVIEW").catch(() => null);
  if (!link) return null;
  return runInWorkspace(link.tenantId, async () => {
    const row = await queryOne<{ name: string; packKey: string; settings: unknown; document: unknown; general: unknown }>(
      `select p.name, p."packKey", p.settings, (select c."featureFlags"->'generalSettings' from "TenantConfig" c where c."tenantId" = p."tenantId" limit 1) as general, coalesce(v.document, p.draft) as document from "Portal" p left join "PortalVersion" v on v."tenantId" = p."tenantId" and v."portalId" = p.id and v.id = $3 where p."tenantId" = $1 and p.id = $2`, [link.tenantId, link.portalId, link.versionId]);
    if (!row) return null;
    const document = documentSchema.parse(row.document), query = new URLSearchParams(search), parts = path.split("/").filter(Boolean);
    const own = builtIn(document, parts, query), match = own ? { page: own, param: null } : matchPage(document, path === "signout" ? "" : path), page = match?.page ?? pageOfKind(document, "NOT_FOUND");
    if (!page) return null;
    const portal = { id: link.portalId, name: row.name, packKey: row.packKey, status: "ACTIVE" as const }, inside = page.kind === "SIGNED_IN" || page.param === "submission";
    const data = buildSitePage({ portalId: link.portalId, portal, document: own ? { ...document, pages: [...document.pages, own] } : document, settings: readPortalSettings(row.settings), timeZone: timeZoneFromFeatureFlags({ generalSettings: row.general }), isTest: true }, { mode: "preview", pageId: page.id, param: match?.param ?? null, language: languageFor(document, [query.get("lang")]), account: null, sample: inside ? { ...SAMPLE } : null });
    return { data, title: page.title, portal: row.name, isDraft: !link.versionId };
  });
});

export const isMissing = (shown: Shown) => shown.kind === "NONE" || (shown.kind === "PAGE" && shown.page.kind === "NOT_FOUND");

const assetUrl = (site: SiteContext, id: string) => `${site.origin}/assets/${id}`;
export function pageMetadata(shown: Shown): Metadata {
  // Nothing of the CRM's own icons, share picture or app details may show on a client's pages.
  const none: Metadata = { title: "Page not available", description: null, icons: { icon: [{ url: "/favicon.ico" }], apple: [] }, manifest: null, openGraph: null, twitter: null, robots: { index: false, follow: false } };
  if (shown.kind !== "PAGE") return none;
  const { site, page, data } = shown, say = (key: string, text: string) => data.document.translations[data.language]?.[key] || text, { site: about } = data.document;
  const siteTitle = say("site.title", about.title), title = page.path ? `${say(`page:${page.id}.title`, page.title)} | ${siteTitle}` : siteTitle, description = page.description ? say(`page:${page.id}.description`, page.description) : about.description ? say("site.description", about.description) : null;
  const open = !site.isTest && !page.noindex && !page.param && (page.kind === "PUBLIC" || page.kind === "LANDING"), picture = page.shareImageId ?? about.shareImageId;
  return {
    metadataBase: new URL(site.origin), title: { absolute: title }, description, manifest: null, robots: open ? { index: true, follow: true } : { index: false, follow: false },
    ...(LINK_PAGES.includes(page.path) ? { referrer: "no-referrer" as const } : {}),
    icons: about.faviconId ? { icon: [{ url: `/assets/${about.faviconId}` }], apple: [{ url: `/assets/${about.faviconId}` }] } : { icon: [{ url: "/favicon.ico" }], apple: [] },
    alternates: open ? { canonical: `${site.origin}/${page.path}` } : undefined,
    openGraph: { title, description: description ?? undefined, siteName: siteTitle, type: "website", url: `${site.origin}/${page.path}`, locale: data.language, images: picture ? [{ url: assetUrl(site, picture) }] : [] },
    twitter: { card: picture ? "summary_large_image" : "summary", title, description: description ?? undefined, images: picture ? [assetUrl(site, picture)] : [] },
  };
}
export const countVisit = (shown: Shown) => shown.kind === "PAGE" && shown.page.kind !== "NOT_FOUND" && !shown.data.staff && !LINK_PAGES.includes(shown.page.path) ? runInWorkspace(shown.site.tenantId, () => count(shown.site, "VISIT", shown.page.id)) : Promise.resolve();
