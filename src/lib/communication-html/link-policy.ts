import { decodeEntities, encodeAttribute, getAttribute, scanHtml, serializeOpenTag, type HtmlToken } from "@/lib/communication-html/html-scan";

// Communications P3 WP-3C (P3_PLAN §6.7 link rules; LEDGER P3-01 Q7; finding P3-F9): the link
// policy for one email. Pure and client-safe. Runs on the stored template HTML BEFORE variables are
// filled (so unsubscribe and preference links are still recognisable as their placeholders).
//
// | Purpose                                   | Click/open tracking            | UTM                    |
// |-------------------------------------------|--------------------------------|------------------------|
// | MARKETING                                 | ON by default (Q7); the author  | appended when the      |
// |                                           | may turn it off per campaign   | campaign configures it |
// | TRANSACTIONAL, BUSINESS_COMMUNICATION,    | never                          | never                  |
// | AUTHENTICATION, SYSTEM, unknown           |                                |                        |
//
// Never tracked and never given UTM, whatever the purpose: unsubscribe and preference links
// ({{system.unsubscribe_url}}, {{system.preference_url}}, or a link that looks like an unsubscribe
// or preference address), mailto: and tel: links, and links the author marked "don't track"
// (ses:no-track in the template, from noTrack in the block document).
//
// What "tracked" means here: the anchor is left WITHOUT ses:no-track, so SES click tracking (when the
// tenant's -mkt configuration set has it on) may rewrite it. Every link that must not be tracked gets
// ses:no-track, including every link of a non-marketing message (defence in depth: even a wrongly
// configured set can't rewrite them). This module only PLANS the CRM's own tracking redirect. P3 WP-3L
// chose the CRM's own redirect and pixel over SES tracking (no AWS change; tenant-bound tokens; a link
// catalogue): the delivery pipeline applies the plan through click-tracking.ts when the send path
// supplies a token hook, and `clickRewrite` then says REDIRECT.

export const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"] as const;
export type UtmKey = (typeof UTM_KEYS)[number];
export type UtmParameters = Partial<Record<UtmKey, string>>;

export type TrackingSetting = boolean | { clicks?: boolean; opens?: boolean } | null | undefined;

export type LinkPolicyOptions = {
  /** Template / message purpose (spec §9 categories). Anything but MARKETING is never tracked. */
  purpose: string | null | undefined;
  /** Campaign tracking choice. Undefined = the Q7 default (on for marketing). */
  tracking?: TrackingSetting;
  /** Campaign UTM defaults (MarketingCampaign."utmDefaults" / campaign version utmDefaults). */
  utm?: Record<string, unknown> | null;
  /**
   * Track web links whatever the purpose (owner decision 22 Dec 2026: every workspace email to leads;
   * the send path sets it only for workspace mail, never for platform sign-in/system mail). UTM stays
   * marketing-only; unsubscribe/preference, non-web and author no-track links are still never tracked.
   */
  trackAllPurposes?: boolean;
};

export type LinkKind = "web" | "mailto" | "tel" | "unsubscribe" | "preference" | "other";
export type LinkDecision = "TRACKED" | "NOT_MARKETING" | "SYSTEM_LINK" | "NON_WEB_SCHEME" | "AUTHOR_NO_TRACK" | "TRACKING_OFF";

export type PlannedLink = {
  /** Stable within this HTML: link-1, link-2, … in document order. */
  id: string;
  kind: LinkKind;
  /** Visible text (or the linked image's alt), whitespace collapsed, at most 100 characters. */
  label: string;
  /** The href as written in the template (tokens left in place). */
  href: string;
  /** The href after the policy (UTM appended where it applies). */
  finalHref: string;
  track: boolean;
  decision: LinkDecision;
  utmAdded: UtmKey[];
};

