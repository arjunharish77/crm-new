// Formatted text and own HTML of a portal page, cleaned. The server runs it when a draft is saved, and the page runs
// it again when it is drawn, so nothing that got into a stored page some other way can run in a visitor's browser.
//
// It reads the text once from start to end and writes new HTML from what it understood: only the tags, attributes
// and style properties listed here ever come out, every value is written anew, and every tag that was opened is
// closed inside the block. Pure: works in the browser and on the server. Cleaning twice changes nothing.
// (html-scan.ts of the email templates isn't used: it needs text that was made safe before.)

export type PortalHtmlKind = "text" | "html";

const MAX_LENGTH = 60000;
const MAX_OPEN = 60;

const TEXT_TAGS = new Set(["p", "h2", "h3", "h4", "strong", "em", "u", "s", "a", "ul", "ol", "li", "br", "blockquote"]);
const HTML_TAGS = new Set([
  ...TEXT_TAGS, "h1", "h5", "h6", "div", "span", "section", "article", "aside", "figure", "figcaption", "img", "hr", "small", "sub", "sup", "mark", "code", "pre", "abbr", "address", "cite", "q", "time",
  "table", "caption", "thead", "tbody", "tfoot", "tr", "th", "td", "dl", "dt", "dd",
]);
const RENAMED: Record<string, string> = { b: "strong", i: "em", strike: "s", del: "s", ins: "u" };
/** In plain formatted text a heading keeps its place under the page's own title. */
const TEXT_RENAMED: Record<string, string> = { h1: "h2", h5: "h4", h6: "h4", div: "p" };
const EMPTY = new Set(["br", "hr", "img"]);
/** Left out with everything in them. */
const DROPPED = new Set(["script", "style", "iframe", "frame", "frameset", "object", "embed", "applet", "noscript", "noembed", "noframes", "template", "svg", "math", "textarea", "select", "title", "head", "xmp", "plaintext", "audio", "video", "canvas", "marquee", "portal", "button", "listing", "dialog"]);
/** What closes by itself when the next one starts, as browsers do. */
const CLOSES: Record<string, Set<string>> = {
  li: new Set(["li"]), p: new Set(["p"]), dt: new Set(["dt", "dd"]), dd: new Set(["dt", "dd"]), tr: new Set(["tr", "td", "th"]), td: new Set(["td", "th"]), th: new Set(["td", "th"]),
  thead: new Set(["thead", "tbody", "tfoot", "tr", "td", "th", "caption"]), tbody: new Set(["thead", "tbody", "tfoot", "tr", "td", "th", "caption"]), tfoot: new Set(["thead", "tbody", "tfoot", "tr", "td", "th", "caption"]),
};
const BLOCKS = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "div", "section", "article", "aside", "figure", "figcaption", "ul", "ol", "table", "blockquote", "hr", "pre", "dl", "address"]);

