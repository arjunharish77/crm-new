import { checkRateLimit, clientIpFromRequest, connectionFromRequest } from "@/lib/server/rate-limit";
import { sha256Hex } from "@comm/contracts/recipient-hash";
import type { TrackingRequestMeta } from "@/lib/server/comm-tracking";
import { decodeClickToken, decodeOpenToken } from "@/lib/server/comm-tracking-token";

// Communications P3 WP-3L: shared pieces of the public tracking routes (/t/c/<token>, /t/o/<token>).
// Responses never echo the token, the destination of a refused link, or any id. Every answer is
// no-store, noindex and no-referrer, so neither a cache nor the destination learns the token.

export const TRACKING_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store, private",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
  "X-Content-Type-Options": "nosniff",
};

export function trackingMeta(request: Request): TrackingRequestMeta {
  const h = request.headers;
  return {
    method: request.method,
    userAgent: h.get("user-agent"),
    ip: clientIpFromRequest(request),
    purpose: h.get("purpose"),
    secPurpose: h.get("sec-purpose"),
    xMoz: h.get("x-moz"),
  };
}

/** Generous per-IP and per-token limits (mail scanners share addresses). The token is keyed by a hash prefix; one we never made has no counter of its own (ATK-04). */
export async function trackingLimit(request: Request, token: string, kind: "click" | "open") {
  const byIp = await checkRateLimit({ key: `comm-track:${kind}:ip:${connectionFromRequest(request)}`, limit: kind === "click" ? 600 : 1200, windowSeconds: 60 });
  if (!byIp.allowed || (kind === "click" ? decodeClickToken(token) : decodeOpenToken(token)).status === "invalid") return byIp;
  return checkRateLimit({ key: `comm-track:${kind}:tok:${sha256Hex(token).slice(0, 32)}`, limit: 60, windowSeconds: 60 });
}

const PAGE_STYLE = "font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;color:#1f2937;line-height:1.5";

/** A small, static HTML page (no script, no external resource, strict CSP). */
export function trackingPage(status: number, title: string, body: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title></head><body style="${PAGE_STYLE}"><h1 style="font-size:1.25rem">${title}</h1><p>${body}</p></body></html>`;
  return new Response(html, {
    status,
    headers: { ...TRACKING_HEADERS, "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" },
  });
}

// A transparent 1x1 GIF.
export const PIXEL_GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

export function pixelResponse(method: string): Response {
  return new Response(method === "HEAD" ? null : new Uint8Array(PIXEL_GIF), {
    status: 200,
    headers: { ...TRACKING_HEADERS, "Content-Type": "image/gif", "Content-Length": String(PIXEL_GIF.length) },
  });
}
