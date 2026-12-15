// Communications P3 WP-3C: a small tokenizer for the NORMALIZED HTML this pipeline produces (the
// block renderer's own output and the shared sanitizer's output). Pure and client-safe.
//
// It is not a general HTML parser. It relies on the invariants of those two producers:
// - text never contains a raw "<" or ">" (both escape them);
// - attribute values are double-quoted with '"', "<" and ">" escaped (sanitize-html and the
//   renderer both write them that way);
// - comments are absent (the sanitizer drops them, the renderer never writes them);
// - the only raw-text element is the renderer's fixed <style> (and <title>), which never holds a token.
// Anything that breaks those invariants (an unterminated tag or quote, a comment holding a token)
// throws HtmlScanError, so callers fail closed instead of guessing.
//
// Unchanged tokens keep their exact source text (`raw`), so a pass that edits one attribute leaves
// every other byte as it was (render determinism).

export class HtmlScanError extends Error {
  constructor(readonly code: "HTML_UNTERMINATED_TAG" | "HTML_UNTERMINATED_COMMENT" | "HTML_UNTERMINATED_RAW_TEXT" | "HTML_MALFORMED_ATTRIBUTE") {
    super(code);
    this.name = "HtmlScanError";
  }
}

export type HtmlAttribute = { name: string; /** Raw (entity-encoded) value; null for a bare attribute. */ value: string | null };

export type HtmlToken =
  | { type: "text"; raw: string }
  | { type: "comment"; raw: string }
  | { type: "doctype"; raw: string }
  | { type: "rawtext"; raw: string; parent: string }
  | { type: "open"; raw: string; name: string; attrs: HtmlAttribute[]; selfClosing: boolean }
  | { type: "close"; raw: string; name: string };

const RAW_TEXT_ELEMENTS = new Set(["style", "script", "title", "textarea", "xmp"]);
const NAME_START = /[A-Za-z]/;
const NAME_CHAR = /[A-Za-z0-9:_-]/;
const WS = /[\t\n\f\r ]/;