const STYLE_PROPERTIES = new Set([
  "color", "background", "background-color", "font-size", "font-weight", "font-style", "line-height", "letter-spacing", "text-align", "text-decoration", "text-transform", "text-indent", "white-space", "word-break", "overflow-wrap", "vertical-align", "list-style-type",
  "margin", "margin-top", "margin-right", "margin-bottom", "margin-left", "margin-inline", "margin-block", "padding", "padding-top", "padding-right", "padding-bottom", "padding-left", "padding-inline", "padding-block",
  "border", "border-top", "border-right", "border-bottom", "border-left", "border-color", "border-width", "border-style", "border-radius", "border-collapse", "border-spacing", "box-shadow", "opacity",
  "width", "min-width", "max-width", "height", "min-height", "max-height", "aspect-ratio", "object-fit", "display", "gap", "row-gap", "column-gap", "flex", "flex-direction", "flex-wrap", "flex-grow", "flex-shrink", "flex-basis",
  "align-items", "align-self", "justify-content", "justify-items", "justify-self", "order", "grid-template-columns", "grid-column", "grid-row", "overflow", "overflow-x", "columns",
]);
/** Only plain values: numbers, words, colours, and these functions. Nothing that loads, runs or hides a word from this check. */
const STYLE_VALUE = /^[-a-zA-Z0-9#%.,()/ !"'+*]{1,200}$/;
const STYLE_FUNCTIONS = new Set(["rgb", "rgba", "hsl", "hsla", "var", "calc", "min", "max", "clamp", "minmax", "repeat", "color-mix", "linear-gradient", "radial-gradient", "fit-content"]);
/** Classes of the CRM's own style sheet that take a block out of its place on the page. */
const REFUSED_CLASS = /^(?:fixed|absolute|sticky|relative|static|sr-only|not-sr-only|portal-root|-?(?:inset|top|right|bottom|left|start|end|z|translate|m|mx|my|mt|mb|ml|mr)(?:-.*)?|pn-.*)$/;

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: "\u00a0", colon: ":", Tab: "\t", NewLine: "\n", sol: "/", bsol: "\\", lpar: "(", rpar: ")", num: "#", excl: "!", period: ".", semi: ";", equals: "=", commat: "@", quest: "?" };
function decode(value: string): string {
  return value.replace(/&(?:#[xX]([0-9a-fA-F]{1,8})|#(\d{1,8})|([a-zA-Z]{2,10}));?/g, (whole, hex: string | undefined, number: string | undefined, name: string | undefined) => {
    if (name) return Object.prototype.hasOwnProperty.call(NAMED, name) && (whole.endsWith(";") || ["amp", "lt", "gt", "quot"].includes(name)) ? NAMED[name] : whole;
    const code = hex ? parseInt(hex, 16) : parseInt(number!, 10);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "";
  });
}
const encode = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const encodeText = (value: string) => value.replace(/&(?!(?:#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z][a-zA-Z0-9]{1,30});)/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** A link's address as it may be used, or null. Web, email, phone, and addresses on this portal. */
export function safePortalHref(raw: string): string | null {
  // Browsers ignore line ends and control characters inside an address; so does this check.
  // eslint-disable-next-line no-control-regex
  const value = raw.replace(/[\u0000-\u0020\u007f-\u00a0\u2028\u2029\ufeff]/g, (letter) => letter === " " ? " " : "").trim();
  if (!value || value.length > 2000 || value.includes("\\")) return null;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(value)?.[1].toLowerCase();
  if (scheme === "http" || scheme === "https") return /^https?:\/\/[^\s/?#"'<>@]+(?:[/?#][^\s"'<>]*)?$/i.test(value) ? value : null;
  if (scheme === "mailto") return /^mailto:[^\s"'<>]{3,}$/i.test(value) ? value : null;
  if (scheme === "tel") return /^tel:[+\d() -]{3,30}$/i.test(value) ? value : null;
  if (scheme || value.startsWith("//") || /\s/.test(value)) return null;
  return /^[/#?a-z0-9._~%-][^\s"'<>:]*$/i.test(value) ? value : null;
}

/** The safe part of a style attribute. */
export function safePortalStyle(raw: string): string {
  const out: string[] = [];
  for (const part of raw.slice(0, 2000).split(";").slice(0, 40)) {
    const cut = part.indexOf(":");
    if (cut < 1) continue;
    const name = part.slice(0, cut).trim().toLowerCase(), value = part.slice(cut + 1).replace(/\s+/g, " ").trim();
    if (!STYLE_PROPERTIES.has(name) || !STYLE_VALUE.test(value) || /\/\*|!|expression|script/i.test(value)) continue;
    const functions = value.match(/[-a-zA-Z]*\(/g) ?? [];
    if (functions.some((found) => found !== "(" && !STYLE_FUNCTIONS.has(found.slice(0, -1).toLowerCase()))) continue;
    if ((value.match(/\(/g)?.length ?? 0) !== (value.match(/\)/g)?.length ?? 0) || (value.match(/"/g)?.length ?? 0) % 2 || (value.match(/'/g)?.length ?? 0) % 2) continue;
    out.push(`${name}:${value}`);
  }
  return out.join(";");
}

type Attributes = Map<string, string>;
function writeAttributes(tag: string, given: Attributes, kind: PortalHtmlKind): string | null {
  const out: string[] = [];
  const put = (name: string, value: string) => out.push(` ${name}="${encode(value)}"`);
  if (tag === "a") {
    const href = safePortalHref(decode(given.get("href") ?? ""));
    if (href) {
      put("href", href);
      if (decode(given.get("target") ?? "").trim().toLowerCase() === "_blank") put("target", "_blank");
      put("rel", "noopener noreferrer");
    }
  }
  if (tag === "img") {
    // Pictures come from the portal's own files only: asset:<id>, put in place by the page (portalHtmlAssets).
    const source = /^asset:[A-Za-z0-9_-]{8,64}$/.exec(decode(given.get("src") ?? "").trim())?.[0];
    if (!source) return null;
    put("src", source); put("alt", decode(given.get("alt") ?? "").slice(0, 300)); put("loading", "lazy");
    for (const name of ["width", "height"]) { const size = given.get(name); if (size && /^\d{1,4}$/.test(size)) put(name, size); }
  }
  if (kind === "text") {
    if (tag === "ol" && /^\d{1,4}$/.test(given.get("start") ?? "")) put("start", given.get("start")!);
    return out.join("");
  }
  if (tag === "th" || tag === "td") for (const name of ["colspan", "rowspan"]) { const size = given.get(name); if (size && /^[1-9]\d?$/.test(size)) put(name, size); }
  if (tag === "th" && /^(?:col|row|colgroup|rowgroup)$/.test(given.get("scope") ?? "")) put("scope", given.get("scope")!);
  if (tag === "ol" && /^\d{1,4}$/.test(given.get("start") ?? "")) put("start", given.get("start")!);
  if (tag === "time" && /^[\dT:.+Z -]{4,40}$/.test(given.get("datetime") ?? "")) put("datetime", given.get("datetime")!);
  if (/^(?:ltr|rtl|auto)$/.test(given.get("dir") ?? "")) put("dir", given.get("dir")!);
  if (/^[a-zA-Z]{2,3}(?:-[a-zA-Z]{2,4})?$/.test(given.get("lang") ?? "")) put("lang", given.get("lang")!);
  if (given.has("title")) put("title", decode(given.get("title")!).slice(0, 300));
  const classes = decode(given.get("class") ?? "").split(/\s+/).filter((name) => /^-?[A-Za-z_][A-Za-z0-9_-]{0,60}$/.test(name) && !REFUSED_CLASS.test(name)).slice(0, 20);
  if (classes.length) put("class", classes.join(" "));
  const style = safePortalStyle(decode(given.get("style") ?? ""));
  if (style) put("style", style);
  return out.join("");
}

const isSpace = (letter: string) => letter === " " || letter === "\n" || letter === "\t" || letter === "\r" || letter === "\f";

/** Reads one tag that starts at `<name`. Null: it never ends, so a browser would drop the rest as well. */
function readTag(html: string, from: number): { attributes: Attributes; end: number } | null {
  const attributes: Attributes = new Map();
  let at = from;
  for (;;) {
    while (at < html.length && (isSpace(html[at]) || html[at] === "/")) at += 1;
    if (at >= html.length) return null;
    if (html[at] === ">") return { attributes, end: at + 1 };
    const nameFrom = at;
    // A browser takes a "=" at the very start as part of the name.
    if (html[at] === "=") at += 1;
    while (at < html.length && !isSpace(html[at]) && html[at] !== "/" && html[at] !== ">" && html[at] !== "=") at += 1;
    const name = html.slice(nameFrom, at).toLowerCase();
    while (at < html.length && isSpace(html[at])) at += 1;
    let value = "";
    if (html[at] === "=") {
      at += 1;
      while (at < html.length && isSpace(html[at])) at += 1;
      const quote = html[at];
      if (quote === "\"" || quote === "'") {
        const end = html.indexOf(quote, at + 1);
        if (end === -1) return null;
        value = html.slice(at + 1, end); at = end + 1;
      } else { const valueFrom = at; while (at < html.length && !isSpace(html[at]) && html[at] !== ">") at += 1; value = html.slice(valueFrom, at); }
    }
    // The first one counts, as in a browser.
    if (!attributes.has(name)) attributes.set(name, value);
  }
}

export function cleanPortalHtml(source: string, kind: PortalHtmlKind): string {
  // eslint-disable-next-line no-control-regex
  const html = String(source ?? "").slice(0, MAX_LENGTH).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").replace(/\r\n?/g, "\n");
  const allowed = kind === "text" ? TEXT_TAGS : HTML_TAGS;
  const open: string[] = [];
  let out = "", at = 0;
  const closeTo = (depth: number) => { while (open.length > depth) out += `</${open.pop()}>`; };
  const nameOf = (raw: string) => { const lower = raw.toLowerCase(), first = RENAMED[lower] ?? lower; return kind === "text" ? TEXT_RENAMED[first] ?? first : first; };
  while (at < html.length) {
    const next = html.indexOf("<", at);
    if (next === -1) { out += encodeText(html.slice(at)); break; }
    if (next > at) out += encodeText(html.slice(at, next));
    at = next;
    const letter = html[at + 1] ?? "";
    if (letter === "!" || letter === "?") {
      if (html.startsWith("<!--", at)) { const end = html.indexOf("-->", at + 4); if (end === -1) break; at = end + 3; }
      else { const end = html.indexOf(">", at); if (end === -1) break; at = end + 1; }
      continue;
    }
    const closing = letter === "/", nameFrom = at + (closing ? 2 : 1);
    if (!/[a-zA-Z]/.test(html[nameFrom] ?? "")) {
      if (closing) { const end = html.indexOf(">", at); if (end === -1) break; at = end + 1; } else { out += "&lt;"; at += 1; }
      continue;
    }
    let nameTo = nameFrom;
    while (nameTo < html.length && !isSpace(html[nameTo]) && html[nameTo] !== "/" && html[nameTo] !== ">") nameTo += 1;
    const raw = html.slice(nameFrom, nameTo).toLowerCase(), tag = nameOf(raw), read = readTag(html, nameTo);
    if (!read) break;
    at = read.end;
    if (closing) {
      const found = open.lastIndexOf(tag);
      if (found !== -1) closeTo(found);
      continue;
    }
    if (DROPPED.has(raw)) {
      const end = new RegExp(`</${raw}(?=[\\s/>])`, "gi");
      end.lastIndex = at;
      const found = end.exec(html);
      // Never closed: a browser would take everything that follows as its content.
      if (!found) break;
      const stop = html.indexOf(">", found.index);
      if (stop === -1) break;
      at = stop + 1;
      continue;
    }
    if (!allowed.has(tag)) continue;
    const attributes = writeAttributes(tag, read.attributes, kind);
    if (attributes === null) continue;
    if (EMPTY.has(tag)) { out += `<${tag}${attributes}>`; continue; }
    // A paragraph ends where the next block starts, a list item where the next item starts; links never sit in links.
    if (BLOCKS.has(tag)) { const paragraph = open.lastIndexOf("p"); if (paragraph !== -1) closeTo(paragraph); }
    const closes = CLOSES[tag];
    if (closes) {
      const edge = Math.max(open.lastIndexOf("ul"), open.lastIndexOf("ol"), open.lastIndexOf("table"), open.lastIndexOf("dl"));
      const first = open.findIndex((name, index) => index > edge && closes.has(name));
      if (first !== -1) closeTo(first);
    }
    if (tag === "a") { const link = open.lastIndexOf("a"); if (link !== -1) closeTo(link); }
    if (open.length >= MAX_OPEN) continue;
    out += `<${tag}${attributes}>`; open.push(tag);
  }
  closeTo(0);
  return out;
}

/** Puts the addresses of the portal's own pictures into cleaned HTML. */
export const portalHtmlAssets = (cleaned: string, assetHref: (id: string) => string) => cleaned.replace(/(<img src=")asset:([A-Za-z0-9_-]{8,64})(")/g, (_whole, before: string, id: string, after: string) => `${before}${encode(assetHref(id))}${after}`);
/** The words only, for a summary or a name. */
export const portalPlainText = (html: string) => decode(html.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
