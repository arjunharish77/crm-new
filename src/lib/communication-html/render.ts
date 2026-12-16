import { createHash } from "crypto";
import type { Block, BlockDocument, LeafBlock, RichTextDoc, RichTextDocument, RichTextInline, RichTextNode } from "@/lib/communication-templates/block-document";
import { escapeHtml } from "@/lib/communication-templates/variables";
import { checkEmail, type EmailChecks } from "@/lib/communication-html/checks";
import { htmlToText } from "@/lib/communication-html/html-text";
import { SANITIZER_VERSION, sanitizeEmailHtml } from "@/lib/communication-html/sanitizer";

// Communications P3 WP-3C (P3_PLAN §6.7; LEDGER P3-01 Q5): the server renderer. A block document
// (schema version 1, WP-3B block-document.ts), a rich-text document or sanitized custom HTML becomes
// an email-safe HTML document and a plain-text part. SERVER ONLY (the custom-HTML path uses the
// shared sanitizer).
//
// Output rules:
// - Table-based layout, role="presentation" on every layout table, inline styles on every element,
//   600 px content width, a fixed <style> in <head> holding only the mobile media query (stack
//   columns, fluid container) and colour-scheme. No script, no external CSS, no web fonts, no
//   tracking pixel, no images the author didn't add.
// - Dark-mode safe: colour-scheme "light only" (clients that honour it don't invert), and every
//   text-bearing cell sets both its text and background colour, so a client that does invert
//   keeps the author's contrast pair together. The contrast check warns about weak pairs.
// - TEMPLATE MODE: tokens stay in place ({{key}} in text, alt and query strings; the footer's
//   {{system.unsubscribe_url}} / {{system.preference_url}} hrefs and {{system.postal_address}}).
//   html-variables.ts fills them at preview or send time, escaping per context.
// - Links marked noTrack, and the unsubscribe and preference links, carry ses:no-track already; the
//   link policy (link-policy.ts) decides the rest per purpose and campaign.
// - Deterministic: no clock, no randomness, fixed attribute order, so the same document gives the
//   same bytes and the same SHA-256 (htmlHash). Every schema version ever accepted keeps rendering.

export const RENDERER_VERSION = "email-renderer-1";
const CONTENT_WIDTH = 600;
const SIDE_PADDING = 24;
const INNER_WIDTH = CONTENT_WIDTH - SIDE_PADDING * 2;

export type RenderedEmail = {
  /** The full HTML document, tokens in place. */
  html: string;
  /** The plain-text part, tokens in place. */
  text: string;
  /** SHA-256 (hex) of `html`. */
  htmlHash: string;
  rendererVersion: string;
  sanitizerVersion: string;
  checks: EmailChecks;
  /** Custom HTML the sanitizer changed (block id, or "html" for a custom-HTML template). */
  sanitized: Array<{ location: string; removedTags: string[] }>;
};

export const FONT_STACKS: Record<BlockDocument["settings"]["fontFamily"], string> = {
  arial: "Arial, Helvetica, sans-serif",
  helvetica: "Helvetica, Arial, sans-serif",
  georgia: "Georgia, 'Times New Roman', Times, serif",
  times: "'Times New Roman', Times, serif",
  verdana: "Verdana, Geneva, sans-serif",
  tahoma: "Tahoma, Geneva, sans-serif",
  trebuchet: "'Trebuchet MS', Helvetica, sans-serif",
  courier: "'Courier New', Courier, monospace",
};

const SOCIAL_LABELS: Record<string, string> = {
  facebook: "Facebook",
  instagram: "Instagram",
  linkedin: "LinkedIn",
  x: "X",
  youtube: "YouTube",
  whatsapp: "WhatsApp",
  website: "Website",
};

const HEADING_BLOCK_SIZE: Record<1 | 2 | 3, [number, number]> = { 1: [28, 36], 2: [22, 30], 3: [18, 26] };
const HEADING_NODE_SIZE: Record<1 | 2 | 3, [number, number]> = { 1: [24, 32], 2: [20, 28], 3: [18, 26] };

