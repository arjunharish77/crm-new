import { recordOpen } from "@/lib/server/comm-tracking";
import { pixelResponse, trackingLimit, trackingMeta } from "@/lib/server/comm-tracking-http";

// Communications P3 WP-3L: the CRM's own open pixel for MARKETING email (owner decision Q7; opens are
// estimates). Public. Always answers the same transparent GIF, whatever the token, so it reveals nothing.
// A valid token for a marketing email records at most one open per client per minute (image proxies are
// counted and labelled, not flagged). HEAD records nothing.
export const dynamic = "force-dynamic";

async function handle(request: Request, params: Promise<{ token: string }>) {
  const { token } = await params;
  const limited = await trackingLimit(request, token, "open");
  if (limited.allowed) await recordOpen(token, trackingMeta(request));
  return pixelResponse(request.method);
}

export async function GET(request: Request, context: { params: Promise<{ token: string }> }) {
  return handle(request, context.params);
}

export async function HEAD(request: Request, context: { params: Promise<{ token: string }> }) {
  return handle(request, context.params);
}
