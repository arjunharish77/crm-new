import type { PreferencePageView } from "@/lib/server/comm-preferences";

// Communications P2 WP-H (spec §6, §11): the public preference page as plain server-rendered HTML,
// simplified by the owner decision of 14 Dec 2026 (do-not-contact flags): one "Unsubscribe from all
// emails" button, a confirmation, and "I unsubscribed by mistake" to undo the person's own unsubscribe.
// No JavaScript at all (no <script>, no client bundle, no app layout or providers): HTML forms that POST to
// the same URL and a 303 back. Every value is HTML-escaped. It shows only the sender's display name, the
// masked address and the links the workspace set (input I6); a missing link is simply not shown.
// Responses carry no-store, noindex and Referrer-Policy: no-referrer (the token is in the URL).

const escape = (value: unknown) =>
  String(value ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

export type PageNotice = "saved" | "unsubscribed" | "resubscribed" | "unchanged" | "error" | "rate_limited" | null;

const STYLE = `
:root{color-scheme:light dark;--bg:#f7f7f5;--fg:#1d1d1b;--muted:#5f5f5a;--card:#fff;--line:#d9d9d4;--accent:#1f6f4a;--danger:#a3261d}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--fg:#ecebe7;--muted:#a8a7a1;--card:#1f1f1d;--line:#3a3a37;--accent:#5fbf8f;--danger:#ef8a80}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:34rem;margin:0 auto;padding:2rem 1rem 3rem}h1{font-size:1.4rem;margin:0 0 .25rem}p{margin:.5rem 0}
.muted{color:var(--muted);font-size:.95rem}.card{background:var(--card);border:1px solid var(--line);border-radius:.6rem;padding:1rem;margin:1rem 0}
fieldset{border:0;margin:0;padding:0}legend{font-weight:600;margin-bottom:.5rem}
label.option{display:flex;gap:.75rem;align-items:flex-start;padding:.6rem 0;border-top:1px solid var(--line)}label.option:first-of-type{border-top:0}
label.option input{margin-top:.3rem;width:1.1rem;height:1.1rem;flex:none}.option span{display:block}.option small{color:var(--muted)}
button{font:inherit;border-radius:.45rem;padding:.6rem 1rem;border:1px solid var(--line);background:var(--card);color:var(--fg);cursor:pointer;width:100%;margin-top:.75rem}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}button.danger{color:var(--danger)}
button:focus-visible,a:focus-visible,input:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
.notice{border-left:4px solid var(--accent);padding:.5rem .75rem;background:var(--card)}.notice.error{border-color:var(--danger)}
footer{margin-top:2rem;font-size:.9rem;color:var(--muted)}footer a{color:inherit}footer ul{list-style:none;padding:0;margin:.25rem 0;display:flex;flex-wrap:wrap;gap:.25rem 1rem}
`;

function shell(title: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><meta name="referrer" content="no-referrer"><title>${escape(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;
}

function noticeHtml(notice: PageNotice) {
  switch (notice) {
    case "saved": return `<p class="notice" role="status">Your choices are saved.</p>`;
    case "unsubscribed": return `<p class="notice" role="status">You're unsubscribed. You won't get any more emails from us.</p>`;
    case "resubscribed": return `<p class="notice" role="status">Your unsubscribe is undone. You can get our emails again.</p>`;
    case "unchanged": return `<p class="notice" role="status">Nothing needed changing. Your choices were already saved.</p>`;
    case "rate_limited": return `<p class="notice error" role="alert">Too many attempts. Please wait a minute and try again.</p>`;
    case "error": return `<p class="notice error" role="alert">Your choice couldn't be saved. Please try again.</p>`;
    default: return "";
  }
}

function footer(view: Extract<PreferencePageView, { state: "valid" | "expired" }>) {
  const items: string[] = [];
  const link = (href: string, text: string) => `<li><a href="${escape(href)}" rel="noreferrer noopener" target="_blank">${escape(text)}</a></li>`;
  if (view.links.privacyPolicyUrl) items.push(link(view.links.privacyPolicyUrl, "Privacy policy"));
  if (view.links.acceptableUseUrl) items.push(link(view.links.acceptableUseUrl, "Acceptable use"));
  if (view.links.supportUrl) items.push(link(view.links.supportUrl, "Help"));
  if (view.links.supportEmail) items.push(`<li>Questions: <a href="mailto:${escape(view.links.supportEmail)}">${escape(view.links.supportEmail)}</a></li>`);
  const list = items.length ? `<ul>${items.join("")}</ul>` : `<p>For questions, reply to one of the emails you received from ${escape(view.displayName)}.</p>`;
  return `<footer>${list}<p>Emails sent by ${escape(view.displayName)} using Unnatify.</p></footer>`;
}

export function renderInvalidPage(notice: PageNotice = null) {
  return shell("Email preferences", `<h1>This link isn't valid</h1>${noticeHtml(notice)}<p class="muted">The link may be incomplete or too old. Use the unsubscribe link in a more recent email, or reply to the sender and ask to be removed.</p>`);
}

export function renderPreferencePage(view: PreferencePageView, notice: PageNotice = null) {
  if (view.state === "invalid") return renderInvalidPage(notice);
  const action = `/preferences/${encodeURIComponent(view.token)}`;
  const intro = `<h1>Email preferences</h1><p class="muted">For <strong>${escape(view.maskedAddress)}</strong> from ${escape(view.displayName)}.</p>`;
  const blocked = view.deliveryBlocked ? `<p class="notice error">Emails to this address can't currently be delivered, so none are being sent.</p>` : "";
  const unsubscribe = `<form method="post" action="${escape(action)}"><input type="hidden" name="action" value="unsubscribe"><button type="submit" class="danger">Unsubscribe from all emails from ${escape(view.displayName)}</button></form>`;
  const undo = `<form method="post" action="${escape(action)}"><input type="hidden" name="action" value="undo"><button type="submit">I unsubscribed by mistake</button></form>`;
  let card: string;
  if (view.unsubscribed) {
    card = `<p>You're unsubscribed. ${escape(view.displayName)} won't send you any more emails.</p>${view.canUndo ? `<p class="muted">Didn't mean to? You can undo it.</p>${undo}` : ""}`;
  } else if (view.state === "expired") {
    card = `<p>This link is old, so it can only unsubscribe you.</p>${unsubscribe}`;
  } else {
    card = `<p>You're getting emails from ${escape(view.displayName)}. Unsubscribing stops all of them.</p>${unsubscribe}`;
  }
  return shell("Email preferences", `${intro}${noticeHtml(notice)}${blocked}<div class="card">${card}</div>${footer(view)}`);
}

export const PREFERENCE_PAGE_HEADERS: Record<string, string> = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
};
