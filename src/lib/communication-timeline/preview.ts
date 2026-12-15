// Communications P2 WP-L: the sent email's HTML as an INERT preview document for the history modal
// (spec §10 modal rules, engineering choice E14). Pure string functions, no DOM: the server builds
// the document and the browser only puts it into <iframe sandbox="" srcdoc=...>.
//
// Layers (any one of them is enough for the main risks; together they cover each other):
//   1. the iframe has an EMPTY sandbox attribute: no scripts, no forms, no popups, no top
//      navigation, a unique opaque origin (src/components/record-feed/message-history-dialog.tsx);
//   2. a Content-Security-Policy as the document's first element: nothing remote loads (no tracking
//      pixel, no web font, no stylesheet, no SES tracked URL), only inline styles and data: images;
//      a later policy in the email can only add restrictions, never lift these;
//   3. this rewrite: script/iframe/object/embed/form/meta-refresh/base/link elements removed, event
//      handler attributes removed, and every link and resource URL attribute renamed so a click or a
//      fetch has nothing to go to ("Render non-interactive CTA in preview");
//   4. <base target="_blank">: a link that slipped through would need a popup, which the sandbox
//      refuses.
// The stored snapshot is never changed; this is a view.

import { REDACTED_UNSUBSCRIBE_LINK } from "@/lib/communication-snapshots/format";

export const PREVIEW_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; form-action 'none'; base-uri 'none'";

// Signed preference-page and one-click links carry the recipient's token. WP-K's viewer copy removes
// the List-Unsubscribe targets; the visible preference link in the body (WP-J buildPreferenceLinks)
// is a different URL, so it is removed here too: a viewer must never be able to change the
// recipient's choices.
const TOKEN_LINK = /https?:\/\/[^\s"'<>]*\/(?:preferences|api\/public\/comm\/unsubscribe)\/pt1\.[a-z0-9]{2,16}\.[A-Za-z0-9_-]{40,1200}/g;
// Legacy unsubscribe links carry the raw outbox id (audit F15).
const LEGACY_UNSUBSCRIBE_LINK = /https?:\/\/[^\s"'<>]*\/(?:api\/public\/)?unsubscribe\/[A-Za-z0-9_-]{8,128}/g;

export function scrubRecipientLinks(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value.replace(TOKEN_LINK, REDACTED_UNSUBSCRIBE_LINK).replace(LEGACY_UNSUBSCRIBE_LINK, REDACTED_UNSUBSCRIBE_LINK);
}

const DROP_WITH_CONTENT = /<(script|iframe|object|embed|noscript|template|frameset|frame|applet|svg|math)\b[\s\S]*?<\/\1\s*>/gi;
const DROP_TAG = /<\/?(script|iframe|object|embed|noscript|template|frameset|frame|applet|form|base|link|meta|portal|svg|math)\b[^>]*>/gi;
// Attribute name (after whitespace, a quote or a slash) followed by its value in any quoting style.
const attr = (names: string) => new RegExp(`([\\s"'/])(?:${names})\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s>]+)`, "gi");
const EVENT_HANDLERS = attr("on[a-z]+");
const URL_ATTRIBUTES = attr("href|src|srcset|action|formaction|background|poster|xlink:href|ping|lowsrc|dynsrc|data|codebase|cite|longdesc|usemap|target|http-equiv");
// A data: image may stay (it is already inside the document); anything else is renamed.
const DATA_IMAGE_SRC = /([\s"'/])src\s*=\s*("data:image\/(?:png|gif|jpeg|webp);base64,[A-Za-z0-9+/=]+"|'data:image\/(?:png|gif|jpeg|webp);base64,[A-Za-z0-9+/=]+')/gi;

/** Makes the email HTML inert (see the header). Pure; safe on any input. */
export function inertEmailHtml(html: string): string {
  let out = String(html);
  // Keep data: images: protect them from the URL rewrite with a marker the rewrite can't match.
  out = out.replace(DATA_IMAGE_SRC, (_match, lead: string, value: string) => `${lead}data-inline-src=${value}`);
  out = out.replace(/<!--[\s\S]*?-->/g, "");
  let previous: string;
  do {
    previous = out;
    out = out.replace(DROP_WITH_CONTENT, "");
  } while (out !== previous);
  out = out.replace(DROP_TAG, "");
  out = out.replace(EVENT_HANDLERS, "$1data-removed-handler");
  out = out.replace(URL_ATTRIBUTES, "$1data-removed-url");
  // CSS url(...) and @import in inline styles: the CSP already blocks the fetch; remove them anyway.
  out = out.replace(/url\s*\(\s*(['"]?)(?!data:image\/)[^)]*\1\s*\)/gi, "none");
  out = out.replace(/@import\b[^;]*;?/gi, "");
  out = out.replace(/([\s"'/])data-inline-src=/gi, "$1src=");
  return out;
}

/** The full srcdoc document for the sandboxed frame. */
export function buildInertPreviewDocument(html: string): string {
  const body = inertEmailHtml(scrubRecipientLinks(html) ?? "");
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}"><meta charset="utf-8"><base target="_blank"><style>body{margin:0;padding:12px;font-family:system-ui,sans-serif;word-wrap:break-word}a{cursor:default}img{max-width:100%;height:auto}</style></head><body>${body}</body></html>`;
}
