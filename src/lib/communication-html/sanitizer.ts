import sanitizeHtml from "sanitize-html";
import { checkImageUrl, checkTemplateUrl } from "@/lib/communication-templates/variables";

// Communications P3 WP-3C (P3_PLAN §6.7, P3-E7; LEDGER P3-01 Q5/Q6): THE one shared server-side
// HTML sanitizer. Every piece of HTML that enters the system goes through sanitizeEmailHtml:
// custom-HTML blocks, custom-HTML templates, and the rich-text fragments the block renderer writes
// (defence in depth). P2 WP-K's "sanitized HTML" snapshot is meant to reuse it (P3_PLAN §14).
//
// SERVER ONLY: sanitize-html parses CSS with postcss, which needs Node. The builder never imports
// this; it asks the server for a rendered, sanitized preview.
//
// Policy (strict allowlist; anything not listed is dropped):
// - Tags: an email-safe set (text, lists, links, images, tables). script, style, iframe, frame,
//   object, embed, applet, form and every input, base, link, meta, svg, math, template, noscript are
//   removed together with their content where that content could be markup or code.
// - Attributes: a short list per tag. No event handlers (on*), no class/id, no srcset, no data-*.
// - URLs (href, src, CSS url()):
//   * links: https, http (accepted with a warning by the link checks; plan §6.7), mailto, tel, or
//     exactly {{system.unsubscribe_url}} / {{system.preference_url}}; variables only in the query;
//     no credentials; protocol-relative and relative links removed;
//   * images: https only (Q6: author-hosted links until the scanner exists), no variables;
//   * javascript:, data:, vbscript:, file: and every other scheme removed, however obfuscated
//     (entities are decoded first; control characters and whitespace inside the scheme are removed
//     before the check, as browsers do).
// - CSS: inline style only. A fixed list of properties, each with a value pattern. Removed:
//   expression(), behavior, -moz-binding, @import, url() other than https background images,
//   position other than static/relative (so no position: fixed/absolute/sticky), CSS escapes ("\"),
//   comments, var()/calc()/attr()/env()/image-set(), and any value with "<", ">" or quotes in odd places.
// - Links are normalised (trimmed, control characters removed, scheme lower-cased).
// - Output is deterministic and idempotent: sanitize(sanitize(x)) === sanitize(x).
//
// Every render and every stored custom-HTML version records SANITIZER_VERSION. Change the policy =>
// bump the version (templates sanitized under an older version are still sent as stored and approved).

export const SANITIZER_POLICY_VERSION = "email-html-1";
export const SANITIZE_HTML_PACKAGE_VERSION = "2.18.2";
/** Stored in "CommunicationTemplate"."sanitizerVersion" (format ^[A-Za-z0-9._@+-]{1,64}$). */
export const SANITIZER_VERSION = `${SANITIZER_POLICY_VERSION}+sanitize-html@${SANITIZE_HTML_PACKAGE_VERSION}`;

export const ALLOWED_TAGS = [
  "a", "abbr", "address", "b", "blockquote", "br", "caption", "code", "col", "colgroup", "dd", "del", "div", "dl", "dt", "em",
  "h1", "h2", "h3", "h4", "h5", "h6", "hr", "i", "img", "ins", "li", "mark", "ol", "p", "pre", "s", "small", "span", "strike",
  "strong", "sub", "sup", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "u", "ul",
] as const;

/** Elements whose whole content is dropped with them (never shown as text). */
const DROP_WITH_CONTENT = [
  "script", "style", "textarea", "option", "select", "noscript", "noembed", "noframes", "title", "template", "xmp", "iframe", "frame",
  "frameset", "object", "embed", "applet", "svg", "math", "head", "button", "datalist", "audio", "video", "canvas", "map", "plaintext",
];

const GLOBAL_ATTRIBUTES = ["style", "align", "dir", "lang", "title", "aria-label", "aria-hidden", "role"];
const ALLOWED_ATTRIBUTES: Record<string, Array<string | { name: string; multiple?: boolean; values: string[] }>> = {
  "*": GLOBAL_ATTRIBUTES,
  a: ["href", "name", "ses:no-track", { name: "target", multiple: false, values: ["_blank"] }],
  img: ["src", "alt", "width", "height", "border"],
  table: ["width", "height", "cellpadding", "cellspacing", "border", "bgcolor"],
  tr: ["bgcolor", "valign", "height"],
  td: ["width", "height", "bgcolor", "valign", "colspan", "rowspan", "nowrap"],
  th: ["width", "height", "bgcolor", "valign", "colspan", "rowspan", "scope"],
  col: ["width", "span"],
  colgroup: ["width", "span"],
  ol: ["start", "type"],
  li: ["value"],
  blockquote: ["cite"],
};

