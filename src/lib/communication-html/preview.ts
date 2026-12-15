import { getAttribute, scanHtml, serializeOpenTag } from "@/lib/communication-html/html-scan";

// Communications P3 WP-3C (P3_PLAN §6.7 "Preview"; spec §14 sandboxed preview): turns a filled-in
// email into the document the builder shows in <iframe sandbox="" srcdoc=…>. Pure and client-safe.
//
// - A Content-Security-Policy meta tag: nothing loads or runs (default-src 'none'), inline styles
//   only, no forms, no base, no frames. Remote images are blocked unless the viewer chooses to load
//   them (img-src https: then); they never go through a tracking path, because the preview HTML has
//   no SES pixel and no rewritten links.
// - Links are inert: href is removed and kept as a tooltip (title), so a click can't navigate the
//   frame or open anything; the sandbox (no allow-scripts, allow-popups, allow-top-navigation,
//   allow-same-origin or allow-forms) is the second wall.
// - Blocked images keep their alt text and a dashed outline.

export const PREVIEW_IFRAME_SANDBOX = "";

export function previewCsp(loadImages: boolean) {
  return [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    `img-src ${loadImages ? "https:" : "'none'"}`,
    "font-src 'none'",
    "script-src 'none'",
    "connect-src 'none'",
    "frame-src 'none'",
    "media-src 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");
}

const PREVIEW_STYLE = "a[title]{cursor:default}img[data-preview-blocked]{outline:1px dashed #9aa0a6;min-height:24px;min-width:24px;font-size:12px;color:#5f6368}";

export function buildPreviewDocument(html: string, options: { loadImages?: boolean } = {}): string {
  const loadImages = options.loadImages === true;
  const tokens = scanHtml(String(html ?? ""));
  let insertedHead = false;
  const out = tokens.map((token) => {
    if (token.type !== "open") return token.raw;
    if (token.name === "head" && !insertedHead) {
      insertedHead = true;
      return `${token.raw}\n<meta http-equiv="Content-Security-Policy" content="${previewCsp(loadImages)}">\n<style>${PREVIEW_STYLE}</style>`;
    }
    if (token.name === "a") {
      const href = getAttribute(token, "href");
      const attrs = token.attrs.filter((attr) => attr.name !== "href" && attr.name !== "target" && attr.name !== "title");
      if (href?.value) attrs.push({ name: "title", value: href.value });
      return serializeOpenTag({ ...token, attrs });
    }
    if (token.name === "img" && !loadImages) {
      const attrs = token.attrs.filter((attr) => attr.name !== "src" && attr.name !== "srcset");
      attrs.push({ name: "data-preview-blocked", value: "true" });
      return serializeOpenTag({ ...token, attrs });
    }
    return token.raw;
  });
  const body = out.join("");
  if (insertedHead) return body;
  return `<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="${previewCsp(loadImages)}"><style>${PREVIEW_STYLE}</style></head><body>${body}</body></html>`;
}
