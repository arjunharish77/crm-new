// Communications P3 WP-3L (P3_PLAN §6.12 "suspected automated clicks"): heuristics for clicks and opens
// that a machine probably made (mail security scanners, link prefetchers, image proxies). Pure.
//
// Flagged events stay in totals; they are excluded from "human-like" counts and from attribution by
// default, and are never called verified. The flags are heuristics, not proof, in both directions.
//
// Signals:
//   SCANNER_USER_AGENT  the user agent names a known scanner, crawler, HTTP library or headless browser
//   NO_USER_AGENT       no user agent at all
//   PREFETCH            the request says it is a prefetch/prerender (Purpose / Sec-Purpose / X-Moz)
//   HEAD_REQUEST        HEAD instead of GET (link checkers)
//   FAST_AFTER_SEND     the click came within FAST_CLICK_SECONDS of the provider accepting the message
//   LINK_BURST          LINK_BURST_MIN_LINKS or more different links of the same message clicked within
//                       LINK_BURST_SECONDS (a scanner opening every link)
// Opens: an image proxy (Gmail, Yahoo, Apple privacy protection) is labelled IMAGE_PROXY but NOT flagged:
// a proxied open is still the best estimate there is, and opens are labelled estimates anyway (Q7).
// Except (22 Dec 2026, Unnati Vidya test): an open within FAST_OPEN_SECONDS of sending is automatic,
// whatever the client. A browser-like fetch came 2 s after SES accepted the email, before the phone's
// notification; the person's own open (Gmail app, through Google's proxy) came at 22 s.

export const FAST_CLICK_SECONDS = 10;
export const FAST_OPEN_SECONDS = 10;
export const LINK_BURST_SECONDS = 5;
export const LINK_BURST_MIN_LINKS = 3;
/** Repeats from the same client within this window are one event (idempotent recording). */
export const CLICK_DEDUPE_SECONDS = 10;
export const OPEN_DEDUPE_SECONDS = 60;

export type AutomationReason = "SCANNER_USER_AGENT" | "PREFETCH" | "HEAD_REQUEST" | "NO_USER_AGENT" | "FAST_AFTER_SEND" | "LINK_BURST";
export type ClientClass = "BROWSER" | "SCANNER" | "PREFETCH" | "IMAGE_PROXY" | "UNKNOWN";

const SCANNER_UA = new RegExp([
  "bot\\b", "crawler", "spider", "slurp", "scanner", "preview", "headless", "phantomjs", "puppeteer", "playwright", "selenium",
  "python-requests", "python-urllib", "aiohttp", "httpx", "curl/", "wget/", "go-http-client", "java/", "okhttp", "libwww", "apache-httpclient",
  "node-fetch", "axios/", "undici", "postmanruntime", "insomnia",
  "barracuda", "mimecast", "proofpoint", "ppops", "forcepoint", "trendmicro", "trend micro", "symantec", "messagelabs", "sophos", "fortiguard",
  "cisco", "ironport", "zscaler", "safelinks", "safe links", "linkscanner", "urldefense", "checkpoint", "check point", "avanan", "abnormal",
  "microsoft office existence discovery", "ms-office", "microsoft-webdav", "outlook-ios-linkpreview", "skypeuripreview", "whatsapp", "slackbot",
  "facebookexternalhit", "twitterbot", "linkedinbot", "discordbot", "telegrambot", "googleother", "bingpreview",
].join("|"), "i");
const IMAGE_PROXY_UA = /googleimageproxy|ggpht\.com|yahoomailproxy|ymailproxy|apple.*mail.*privacy|mailprivacyprotection/i;

export type TrackingRequestFacts = {
  kind: "CLICK" | "OPEN";
  method: string;
  userAgent: string | null;
  purpose?: string | null;
  secPurpose?: string | null;
  xMoz?: string | null;
  /** Seconds since the provider accepted the message (null when not known yet). */
  secondsSinceSend: number | null;
};

export type AutomationVerdict = { suspectedAutomated: boolean; reasons: AutomationReason[]; clientClass: ClientClass };

export function classifyTrackingRequest(facts: TrackingRequestFacts): AutomationVerdict {
  const reasons: AutomationReason[] = [];
  const ua = (facts.userAgent ?? "").trim().slice(0, 512);
  const prefetch = /prefetch|prerender|preview/i.test(`${facts.purpose ?? ""} ${facts.secPurpose ?? ""} ${facts.xMoz ?? ""}`);
  let clientClass: ClientClass = "BROWSER";
  const fastOpen = facts.kind === "OPEN" && facts.secondsSinceSend !== null && facts.secondsSinceSend >= -300 && facts.secondsSinceSend < FAST_OPEN_SECONDS;
  if (facts.kind === "OPEN" && IMAGE_PROXY_UA.test(ua)) {
    return fastOpen ? { suspectedAutomated: true, reasons: ["FAST_AFTER_SEND"], clientClass: "IMAGE_PROXY" } : { suspectedAutomated: false, reasons: [], clientClass: "IMAGE_PROXY" };
  }
  if (!ua) {
    reasons.push("NO_USER_AGENT");
    clientClass = "UNKNOWN";
  } else if (SCANNER_UA.test(ua)) {
    reasons.push("SCANNER_USER_AGENT");
    clientClass = "SCANNER";
  }
  if (prefetch) {
    reasons.push("PREFETCH");
    clientClass = "PREFETCH";
  }
  if (String(facts.method).toUpperCase() === "HEAD") reasons.push("HEAD_REQUEST");
  if (facts.kind === "CLICK" && facts.secondsSinceSend !== null && facts.secondsSinceSend >= -300 && facts.secondsSinceSend < FAST_CLICK_SECONDS) reasons.push("FAST_AFTER_SEND");
  if (fastOpen) reasons.push("FAST_AFTER_SEND");
  return { suspectedAutomated: reasons.length > 0, reasons, clientClass };
}

/**
 * LINK_BURST: given the clicks already recorded for the message (link key and time) and this click,
 * whether at least LINK_BURST_MIN_LINKS different links fall within LINK_BURST_SECONDS of this click.
 * Returns the ids of the earlier events that belong to the burst (they get flagged too).
 */
export function linkBurst(previous: Array<{ id: string; linkKey: string; occurredAt: Date }>, current: { linkKey: string; occurredAt: Date }): { burst: boolean; memberIds: string[] } {
  const windowMs = LINK_BURST_SECONDS * 1000;
  const near = previous.filter((event) => Math.abs(event.occurredAt.getTime() - current.occurredAt.getTime()) <= windowMs);
  const links = new Set([current.linkKey, ...near.map((event) => event.linkKey)]);
  if (links.size < LINK_BURST_MIN_LINKS) return { burst: false, memberIds: [] };
  return { burst: true, memberIds: near.map((event) => event.id) };
}

/** The dedupe window start for an event at `at` (repeats in the same window from the same client are one event). */
export function dedupeWindow(kind: "CLICK" | "OPEN", at: Date): number {
  const seconds = kind === "CLICK" ? CLICK_DEDUPE_SECONDS : OPEN_DEDUPE_SECONDS;
  return Math.floor(at.getTime() / (seconds * 1000));
}
