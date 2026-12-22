import { decodeEntities, encodeAttribute, getAttribute, scanHtml, serializeOpenTag } from "@/lib/communication-html/html-scan";
import type { LinkPlan, PlannedLink } from "@/lib/communication-html/link-policy";

// Communications P3 WP-3L (P3_PLAN §6.7 link rules, §6.12; LEDGER P3-01 Q7): the send-time rewrite of a
// MARKETING email's tracked links to the CRM's own click redirect (GET /t/c/<token>), and the optional
// open pixel (GET /t/o/<token>). Pure and client-safe: the caller supplies the token-minting hook
// (src/lib/server/comm-tracking-token.ts), bound to the tenant and the message.
//
// It runs on the PERSONALISED HTML, after WP-3C's link policy and variables, so the destination inside
// each token is the exact URL the email would otherwise have linked to (UTM included). Anchors are
// matched to the link plan by document order (variables never add or remove an anchor).
//
// Never rewritten, whatever the hook says:
// - any link the plan did not mark TRACKED: every link of non-marketing mail (auth, system,
//   transactional, business), unsubscribe and preference links, mailto:/tel:, author "don't track"
//   links, and every link when the campaign turned tracking off;
// - a link whose final URL isn't an absolute http(s) URL, or is longer than the tracked-URL limit.
// A rewritten anchor also carries ses:no-track, so a provider-side tracker can never wrap the redirect.
// The pixel is added only when the plan says opens are tracked (marketing, tracking on).

export type ClickTrackingHook = {
  /** The redirect URL for one tracked link, or null to leave it as it is (e.g. too long to carry). */
  clickUrl(link: PlannedLink, destination: string): string | null;
  /** The open pixel URL, or null for no pixel. */
  openPixelUrl?(): string | null;
};

export type ClickTrackingResult = { html: string; rewritten: number; pixel: boolean };

const MAX_DESTINATION = 2000;

function isWebUrl(value: string) {
  if (value.length > MAX_DESTINATION || !/^https?:\/\//i.test(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password && !!url.hostname;
  } catch {
    return false;
  }
}

const PIXEL_STYLE = "display:block;width:1px;height:1px;border:0;margin:0;padding:0;overflow:hidden";

export function applyClickTracking(html: string, plan: LinkPlan, hook: ClickTrackingHook | null | undefined): ClickTrackingResult {
  if (!hook || !(plan.marketing || plan.trackable) || (!plan.clickTracking && !plan.openTracking)) return { html, rewritten: 0, pixel: false };
  const tokens = scanHtml(String(html ?? ""));
  let anchor = 0;
  let rewritten = 0;
  const out = tokens.map((token) => {
    if (token.type !== "open" || token.name !== "a") return token;
    const hrefAttr = getAttribute(token, "href");
    if (!hrefAttr || hrefAttr.value === null) return token;
    const link = plan.links[anchor];
    anchor += 1;
    if (!plan.clickTracking || !link || !link.track || link.kind !== "web" || getAttribute(token, "ses:no-track")) return token;
    const destination = decodeEntities(hrefAttr.value).trim();
    if (!isWebUrl(destination)) return token;
    const redirect = hook.clickUrl(link, destination);
    if (!redirect) return token;
    const attrs = token.attrs.map((attr) => (attr.name === "href" ? { ...attr, value: encodeAttribute(redirect) } : attr));
    const next = { ...token, attrs: [{ name: "ses:no-track", value: null }, ...attrs] };
    rewritten += 1;
    return { ...next, raw: serializeOpenTag(next) };
  });
  // The plan and the HTML disagree (it was not made from this HTML): change nothing.
  if (anchor !== plan.links.length) return { html, rewritten: 0, pixel: false };
  const src = plan.openTracking ? hook.openPixelUrl?.() ?? null : null;
  const withPixel = addOpenPixel(out.map((token) => token.raw).join(""), src);
  return { html: withPixel.html, rewritten, pixel: withPixel.pixel };
}

/**
 * The open pixel (GET /t/o/<token>) placed just before </body>, or at the end. Campaign mail gets it from
 * applyClickTracking; one-to-one mail a person sends from a record gets it on its own (22 Dec 2026,
 * owner: opens tracked on every one-to-one email; links are not rewritten there). No URL: unchanged.
 */
export function addOpenPixel(html: string, src: string | null | undefined): { html: string; pixel: boolean } {
  if (!src || !isWebUrl(src)) return { html, pixel: false };
  const img = `<img src="${encodeAttribute(src)}" width="1" height="1" alt="" style="${PIXEL_STYLE}" />`;
  const closeBody = html.search(/<\/body\s*>/i);
  return { html: closeBody === -1 ? `${html}${img}` : `${html.slice(0, closeBody)}${img}${html.slice(closeBody)}`, pixel: true };
}