// ---------------------------------------------------------------------------------------------
// CSS allowlist: property -> value patterns (all anchored; checked after postcss parsing).
// ---------------------------------------------------------------------------------------------
const NUM = String.raw`-?(?:\d+|\d*\.\d+)`;
const LEN = String.raw`(?:${NUM}(?:px|em|rem|%|pt|ex|ch|vw|vh)?|auto|0)`;
const LENGTHS = new RegExp(String.raw`^${LEN}(?:\s+${LEN}){0,3}$`, "i");
const ONE_LENGTH = new RegExp(String.raw`^(?:${LEN}|none|inherit|initial)$`, "i");
const COLOR_SRC = String.raw`(?:#[0-9a-f]{3,8}|[a-z]{3,20}|rgba?\(\s*[0-9.%\s,/]+\)|hsla?\(\s*[0-9.%\s,/deg]+\))`;
const COLOR = new RegExp(`^${COLOR_SRC}$`, "i");
const BORDER_STYLE = "(?:none|hidden|solid|dashed|dotted|double|groove|ridge|inset|outset)";
const BORDER_WIDTH = String.raw`(?:${NUM}(?:px|em|pt)?|thin|medium|thick)`;
const BORDER = new RegExp(String.raw`^(?:${BORDER_WIDTH}|${BORDER_STYLE}|${COLOR_SRC})(?:\s+(?:${BORDER_WIDTH}|${BORDER_STYLE}|${COLOR_SRC})){0,2}$|^none$|^0$`, "i");
const FONT_FAMILY = /^[a-z0-9 ,'"-]{1,200}$/i;
const KEYWORD = (...values: string[]) => new RegExp(`^(?:${values.join("|")})$`, "i");
const HTTPS_URL_FN = /^url\(\s*(['"]?)https:\/\/[A-Za-z0-9._~:/?#[\]@!$&*+,;=%-]+\1\s*\)$/i;

export const ALLOWED_CSS: Record<string, RegExp[]> = {
  color: [COLOR],
  "background-color": [COLOR],
  background: [COLOR],
  "background-image": [HTTPS_URL_FN, KEYWORD("none")],
  "background-repeat": [KEYWORD("no-repeat", "repeat", "repeat-x", "repeat-y")],
  "background-position": [/^(?:left|right|center|top|bottom|\d{1,3}%|\d{1,4}px)(?:\s+(?:left|right|center|top|bottom|\d{1,3}%|\d{1,4}px))?$/i],
  "background-size": [KEYWORD("cover", "contain", "auto"), LENGTHS],
  "font-family": [FONT_FAMILY],
  "font-size": [ONE_LENGTH, KEYWORD("small", "medium", "large", "x-large", "xx-large", "smaller", "larger", "x-small")],
  "font-weight": [KEYWORD("normal", "bold", "bolder", "lighter", "[1-9]00")],
  "font-style": [KEYWORD("normal", "italic", "oblique")],
  "font-variant": [KEYWORD("normal", "small-caps")],
  "line-height": [ONE_LENGTH, new RegExp(`^${NUM}$`), KEYWORD("normal")],
  "letter-spacing": [ONE_LENGTH, KEYWORD("normal")],
  "word-spacing": [ONE_LENGTH, KEYWORD("normal")],
  "text-align": [KEYWORD("left", "right", "center", "justify", "start", "end")],
  "text-decoration": [/^(?:none|underline|line-through|overline)(?:\s+(?:solid|double|dotted|dashed|wavy))?(?:\s+#[0-9a-f]{3,8})?$/i],
  "text-transform": [KEYWORD("none", "uppercase", "lowercase", "capitalize")],
  "text-indent": [ONE_LENGTH],
  "vertical-align": [KEYWORD("top", "middle", "bottom", "baseline", "text-top", "text-bottom", "sub", "super"), ONE_LENGTH],
  "white-space": [KEYWORD("normal", "nowrap", "pre", "pre-wrap", "pre-line")],
  "word-break": [KEYWORD("normal", "break-all", "keep-all", "break-word")],
  "overflow-wrap": [KEYWORD("normal", "break-word", "anywhere")],
  "word-wrap": [KEYWORD("normal", "break-word")],
  direction: [KEYWORD("ltr", "rtl")],
  display: [KEYWORD("block", "inline", "inline-block", "none", "table", "table-cell", "table-row", "list-item")],
  position: [KEYWORD("static", "relative")],
  overflow: [KEYWORD("hidden", "visible", "auto")],
  visibility: [KEYWORD("visible", "hidden")],
  opacity: [/^(?:0|1|0?\.\d{1,3})$/],
  width: [ONE_LENGTH],
  "min-width": [ONE_LENGTH],
  "max-width": [ONE_LENGTH],
  height: [ONE_LENGTH],
  "min-height": [ONE_LENGTH],
  "max-height": [ONE_LENGTH],
  margin: [LENGTHS],
  "margin-top": [ONE_LENGTH],
  "margin-right": [ONE_LENGTH],
  "margin-bottom": [ONE_LENGTH],
  "margin-left": [ONE_LENGTH],
  padding: [LENGTHS],
  "padding-top": [ONE_LENGTH],
  "padding-right": [ONE_LENGTH],
  "padding-bottom": [ONE_LENGTH],
  "padding-left": [ONE_LENGTH],
  border: [BORDER],
  "border-top": [BORDER],
  "border-right": [BORDER],
  "border-bottom": [BORDER],
  "border-left": [BORDER],
  "border-color": [COLOR],
  "border-style": [new RegExp(`^${BORDER_STYLE}$`, "i")],
  "border-width": [LENGTHS],
  "border-radius": [LENGTHS],
  "border-collapse": [KEYWORD("collapse", "separate")],
  "border-spacing": [LENGTHS],
  "table-layout": [KEYWORD("auto", "fixed")],
  "list-style-type": [KEYWORD("disc", "circle", "square", "decimal", "lower-alpha", "upper-alpha", "lower-roman", "upper-roman", "none")],
  "mso-line-height-rule": [KEYWORD("exactly", "at-least")],
};

// ---------------------------------------------------------------------------------------------
// URL normalisation and attribute values
// ---------------------------------------------------------------------------------------------
/** Removes what browsers ignore inside URLs (ASCII control characters, tab, CR, LF) and trims. */
export function normalizeLink(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = String(raw ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  const scheme = cleaned.match(/^([A-Za-z][A-Za-z0-9+.-]*):/);
  return scheme ? `${scheme[1].toLowerCase()}${cleaned.slice(scheme[1].length)}` : cleaned;
}

/** A link a sanitized document may keep (decoded value in, normalised value or null out). */
export function safeLinkHref(raw: string): string | null {
  const href = normalizeLink(raw);
  if (!href) return null;
  return checkTemplateUrl(href, { allowSystemLink: true }).ok ? href : null;
}

export function safeImageSrc(raw: string): string | null {
  const src = normalizeLink(raw);
  return checkImageUrl(src) ? src : null;
}

const DIMENSION = /^\d{1,4}%?$/;
const SMALL_INT = /^\d{1,3}$/;
const HTML_COLOR = /^#[0-9a-fA-F]{3,8}$|^[a-zA-Z]{3,20}$/;
const ALIGN = new Set(["left", "right", "center", "justify"]);
const VALIGN = new Set(["top", "middle", "bottom", "baseline"]);
const DIR = new Set(["ltr", "rtl", "auto"]);
const LANG = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/;
const OL_TYPE = new Set(["1", "a", "A", "i", "I"]);
const SCOPE = new Set(["row", "col", "rowgroup", "colgroup"]);
const ROLE = new Set(["presentation", "none"]);

function cleanAttributes(tag: string, attribs: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(attribs)) {
    const v = String(value ?? "");
    switch (name) {
      case "href": {
        if (tag !== "a") break;
        const href = safeLinkHref(v);
        if (href) out.href = href;
        break;
      }
      case "src": {
        if (tag !== "img") break;
        const src = safeImageSrc(v);
        if (src) out.src = src;
        break;
      }
      case "width":
      case "height":
        if (DIMENSION.test(v.trim())) out[name] = v.trim();
        break;
      case "cellpadding":
      case "cellspacing":
      case "border":
      case "colspan":
      case "rowspan":
      case "span":
      case "start":
      case "value":
        if (SMALL_INT.test(v.trim())) out[name] = v.trim();
        break;
      case "bgcolor":
        if (HTML_COLOR.test(v.trim())) out[name] = v.trim();
        break;
      case "align":
        if (ALIGN.has(v.trim().toLowerCase())) out[name] = v.trim().toLowerCase();
        break;
      case "valign":
        if (VALIGN.has(v.trim().toLowerCase())) out[name] = v.trim().toLowerCase();
        break;
      case "dir":
        if (DIR.has(v.trim().toLowerCase())) out[name] = v.trim().toLowerCase();
        break;
      case "lang":
        if (LANG.test(v.trim())) out[name] = v.trim();
        break;
      case "type":
        if (tag === "ol" && OL_TYPE.has(v.trim())) out[name] = v.trim();
        break;
      case "scope":
        if (SCOPE.has(v.trim().toLowerCase())) out[name] = v.trim().toLowerCase();
        break;
      case "cite":
        // A citation URL is never shown or followed by mail clients; keep only safe https values.
        if (safeLinkHref(v)?.startsWith("https:")) out[name] = normalizeLink(v);
        break;
      case "role":
        if (ROLE.has(v.trim().toLowerCase())) out[name] = v.trim().toLowerCase();
        break;
      case "aria-hidden":
        if (v.trim() === "true" || v.trim() === "false") out[name] = v.trim();
        break;
      case "ses:no-track":
      case "nowrap":
        out[name] = "";
        break;
      default:
        out[name] = v;
    }
  }
  // An image without an allowed source is removed (exclusiveFilter); give it no attributes to keep.
  return out;
}

/** Style values the CSS allowlist would still let through but that must never survive. */
const CSS_DENY = /expression\s*\(|javascript:|vbscript:|data:|behavior\s*:|-moz-binding|@import|\\|\/\*|<|>|var\s*\(|calc\s*\(|attr\s*\(|env\s*\(|image-set\s*\(|element\s*\(|cross-fade\s*\(|paint\s*\(/i;

function precleanStyle(style: string): string | null {
  const value = String(style ?? "");
  if (CSS_DENY.test(value)) {
    // Drop only the offending declarations; keep the rest. Split on ";" outside parentheses.
    const parts: string[] = [];
    let depth = 0;
    let current = "";
    for (const char of value) {
      if (char === "(") depth += 1;
      if (char === ")") depth = Math.max(0, depth - 1);
      if (char === ";" && depth === 0) {
        parts.push(current);
        current = "";
      } else current += char;
    }
    parts.push(current);
    const kept = parts.filter((part) => part.trim() && !CSS_DENY.test(part));
    return kept.length ? kept.join(";") : null;
  }
  return value;
}

export type SanitizeResult = {
  html: string;
  sanitizerVersion: string;
  /** True when the output differs from the input (something was removed or normalised). */
  changed: boolean;
  /** Distinct element names that were removed (for the editor's "we removed …" note). */
  removedTags: string[];
};

const ALLOWED_TAG_SET = new Set<string>(ALLOWED_TAGS);

// `allowedEmptyAttributes` exists in sanitize-html 2.18.2 but not in @types/sanitize-html 2.16.2.
type Options = sanitizeHtml.IOptions & { allowedEmptyAttributes: string[] };

function options(removed: Set<string>): Options {
  return {
    allowedTags: [...ALLOWED_TAGS],
    allowedAttributes: ALLOWED_ATTRIBUTES as sanitizeHtml.IOptions["allowedAttributes"],
    allowedClasses: {},
    allowedStyles: { "*": ALLOWED_CSS },
    parseStyleAttributes: true,
    allowedSchemes: ["https", "http", "mailto", "tel"],
    allowedSchemesByTag: { img: ["https"] },
    allowedSchemesAppliedToAttributes: ["href", "src", "cite"],
    allowProtocolRelative: false,
    allowedEmptyAttributes: ["alt"],
    allowVulnerableTags: false,
    disallowedTagsMode: "discard",
    nonTextTags: DROP_WITH_CONTENT,
    enforceHtmlBoundary: false,
    nestingLimit: 64,
    parser: { lowerCaseTags: true, lowerCaseAttributeNames: true, decodeEntities: true },
    onOpenTag: (name: string) => {
      if (!ALLOWED_TAG_SET.has(name)) removed.add(name.slice(0, 40));
    },
    transformTags: {
      "*": (tagName: string, attribs: sanitizeHtml.Attributes) => {
        const cleaned = cleanAttributes(tagName, attribs);
        if (cleaned.style !== undefined) {
          const style = precleanStyle(cleaned.style);
          if (style === null) delete cleaned.style;
          else cleaned.style = style;
        }
        return { tagName, attribs: cleaned };
      },
    },
    // An <img> whose source was not allowed is removed entirely (no broken or tracking image).
    exclusiveFilter: (frame) => frame.tag === "img" && !frame.attribs.src,
  };
}

/**
 * Pure: sanitizes author HTML for an email body. Never throws for bad input; returns "" for input
 * that holds nothing allowed. The caller stores `sanitizerVersion` with the version.
 */
export function sanitizeEmailHtml(html: string): SanitizeResult {
  const input = String(html ?? "");
  const removed = new Set<string>();
  // Two passes make the result idempotent (a construct a single pass rewrites into another
  // allowed-but-different form is settled by the second pass).
  const once = sanitizeHtml(input, options(removed) as sanitizeHtml.IOptions);
  const output = sanitizeHtml(once, options(new Set()) as sanitizeHtml.IOptions).trim();
  return { html: output, sanitizerVersion: SANITIZER_VERSION, changed: output !== input.trim(), removedTags: [...removed].sort() };
}

/** Plain text of sanitized HTML is produced by html-text.ts; this helper strips every tag. */
export function stripAllTags(html: string): string {
  return sanitizeHtml(String(html ?? ""), { allowedTags: [], allowedAttributes: {}, nonTextTags: DROP_WITH_CONTENT });
}
