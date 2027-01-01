import { applyPreferenceForm, loadPreferencePage } from "@/lib/server/comm-preferences";
import { PREFERENCE_PAGE_HEADERS, renderInvalidPage, renderPreferencePage, type PageNotice } from "@/lib/server/comm-preference-page";
import { logPublicPreferenceFailure, publicPreferenceLimit } from "@/lib/server/comm-preference-http";
import { PREFERENCE_TOKEN_PATTERN } from "@/lib/communication-preferences/list-unsubscribe";
import { readAtMost } from "@/lib/server/read-at-most";

// Communications P2 WP-H (spec §6, §11): the public email preference page (owner decision 14 Dec 2026:
// unsubscribe from all email = Do not Email on every matching lead, plus an undo). No sign-in; the opaque
// signed token in the path is the only credential, and it names no tenant, record or address.
// Plain HTML without JavaScript: GET shows (never changes anything, so link scanners are harmless),
// POST saves the form and answers 303 back to GET (post/redirect/get). Rate-limited per IP and per
// token. Every failure looks the same from outside (no oracle for which part of a token was wrong).

export const dynamic = "force-dynamic";

const NOTICES = new Set<PageNotice>(["saved", "unsubscribed", "resubscribed", "unchanged", "error", "rate_limited"]);

function html(body: string, status = 200, extra: Record<string, string> = {}) {
  return new Response(body, { status, headers: { ...PREFERENCE_PAGE_HEADERS, ...extra } });
}

export async function GET(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  try {
    if (!PREFERENCE_TOKEN_PATTERN.test(token)) return html(renderInvalidPage(), 404);
    const limit = await publicPreferenceLimit(request, token, "page");
    if (!limit.allowed) return html(renderInvalidPage("rate_limited"), 429, { "Retry-After": String(limit.resetSeconds) });
    const view = await loadPreferencePage(token);
    if (view.state === "invalid") return html(renderInvalidPage(), 404);
    const requested = new URL(request.url).searchParams.get("n") as PageNotice;
    return html(renderPreferencePage(view, NOTICES.has(requested) ? requested : null));
  } catch (error) {
    logPublicPreferenceFailure("COMM_PREFERENCE_PAGE_FAILED", error);
    return html(renderInvalidPage("error"), 500);
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  try {
    if (!PREFERENCE_TOKEN_PATTERN.test(token)) return html(renderInvalidPage(), 404);
    const limit = await publicPreferenceLimit(request, token, "form");
    if (!limit.allowed) return html(renderInvalidPage("rate_limited"), 429, { "Retry-After": String(limit.resetSeconds) });
    const text = await readAtMost(request, 8192);
    if (text === null) return html(renderInvalidPage("error"), 413);
    const form = new URLSearchParams(text);
    const action = form.get("action") ?? "";
    const result = await applyPreferenceForm(token, { action });
    if (!result.ok) return html(renderInvalidPage(), 404);
    const notice = result.changed === 0 ? "unchanged" : action === "undo" ? "resubscribed" : "unsubscribed";
    // Relative Location: the browser resolves it against this page (no host header trusted).
    return new Response(null, { status: 303, headers: { Location: `/preferences/${encodeURIComponent(token)}?n=${notice}`, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
  } catch (error) {
    logPublicPreferenceFailure("COMM_PREFERENCE_FORM_FAILED", error);
    return html(renderInvalidPage("error"), 500);
  }
}
