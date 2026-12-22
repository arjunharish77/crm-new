import { applyLinkPolicy, type LinkDecision, type LinkKind, type TrackingSetting } from "@/lib/communication-html/link-policy";

// Communications P3 WP-3L (P3_PLAN §6.12 link analytics; M3-7): the link catalogue of one email and the
// URL rules the click redirect applies. Pure and client-safe.
//
// - The catalogue is built from the stored template HTML with WP-3C's link policy, exactly as the send
//   path runs it (same purpose, tracking setting and UTM), so link keys (link-1, link-2, ... in document
//   order) are the ones the click tokens carry.
// - `sanitizedUrl` is for display and grouping: scheme://host[:port]/path plus the SORTED query keys.
//   Query values, fragments, credentials and anything holding a template token are dropped, so a
//   personalised value or a token value can never reach a report (spec §16: "never token values").
// - `redirectBase` is scheme://host[:port]/path. The redirect leads to the URL inside an authenticated
//   token only when that URL's redirectBase equals the catalogued one (no open redirect, even with a
//   leaked key: the catalogue is append-only).

export const MAX_TRACKED_URL_LENGTH = 2000;
const TOKEN = /\{\{|\}\}/;

export type CatalogueEntry = {
  linkKey: string;
  kind: LinkKind;
  label: string;
  sanitizedUrl: string;
  redirectBase: string | null;
  tracked: boolean;
  decision: LinkDecision | "NOT_TRACKABLE";
};

function parseWebUrl(href: string): URL | null {
  const value = String(href ?? "").trim();
  if (!/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.username || url.password) return null;
    if (!url.hostname) return null;
    return url;
  } catch {
    return null;
  }
}

/** scheme://host[:port]/path of an absolute http(s) URL; null for anything else (or one carrying credentials). */
export function redirectBaseOf(href: string): string | null {
  const value = String(href ?? "");
  // The path and host of a catalogued link never hold a token (WP-3C allows variables in the query only).
  const beforeQuery = value.split(/[?#]/)[0];
  if (TOKEN.test(beforeQuery)) return null;
  const url = parseWebUrl(value);
  if (!url) return null;
  return `${url.protocol}//${url.host}${url.pathname}`;
}

/** Display/grouping form: no query values, no fragment, no credentials, no token text. */
export function sanitizedUrl(href: string): string {
  const value = String(href ?? "").trim();
  const scheme = value.match(/^([a-z][a-z0-9+.-]*):/i)?.[1]?.toLowerCase();
  if (scheme === "mailto" || scheme === "tel") return `${scheme}:`;
  if (TOKEN.test(value.split(/[?#]/)[0])) return "(personalised link)";
  const url = parseWebUrl(value.replace(/\{\{[^}]*\}\}/g, "x"));
  if (!url) return "(not a web link)";
  const keys = [...new Set([...url.searchParams.keys()].map((key) => key.slice(0, 64)))].sort();
  const query = keys.length ? `?${keys.map((key) => encodeURIComponent(key)).join("&")}` : "";
  return `${url.protocol}//${url.host}${url.pathname}${query}`.slice(0, 2048);
}

/** True only for an absolute http(s) URL without credentials whose scheme/host/port/path equal the catalogued base. */
export function destinationMatchesCatalogue(destination: string, catalogued: { redirectBase: string | null; tracked: boolean; kind: string }): boolean {
  if (!catalogued.tracked || catalogued.kind !== "web" || !catalogued.redirectBase) return false;
  if (destination.length > MAX_TRACKED_URL_LENGTH) return false;
  const url = parseWebUrl(destination);
  if (!url) return false;
  return `${url.protocol}//${url.host}${url.pathname}` === catalogued.redirectBase;
}

/** The catalogue of one email body (template HTML, before variables), as the send path's link policy plans it. */
export function catalogueEntriesFromTemplate(templateHtml: string, options: { purpose: string | null; tracking?: TrackingSetting; utm?: Record<string, unknown> | null; trackAllPurposes?: boolean }): CatalogueEntry[] {
  const { plan } = applyLinkPolicy(templateHtml, { purpose: options.purpose, tracking: options.tracking, utm: options.utm, trackAllPurposes: options.trackAllPurposes });
  return plan.links.map((link) => {
    const base = link.track ? redirectBaseOf(link.finalHref) : null;
    // A tracked link whose target can't be catalogued (a token in the host or path) is left untracked
    // by the rewrite too (see communication-html/click-tracking.ts), so it is recorded as not tracked.
    const tracked = link.track && base !== null && link.finalHref.length <= MAX_TRACKED_URL_LENGTH;
    return {
      linkKey: link.id,
      kind: link.kind,
      label: link.label.slice(0, 100),
      sanitizedUrl: sanitizedUrl(link.finalHref),
      redirectBase: tracked ? base : null,
      tracked,
      decision: tracked ? "TRACKED" : link.decision === "TRACKED" ? "NOT_TRACKABLE" : link.decision,
    };
  });
}
