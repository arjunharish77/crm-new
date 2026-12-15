import { recordClick } from "@/lib/server/comm-tracking";
import { TRACKING_HEADERS, trackingLimit, trackingMeta, trackingPage } from "@/lib/server/comm-tracking-http";

// Communications P3 WP-3L: the CRM's own click redirect for MARKETING email (owner decision Q7: tracking
// on by default for marketing, never for auth/transactional mail or unsubscribe links, which are never
// rewritten to this address). Public: reached from an email, no session.
//
// The token (AES-GCM; tenant, message, link and destination, none readable) is checked, the message must
// be a marketing email of that workspace, and the destination must match the link catalogue's scheme,
// host, port and path for that link. Only then: 302 to exactly that destination. Anything else gets a
// plain "link not available" page and never a redirect (no open redirect). The click is recorded once
// per client per 10 seconds, with bot/scanner heuristics; HEAD is redirected without recording.
export const dynamic = "force-dynamic";

async function handle(request: Request, params: Promise<{ token: string }>) {
  const { token } = await params;
  const limited = await trackingLimit(request, token, "click");
  if (!limited.allowed) return trackingPage(429, "Too many requests", "Please wait a moment and open the link again.");
  const result = await recordClick(token, trackingMeta(request));
  if (result.outcome === "REDIRECT") {
    return new Response(null, { status: 302, headers: { ...TRACKING_HEADERS, Location: result.destination } });
  }
  if (result.outcome === "UNAVAILABLE") return trackingPage(503, "Link temporarily unavailable", "We couldn't open this link right now. Please try again in a few minutes.");
  return trackingPage(404, "Link not available", "This link is not valid or is no longer available.");
}

export async function GET(request: Request, context: { params: Promise<{ token: string }> }) {
  return handle(request, context.params);
}

export async function HEAD(request: Request, context: { params: Promise<{ token: string }> }) {
  return handle(request, context.params);
}
