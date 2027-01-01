import { applyOneClickUnsubscribe } from "@/lib/server/comm-preferences";
import { logPublicPreferenceFailure, publicPreferenceLimit } from "@/lib/server/comm-preference-http";
import { PREFERENCE_TOKEN_PATTERN } from "@/lib/communication-preferences/list-unsubscribe";
import { readAtMost } from "@/lib/server/read-at-most";

// Communications P2 WP-H (RFC 8058; spec §6, §11): the List-Unsubscribe one-click endpoint.
// POST (from the mail provider, body "List-Unsubscribe=One-Click", no cookies, no sign-in) unsubscribes the
// person from all email of the workspace: an opt-out record plus Do not Email on every lead with the same
// address (owner decision 14 Dec 2026). Idempotent: a repeat answers 200 and records nothing new.
// Any POST to a valid token unsubscribes (RFC 8058 §3.2: the body is a hint, the URL is the intent).
// GET never changes anything (link scanners); it sends a person to the preference page.

export const dynamic = "force-dynamic";

const HEADERS = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };

export async function POST(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  try {
    if (!PREFERENCE_TOKEN_PATTERN.test(token)) return Response.json({ ok: false }, { status: 404, headers: HEADERS });
    const limit = await publicPreferenceLimit(request, token, "oneclick");
    if (!limit.allowed) return Response.json({ ok: false }, { status: 429, headers: { ...HEADERS, "Retry-After": String(limit.resetSeconds) } });
    // The body is a hint only ("List-Unsubscribe=One-Click"): a short one is taken in, a long one is left unread.
    await readAtMost(request, 4096).catch(() => null);
    const result = await applyOneClickUnsubscribe(token);
    if (!result.ok) return Response.json({ ok: false }, { status: 404, headers: HEADERS });
    return Response.json({ ok: true }, { status: 200, headers: HEADERS });
  } catch (error) {
    logPublicPreferenceFailure("COMM_ONE_CLICK_FAILED", error);
    return Response.json({ ok: false }, { status: 500, headers: HEADERS });
  }
}

export async function GET(_request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!PREFERENCE_TOKEN_PATTERN.test(token)) return Response.json({ ok: false }, { status: 404, headers: HEADERS });
  return new Response(null, { status: 303, headers: { ...HEADERS, Location: `/preferences/${encodeURIComponent(token)}` } });
}