export type LinkPlan = {
  purpose: string | null;
  marketing: boolean;
  /** Links may be tracked: marketing, or trackAllPurposes (22 Dec 2026). */
  trackable?: boolean;
  clickTracking: boolean;
  /** Open tracking (the SES pixel). Reported for WP-3I/3L; opens are estimates (Q7). */
  openTracking: boolean;
  /**
   * PLAN_ONLY: links are only marked (applyLinkPolicy's own result, and a delivery without a tracking hook).
   * REDIRECT: the delivery pipeline rewrote the tracked links to the CRM's click redirect (P3 WP-3L,
   * communication-html/click-tracking.ts); `rewrittenLinkCount` and `openPixel` say what was applied.
   */
  clickRewrite: "PLAN_ONLY" | "REDIRECT";
  rewrittenLinkCount?: number;
  openPixel?: boolean;
  utm: UtmParameters;
  links: PlannedLink[];
  linkCount: number;
  trackedLinkCount: number;
};

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** Keeps the five standard UTM keys with short, single-line, non-empty string values. */
export function normalizeUtm(utm: Record<string, unknown> | null | undefined): UtmParameters {
  const out: UtmParameters = {};
  if (!utm || typeof utm !== "object") return out;
  for (const key of UTM_KEYS) {
    const value = (utm as Record<string, unknown>)[key];
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 200 || CONTROL.test(trimmed) || /\{\{|\}\}/.test(trimmed)) continue;
    out[key] = trimmed;
  }
  return out;
}

function trackingFor(options: LinkPolicyOptions) {
  const marketing = options.purpose === "MARKETING";
  const trackable = marketing || options.trackAllPurposes === true;
  const setting = options.tracking;
  const clicks = trackable && (setting === undefined || setting === null ? true : typeof setting === "boolean" ? setting : setting.clicks !== false);
  const opens = trackable && (setting === undefined || setting === null ? true : typeof setting === "boolean" ? setting : setting.opens !== false);
  return { marketing, trackable, clicks, opens };
}

const SYSTEM_UNSUBSCRIBE = /^\{\{\s*system\.unsubscribe_url\s*\}\}$/;
const SYSTEM_PREFERENCE = /^\{\{\s*system\.preference_url\s*\}\}$/;
/** A hard-coded unsubscribe or preference address in custom HTML is treated like the placeholder. */
const LOOKS_LIKE_UNSUBSCRIBE = /unsubscribe|opt[-_]?out|list-manage\.com\/unsubscribe/i;
const LOOKS_LIKE_PREFERENCE = /email[-_]?preferences|preference[-_]?cent(?:er|re)|manage[-_]?preferences|\/preferences(?:[/?#]|$)/i;

export function classifyLink(href: string): LinkKind {
  const value = href.trim();
  if (SYSTEM_UNSUBSCRIBE.test(value)) return "unsubscribe";
  if (SYSTEM_PREFERENCE.test(value)) return "preference";
  const scheme = value.match(/^([a-z][a-z0-9+.-]*):/i)?.[1]?.toLowerCase();
  if (scheme === "mailto") return "mailto";
  if (scheme === "tel") return "tel";
  if (scheme === "https" || scheme === "http") {
    if (LOOKS_LIKE_UNSUBSCRIBE.test(value)) return "unsubscribe";
    if (LOOKS_LIKE_PREFERENCE.test(value)) return "preference";
    return "web";
  }
  return "other";
}

function safeDecode(value: string) {
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    return value;
  }
}

/** Appends the UTM keys the link does not already carry. Never touches the scheme, host or path. */
export function appendUtm(href: string, utm: UtmParameters): { href: string; added: UtmKey[] } {
  const keys = UTM_KEYS.filter((key) => utm[key] !== undefined);
  if (!keys.length) return { href, added: [] };
  const hashAt = href.indexOf("#");
  const base = hashAt === -1 ? href : href.slice(0, hashAt);
  const fragment = hashAt === -1 ? "" : href.slice(hashAt);
  const queryAt = base.indexOf("?");
  const query = queryAt === -1 ? "" : base.slice(queryAt + 1);
  const present = new Set(query.split("&").filter(Boolean).map((pair) => safeDecode(pair.split("=")[0]).toLowerCase()));
  const added = keys.filter((key) => !present.has(key));
  if (!added.length) return { href, added: [] };
  const separator = queryAt === -1 ? "?" : base.endsWith("?") || base.endsWith("&") ? "" : "&";
  const params = added.map((key) => `${key}=${encodeURIComponent(utm[key] as string)}`).join("&");
  return { href: `${base}${separator}${params}${fragment}`, added };
}

function labelFor(tokens: readonly HtmlToken[], openIndex: number): string {
  let depth = 0;
  let text = "";
  let alt = "";
  for (let i = openIndex + 1; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type === "open" && token.name === "a") depth += 1;
    if (token.type === "close" && token.name === "a") {
      if (depth === 0) break;
      depth -= 1;
    }
    if (token.type === "text") text += decodeEntities(token.raw);
    if (token.type === "open" && token.name === "img" && !alt) alt = decodeEntities(getAttribute(token, "alt")?.value ?? "");
  }
  const label = (text.replace(/\s+/g, " ").trim() || alt.replace(/\s+/g, " ").trim()).slice(0, 100);
  return label;
}