type Theme = {
  font: string;
  textColor: string;
  linkColor: string;
  backgroundColor: string;
  contentBackgroundColor: string;
};

export function sha256Hex(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Strings the validator doesn't scan for tokens (labels, preheader) can never become one. */
function noTokens(value: string) {
  let out = value;
  while (/\{\{|\}\}/.test(out)) out = out.replace(/\{\{/g, "{").replace(/\}\}/g, "}");
  return out;
}

function textStyle(theme: Theme, size = 16, lineHeight = 24) {
  return `font-family:${theme.font};font-size:${size}px;line-height:${lineHeight}px;color:${theme.textColor};`;
}

// ---------------------------------------------------------------------------------------------
// Inline content and rich text
// ---------------------------------------------------------------------------------------------
type LinkMark = { href: string; noTrack: boolean };

function linkOf(node: RichTextInline): LinkMark | null {
  if (node.type !== "text") return null;
  const mark = node.marks?.find((item) => item.type === "link");
  return mark && mark.type === "link" ? { href: mark.attrs.href, noTrack: mark.attrs.noTrack === true } : null;
}

const MARK_TAGS: Array<["bold" | "italic" | "underline" | "strike", string]> = [["bold", "strong"], ["italic", "em"], ["underline", "u"], ["strike", "s"]];

function inlineNodeHtml(node: RichTextInline): string {
  if (node.type === "hardBreak") return "<br>";
  if (node.type === "variable") return `{{${node.attrs.key}}}`;
  let html = escapeHtml(node.text);
  const marks = new Set((node.marks ?? []).map((mark) => mark.type));
  for (const [mark, tag] of [...MARK_TAGS].reverse()) if (marks.has(mark)) html = `<${tag}>${html}</${tag}>`;
  return html;
}

export function anchorOpen(href: string, noTrack: boolean, style: string) {
  return `<a${noTrack ? " ses:no-track" : ""} href="${escapeHtml(href)}" style="${style}">`;
}

/** Inline nodes; consecutive text nodes sharing one link become one anchor. */
function inlineHtml(content: readonly RichTextInline[] | undefined, theme: Theme): string {
  const nodes = content ?? [];
  let html = "";
  let i = 0;
  while (i < nodes.length) {
    const link = linkOf(nodes[i]);
    if (!link) {
      html += inlineNodeHtml(nodes[i]);
      i += 1;
      continue;
    }
    let inner = "";
    while (i < nodes.length) {
      const next = linkOf(nodes[i]);
      if (!next || next.href !== link.href || next.noTrack !== link.noTrack) break;
      inner += inlineNodeHtml(nodes[i]);
      i += 1;
    }
    html += `${anchorOpen(link.href, link.noTrack, `color:${theme.linkColor};text-decoration:underline;`)}${inner}</a>`;
  }
  return html;
}

function richTextHtml(doc: RichTextDoc, theme: Theme): string {
  const last = doc.content.length - 1;
  const parts = doc.content.map((node: RichTextNode, index) => {
    const margin = index === last ? "0" : "0 0 12px 0";
    if (node.type === "paragraph") {
      const inner = inlineHtml(node.content, theme);
      return `<p style="margin:${margin};${textStyle(theme)}">${inner || "&nbsp;"}</p>`;
    }
    if (node.type === "heading") {
      const [size, lineHeight] = HEADING_NODE_SIZE[node.attrs.level];
      return `<h${node.attrs.level} style="margin:${margin};${textStyle(theme, size, lineHeight)}font-weight:bold;">${inlineHtml(node.content, theme) || "&nbsp;"}</h${node.attrs.level}>`;
    }
    const tag = node.type === "orderedList" ? "ol" : "ul";
    const items = node.content
      .map((item) => `<li style="margin:0 0 4px 0;${textStyle(theme)}">${item.content.map((para) => inlineHtml(para.content, theme)).filter(Boolean).join("<br>") || "&nbsp;"}</li>`)
      .join("");
    return `<${tag} style="margin:${margin};padding:0 0 0 24px;${textStyle(theme)}">${items}</${tag}>`;
  });
  // Defence in depth: the rich-text fragment goes through the shared sanitizer too. It is built from
  // escaped text only, so the sanitizer removes nothing from it (tested); it only normalises the
  // serialisation (style spacing, <br />).
  return sanitizeEmailHtml(parts.join("")).html;
}

// ---------------------------------------------------------------------------------------------
// Blocks
// ---------------------------------------------------------------------------------------------
type Context = { theme: Theme; width: number; inColumn: boolean; sanitized: RenderedEmail["sanitized"]; location: string };

function cell(content: string, ctx: Context, align: string, padding?: string) {
  const pad = padding ?? (ctx.inColumn ? "8px 0" : `12px ${SIDE_PADDING}px`);
  return `<tr><td align="${align}" style="padding:${pad};${textStyle(ctx.theme)}text-align:${align};">${content}</td></tr>`;
}

function imageMargin(align: string) {
  return align === "center" ? "0 auto" : align === "right" ? "0 0 0 auto" : "0";
}

function renderLeaf(block: LeafBlock | Block, ctx: Context): string {
  const { theme } = ctx;
  switch (block.type) {
    case "heading": {
      const [size, lineHeight] = HEADING_BLOCK_SIZE[block.level];
      return cell(`<h${block.level} style="margin:0;${textStyle(theme, size, lineHeight)}font-weight:bold;text-align:${block.align};">${inlineHtml(block.content, theme)}</h${block.level}>`, ctx, block.align);
    }
    case "text":
      return cell(`<div style="text-align:${block.align};">${richTextHtml(block.content, theme)}</div>`, ctx, block.align);
    case "image": {
      const width = Math.min(block.width ?? ctx.width, ctx.width);
      const alt = block.decorative ? "" : block.alt;
      const img = `<img src="${escapeHtml(block.src)}" alt="${escapeHtml(alt)}" width="${width}" border="0" class="comm-img" style="display:block;margin:${imageMargin(block.align)};border:0;outline:none;text-decoration:none;width:100%;max-width:${width}px;height:auto;">`;
      const content = block.href ? `${anchorOpen(block.href, block.noTrack === true, "text-decoration:none;")}${img}</a>` : img;
      return cell(content, ctx, block.align);
    }
    case "button": {
      const anchorStyle = `display:${block.fullWidth ? "block" : "inline-block"};padding:12px 24px;font-family:${theme.font};font-size:16px;line-height:20px;font-weight:bold;color:${block.textColor};text-decoration:none;border-radius:4px;background-color:${block.backgroundColor};text-align:center;`;
      const table = `<table role="presentation" cellpadding="0" cellspacing="0" border="0"${block.fullWidth ? ' width="100%"' : ""} align="${block.align}" style="margin:${imageMargin(block.align)};${block.fullWidth ? "width:100%;" : ""}"><tr><td align="center" bgcolor="${block.backgroundColor}" style="border-radius:4px;background-color:${block.backgroundColor};">${anchorOpen(block.href, block.noTrack === true, anchorStyle)}${escapeHtml(block.label)}</a></td></tr></table>`;
      return cell(table, ctx, block.align);
    }
    case "divider": {
      const line = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;"><tr><td style="border-top:${block.thickness}px solid ${block.color};font-size:1px;line-height:1px;height:1px;">&nbsp;</td></tr></table>`;
      return cell(line, ctx, "left", `${block.paddingY}px ${ctx.inColumn ? 0 : SIDE_PADDING}px`);
    }
    case "spacer":
      return `<tr><td style="height:${block.height}px;line-height:${block.height}px;font-size:1px;">&nbsp;</td></tr>`;
    case "social": {
      const links = block.links
        .map((entry) => `${anchorOpen(entry.url, false, `color:${theme.linkColor};text-decoration:underline;`)}${SOCIAL_LABELS[entry.network] ?? "Link"}</a>`)
        .join(" &middot; ");
      return cell(`<p style="margin:0;${textStyle(theme, 14, 22)}text-align:${block.align};">${links}</p>`, ctx, block.align);
    }
    case "custom_html": {
      const result = sanitizeEmailHtml(block.html);
      if (result.changed) ctx.sanitized.push({ location: `${ctx.location}:${block.id}`, removedTags: result.removedTags });
      return cell(result.html, ctx, "left");
    }
    case "footer":
      return footerRow(block, ctx);
    case "columns":
      return columnsRow(block, ctx);
    default:
      return "";
  }
}

type FooterBlock = Extract<Block, { type: "footer" }>;

function footerRow(block: FooterBlock, ctx: Context): string {
  const { theme } = ctx;
  const small = textStyle(theme, 12, 18);
  const linkStyle = `color:${theme.textColor};text-decoration:underline;`;
  const parts: string[] = [];
  if (block.content?.length) parts.push(`<p style="margin:0 0 8px 0;${small}text-align:${block.align};">${inlineHtml(block.content, theme)}</p>`);
  const links = [`${anchorOpen("{{system.unsubscribe_url}}", true, linkStyle)}${escapeHtml(noTokens(block.unsubscribeLabel))}</a>`];
  if (block.showPreferences) links.push(`${anchorOpen("{{system.preference_url}}", true, linkStyle)}${escapeHtml(noTokens(block.preferencesLabel))}</a>`);
  parts.push(`<p style="margin:0 0 8px 0;${small}text-align:${block.align};">${links.join(" &middot; ")}</p>`);
  parts.push(`<p style="margin:0;${small}text-align:${block.align};">{{system.postal_address}}</p>`);
  return `<tr><td align="${block.align}" style="padding:24px ${SIDE_PADDING}px;${small}text-align:${block.align};">${parts.join("")}</td></tr>`;
}

type ColumnsBlock = Extract<Block, { type: "columns" }>;

function columnWidths(block: ColumnsBlock): number[] {
  const count = block.columns.length;
  if (block.columns.every((col) => col.widthPercent !== undefined)) return block.columns.map((col) => col.widthPercent as number);
  const base = Math.floor(100 / count);
  return block.columns.map((_, index) => (index === count - 1 ? 100 - base * (count - 1) : base));
}

function columnsRow(block: ColumnsBlock, ctx: Context): string {
  const widths = columnWidths(block);
  const gutter = 8;
  const cells = block.columns
    .map((col, index) => {
      const width = Math.floor((ctx.width * widths[index]) / 100) - gutter * 2;
      const inner: Context = { ...ctx, width: Math.max(16, width), inColumn: true, location: `${ctx.location}.columns.${index}` };
      const rows = col.blocks.map((leaf) => renderLeaf(leaf, inner)).join("");
      const content = rows
        ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;">${rows}</table>`
        : "&nbsp;";
      return `<td${block.stackOnMobile ? ' class="comm-stack"' : ""} width="${widths[index]}%" valign="top" style="width:${widths[index]}%;padding:0 ${gutter}px;vertical-align:top;">${content}</td>`;
    })
    .join("");
  return `<tr><td style="padding:4px ${SIDE_PADDING - gutter}px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;"><tr>${cells}</tr></table></td></tr>`;
}

// ---------------------------------------------------------------------------------------------
// The document shell
// ---------------------------------------------------------------------------------------------
const HEAD_STYLE =
  ":root{color-scheme:light only;supported-color-schemes:light only}" +
  "body{margin:0;padding:0;-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%}" +
  "@media only screen and (max-width:620px){" +
  ".comm-container{width:100%!important;max-width:100%!important}" +
  ".comm-stack{display:block!important;width:100%!important;max-width:100%!important;box-sizing:border-box}" +
  ".comm-img{max-width:100%!important;height:auto!important}" +
  "}";

function documentShell(options: { lang: string; theme: Theme; preheader?: string; rows: string; contained: boolean }): string {
  const { theme } = options;
  const preheader = options.preheader
    ? `<div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;mso-hide:all;font-size:1px;line-height:1px;color:${theme.backgroundColor};">${escapeHtml(noTokens(options.preheader))}</div>\n`
    : "";
  const body = options.contained
    ? [
        `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${theme.backgroundColor}" style="width:100%;background-color:${theme.backgroundColor};">`,
        `<tr><td align="center" style="padding:24px 12px;background-color:${theme.backgroundColor};">`,
        `<table role="presentation" class="comm-container" width="${CONTENT_WIDTH}" cellpadding="0" cellspacing="0" border="0" bgcolor="${theme.contentBackgroundColor}" style="width:${CONTENT_WIDTH}px;max-width:${CONTENT_WIDTH}px;background-color:${theme.contentBackgroundColor};color:${theme.textColor};">`,
        options.rows,
        "</table>",
        "</td></tr>",
        "</table>",
      ].join("\n")
    : options.rows;
  return [
    "<!DOCTYPE html>",
    `<html lang="${escapeHtml(options.lang)}" dir="ltr">`,
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="x-apple-disable-message-reformatting">',
    '<meta name="color-scheme" content="light only">',
    '<meta name="supported-color-schemes" content="light only">',
    "<title></title>",
    `<style>${HEAD_STYLE}</style>`,
    "</head>",
    `<body style="margin:0;padding:0;width:100%;background-color:${theme.backgroundColor};">`,
    `${preheader}${body}`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

function finish(html: string, text: string, sanitized: RenderedEmail["sanitized"], doc: BlockDocument | null): RenderedEmail {
  return {
    html,
    text,
    htmlHash: sha256Hex(html),
    rendererVersion: RENDERER_VERSION,
    sanitizerVersion: SANITIZER_VERSION,
    checks: checkEmail(html, { doc, text }),
    sanitized,
  };
}

function themeOf(settings: BlockDocument["settings"]): Theme {
  return {
    font: FONT_STACKS[settings.fontFamily] ?? FONT_STACKS.arial,
    textColor: settings.textColor,
    linkColor: settings.linkColor,
    backgroundColor: settings.backgroundColor,
    contentBackgroundColor: settings.contentBackgroundColor,
  };
}

export const DEFAULT_SETTINGS: BlockDocument["settings"] = {
  width: 600,
  backgroundColor: "#f1f3f4",
  contentBackgroundColor: "#ffffff",
  textColor: "#202124",
  linkColor: "#1a73e8",
  fontFamily: "arial",
  lang: "en",
};

const DEFAULT_FOOTER: FooterBlock = { type: "footer", id: "footer", unsubscribeLabel: "Unsubscribe", showPreferences: true, preferencesLabel: "Email preferences", showAddress: true, align: "center" };

// ---------------------------------------------------------------------------------------------
// Plain text (tokens kept). Same layout as WP-3B's blockDocumentToText, plus link targets for text
// links and the text of custom-HTML blocks.
// ---------------------------------------------------------------------------------------------
function inlineText(content: readonly RichTextInline[] | undefined): string {
  const nodes = content ?? [];
  let text = "";
  let i = 0;
  while (i < nodes.length) {
    const link = linkOf(nodes[i]);
    if (!link) {
      const node = nodes[i];
      text += node.type === "text" ? node.text : node.type === "variable" ? `{{${node.attrs.key}}}` : "\n";
      i += 1;
      continue;
    }
    let label = "";
    while (i < nodes.length) {
      const next = linkOf(nodes[i]);
      if (!next || next.href !== link.href || next.noTrack !== link.noTrack) break;
      const node = nodes[i] as Extract<RichTextInline, { type: "text" }>;
      label += node.text;
      i += 1;
    }
    text += label.trim() === link.href ? label : `${label} (${link.href})`;
  }
  return text;
}

function richTextText(doc: RichTextDoc): string {
  return doc.content
    .map((node) => {
      if (node.type === "paragraph" || node.type === "heading") return inlineText(node.content);
      return node.content.map((item, index) => `${node.type === "orderedList" ? `${index + 1}.` : "-"} ${item.content.map((para) => inlineText(para.content)).join(" ")}`).join("\n");
    })
    .join("\n\n");
}

function leafText(block: LeafBlock | Block): string[] {
  switch (block.type) {
    case "heading":
      return [inlineText(block.content)];
    case "text":
      return [richTextText(block.content)];
    case "image":
      return block.decorative ? [] : [`[${block.alt}]${block.href ? ` ${block.href}` : ""}`];
    case "button":
      return [`${block.label}: ${block.href}`];
    case "divider":
      return ["----------"];
    case "spacer":
      return [];
    case "social":
      return block.links.map((entry) => `${entry.network}: ${entry.url}`);
    case "custom_html": {
      const text = htmlToText(sanitizeEmailHtml(block.html).html);
      return text ? [text] : [];
    }
    case "footer":
      return footerText(block);
    case "columns":
      return block.columns.flatMap((col) => col.blocks.flatMap(leafText));
    default:
      return [];
  }
}

function footerText(block: FooterBlock): string[] {
  return [
    ...(block.content?.length ? [inlineText(block.content)] : []),
    `${noTokens(block.unsubscribeLabel)}: {{system.unsubscribe_url}}`,
    ...(block.showPreferences ? [`${noTokens(block.preferencesLabel)}: {{system.preference_url}}`] : []),
    "{{system.postal_address}}",
  ];
}

export function blockDocumentText(doc: BlockDocument): string {
  const parts = doc.blocks.map((block) => leafText(block).join("\n")).filter((part) => part.trim() !== "");
  return `${parts.join("\n\n")}\n`;
}

// ---------------------------------------------------------------------------------------------
// Public renderers
// ---------------------------------------------------------------------------------------------
export function renderBlockDocument(doc: BlockDocument): RenderedEmail {
  const settings = doc.settings ?? DEFAULT_SETTINGS;
  const theme = themeOf(settings);
  const sanitized: RenderedEmail["sanitized"] = [];
  const rows = doc.blocks
    .map((block, index) => renderLeaf(block, { theme, width: INNER_WIDTH, inColumn: false, sanitized, location: `blocks.${index}` }))
    .join("\n");
  const html = documentShell({ lang: settings.lang, theme, preheader: settings.preheader, rows, contained: true });
  return finish(html, blockDocumentText(doc), sanitized, doc);
}

/**
 * A rich-text template in the standard 600 px layout. MARKETING mail always carries the compliance
 * footer slot (the send pipeline must not add a second one).
 */
export function renderRichTextDocument(doc: RichTextDocument, options: { purpose: string | null; lang?: string }): RenderedEmail {
  const theme = themeOf(DEFAULT_SETTINGS);
  const ctx: Context = { theme, width: INNER_WIDTH, inColumn: false, sanitized: [], location: "doc" };
  const rows = [cell(richTextHtml(doc.doc, theme), ctx, "left")];
  const marketing = options.purpose === "MARKETING";
  if (marketing) rows.push(footerRow(DEFAULT_FOOTER, ctx));
  const html = documentShell({ lang: options.lang ?? "en", theme, rows: rows.join("\n"), contained: true });
  const text = `${[richTextText(doc.doc), ...(marketing ? [footerText(DEFAULT_FOOTER).join("\n")] : [])].filter((part) => part.trim()).join("\n\n")}\n`;
  return finish(html, text, [], null);
}

/**
 * The body fragment of a rich-text document (escaped text, inline-styled p / h1-3 / lists / links),
 * through the shared sanitizer, without the document shell. Used by the record email composer
 * (manual-email.ts): the server builds the HTML from the editor's structured document; browser HTML is
 * never accepted.
 */
export function renderRichTextFragment(doc: RichTextDoc): string {
  return richTextHtml(doc, themeOf(DEFAULT_SETTINGS));
}

/**
 * Custom HTML (a whole message written by an admin): sanitized again here (at render, as at save)
 * and placed in the document shell without the 600 px container (the author owns the layout).
 * The plain-text part is the author's own (required by WP-3B validation); `text` falls back to the
 * HTML's text when none is given.
 */
export function renderCustomHtmlDocument(html: string, options: { text?: string | null; lang?: string }): RenderedEmail {
  const result = sanitizeEmailHtml(html);
  const theme = themeOf(DEFAULT_SETTINGS);
  const page = documentShell({ lang: options.lang ?? "en", theme: { ...theme, backgroundColor: "#ffffff" }, rows: result.html, contained: false });
  const text = options.text && options.text.trim() ? options.text : `${htmlToText(result.html)}\n`;
  return finish(page, text, result.changed ? [{ location: "html", removedTags: result.removedTags }] : [], null);
}