export function scanHtml(html: string): HtmlToken[] {
  const tokens: HtmlToken[] = [];
  const length = html.length;
  let i = 0;
  let textStart = 0;
  const flushText = (end: number) => {
    if (end > textStart) tokens.push({ type: "text", raw: html.slice(textStart, end) });
  };
  while (i < length) {
    if (html[i] !== "<") {
      i += 1;
      continue;
    }
    if (html.startsWith("<!--", i)) {
      flushText(i);
      const end = html.indexOf("-->", i + 4);
      if (end === -1) throw new HtmlScanError("HTML_UNTERMINATED_COMMENT");
      tokens.push({ type: "comment", raw: html.slice(i, end + 3) });
      i = end + 3;
      textStart = i;
      continue;
    }
    if (html[i + 1] === "!" || html[i + 1] === "?") {
      flushText(i);
      const end = html.indexOf(">", i);
      if (end === -1) throw new HtmlScanError("HTML_UNTERMINATED_TAG");
      tokens.push({ type: "doctype", raw: html.slice(i, end + 1) });
      i = end + 1;
      textStart = i;
      continue;
    }
    const closing = html[i + 1] === "/";
    const nameAt = closing ? i + 2 : i + 1;
    if (!NAME_START.test(html[nameAt] ?? "")) {
      // A lone "<" (never produced by the normalizers, but harmless as text).
      i += 1;
      continue;
    }
    flushText(i);
    let j = nameAt;
    while (j < length && NAME_CHAR.test(html[j])) j += 1;
    const name = html.slice(nameAt, j).toLowerCase();
    if (closing) {
      const end = html.indexOf(">", j);
      if (end === -1) throw new HtmlScanError("HTML_UNTERMINATED_TAG");
      tokens.push({ type: "close", raw: html.slice(i, end + 1), name });
      i = end + 1;
      textStart = i;
      continue;
    }
    const attrs: HtmlAttribute[] = [];
    let selfClosing = false;
    for (;;) {
      while (j < length && WS.test(html[j])) j += 1;
      if (j >= length) throw new HtmlScanError("HTML_UNTERMINATED_TAG");
      if (html[j] === ">") {
        j += 1;
        break;
      }
      if (html[j] === "/" && html[j + 1] === ">") {
        selfClosing = true;
        j += 2;
        break;
      }
      if (html[j] === "/") {
        j += 1;
        continue;
      }
      const attrStart = j;
      while (j < length && !WS.test(html[j]) && html[j] !== "=" && html[j] !== ">" && !(html[j] === "/" && html[j + 1] === ">")) {
        if (html[j] === '"' || html[j] === "'" || html[j] === "<") throw new HtmlScanError("HTML_MALFORMED_ATTRIBUTE");
        j += 1;
      }
      const attrName = html.slice(attrStart, j).toLowerCase();
      let k = j;
      while (k < length && WS.test(html[k])) k += 1;
      if (html[k] !== "=") {
        attrs.push({ name: attrName, value: null });
        continue;
      }
      k += 1;
      while (k < length && WS.test(html[k])) k += 1;
      const quote = html[k];
      if (quote === '"' || quote === "'") {
        const end = html.indexOf(quote, k + 1);
        if (end === -1) throw new HtmlScanError("HTML_MALFORMED_ATTRIBUTE");
        const raw = html.slice(k + 1, end);
        // Single-quoted values may hold a raw '"'; store it encoded so serialization can use '"'.
        attrs.push({ name: attrName, value: quote === "'" ? raw.replace(/"/g, "&quot;") : raw });
        j = end + 1;
      } else {
        let end = k;
        while (end < length && !WS.test(html[end]) && html[end] !== ">") {
          if (html[end] === '"' || html[end] === "'" || html[end] === "<" || html[end] === "`" || html[end] === "=") throw new HtmlScanError("HTML_MALFORMED_ATTRIBUTE");
          end += 1;
        }
        attrs.push({ name: attrName, value: html.slice(k, end) });
        j = end;
      }
    }
    tokens.push({ type: "open", raw: html.slice(i, j), name, attrs, selfClosing });
    i = j;
    textStart = i;
    if (RAW_TEXT_ELEMENTS.has(name) && !selfClosing) {
      const close = new RegExp(`</${name}[\\t\\n\\f\\r />]`, "ig");
      close.lastIndex = i;
      const match = close.exec(html);
      if (!match) throw new HtmlScanError("HTML_UNTERMINATED_RAW_TEXT");
      if (match.index > i) tokens.push({ type: "rawtext", raw: html.slice(i, match.index), parent: name });
      i = match.index;
      textStart = i;
    }
  }
  flushText(length);
  return tokens;
}

/** Re-serializes an open tag whose attributes changed. Values are raw (already entity-encoded). */
export function serializeOpenTag(token: Extract<HtmlToken, { type: "open" }>): string {
  const attrs = token.attrs.map((attr) => (attr.value === null ? ` ${attr.name}` : ` ${attr.name}="${attr.value}"`)).join("");
  return `<${token.name}${attrs}${token.selfClosing ? " />" : ">"}`;
}

export function serializeTokens(tokens: readonly HtmlToken[]): string {
  return tokens.map((token) => token.raw).join("");
}

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", middot: "\u00b7", "#39": "'" };

/** Decodes the entities the normalizers write (&amp; &lt; &gt; &quot; &#39; &nbsp; numeric). */
export function decodeEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z]{2,8}|#39);/g, (match, body: string) => {
    if (body in NAMED) return NAMED[body];
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)) return String.fromCodePoint(code);
      return "\ufffd";
    }
    return match;
  });
}

/** Encodes a decoded value for a double-quoted attribute. */
export function encodeAttribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function getAttribute(token: Extract<HtmlToken, { type: "open" }>, name: string): HtmlAttribute | undefined {
  return token.attrs.find((attr) => attr.name === name);
}