/**
 * Applies the link policy: ses:no-track on every link that must not be tracked, UTM where it
 * applies, and the plan describing each link. Deterministic; untouched bytes stay as they were.
 */
export function applyLinkPolicy(html: string, options: LinkPolicyOptions): { html: string; plan: LinkPlan } {
  const { marketing, trackable, clicks, opens } = trackingFor(options);
  const utm = marketing ? normalizeUtm(options.utm) : {};
  const tokens = scanHtml(String(html ?? ""));
  const links: PlannedLink[] = [];
  const out = tokens.map((token, index) => {
    if (token.type !== "open" || token.name !== "a") return token;
    const hrefAttr = getAttribute(token, "href");
    if (!hrefAttr || hrefAttr.value === null) return token;
    const href = decodeEntities(hrefAttr.value).trim();
    const kind = classifyLink(href);
    const authorNoTrack = !!getAttribute(token, "ses:no-track");
    let decision: LinkDecision;
    if (!trackable) decision = "NOT_MARKETING";
    else if (kind === "unsubscribe" || kind === "preference") decision = "SYSTEM_LINK";
    else if (kind !== "web") decision = "NON_WEB_SCHEME";
    else if (authorNoTrack) decision = "AUTHOR_NO_TRACK";
    else if (!clicks) decision = "TRACKING_OFF";
    else decision = "TRACKED";
    const utmEligible = marketing && kind === "web" && !authorNoTrack;
    const { href: finalHref, added } = utmEligible ? appendUtm(href, utm) : { href, added: [] as UtmKey[] };
    const track = decision === "TRACKED";
    links.push({ id: `link-${links.length + 1}`, kind, label: labelFor(tokens, index), href, finalHref, track, decision, utmAdded: added });
    if (finalHref === href && (track || authorNoTrack)) return token;
    const attrs = token.attrs
      .filter((attr) => attr.name !== "ses:no-track")
      .map((attr) => (attr.name === "href" && finalHref !== href ? { ...attr, value: encodeAttribute(finalHref) } : attr));
    const next = { ...token, attrs: track ? attrs : [{ name: "ses:no-track", value: null }, ...attrs] };
    return { ...next, raw: serializeOpenTag(next) };
  });
  return {
    html: out.map((token) => token.raw).join(""),
    plan: {
      purpose: options.purpose ?? null,
      marketing,
      trackable,
      clickTracking: clicks,
      openTracking: opens,
      clickRewrite: "PLAN_ONLY",
      utm,
      links,
      linkCount: links.length,
      trackedLinkCount: links.filter((link) => link.track).length,
    },
  };
}
