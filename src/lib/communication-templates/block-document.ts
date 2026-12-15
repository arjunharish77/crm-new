import { z } from "zod";
import { VARIABLE_KEY_PATTERN, checkImageUrl, checkTemplateUrl } from "@/lib/communication-templates/variables";

// Communications P3 WP-3B (P3_PLAN §6.6, §6.7; LEDGER P3-01 Q5/Q6/Q7): the block document an email
// template is designed as. TYPES AND VALIDATION ONLY: WP-3C renders it (server-side, table-based,
// inline-styled HTML plus a plain-text part) and builds the editor. The client never submits HTML for a
// block or rich-text template; every string here is plain text the renderer escapes.
//
// Versioned: `schemaVersion` is stored with the template version (designSchemaVersion). A change that
// alters what an existing document means needs a new version number and a migration in code; the
// renderer must keep rendering every version it has ever accepted (render determinism, P3-E9).
//
// Limits are deliberately tight (block count, string lengths, colour format, enumerated fonts and
// social networks). Images are https links only until the group 5 scanner exists (Q6). Links are
// tracked by default for MARKETING (Q7); `noTrack` opts a link out, and the renderer always marks
// unsubscribe, preference, mailto: and tel: links as not tracked.

export const BLOCK_SCHEMA_VERSION = 1 as const;
export const RICH_TEXT_SCHEMA_VERSION = 1 as const;
export const MAX_TOP_LEVEL_BLOCKS = 100;
export const MAX_DESIGN_JSON_BYTES = 1024 * 1024;
export const MAX_CUSTOM_HTML_BLOCK_BYTES = 100 * 1024;

// eslint-disable-next-line no-control-regex
const NO_CONTROL = /^[^\u0000-\u001f\u007f\u2028\u2029]*$/;
const plain = (max: number, min = 0) =>
  z.string().min(min).max(max).regex(NO_CONTROL, "Line breaks and control characters aren't allowed here");
const colour = z.string().regex(/^#[0-9a-fA-F]{6}$/, "Use a colour like #1a2b3c");
const blockId = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/);
const align = z.enum(["left", "center", "right"]);

const link = z.string().max(2048).superRefine((value, ctx) => {
  const check = checkTemplateUrl(value);
  if (!check.ok) ctx.addIssue({ code: "custom", message: check.code });
});
const imageSrc = z.string().max(2048).refine(checkImageUrl, "IMAGE_URL_HTTPS_ONLY");

// ----------------------------------------------------------------------------------------------
// Rich text (shared by the rich_text editor type and the text block). A ProseMirror-style JSON
// subset: paragraph, heading (1-3), bullet/ordered lists of paragraphs (one level), text with marks
// bold/italic/underline/strike/link, a variable chip, and a hard break.
// ----------------------------------------------------------------------------------------------
const linkMark = z.object({ type: z.literal("link"), attrs: z.object({ href: link, noTrack: z.boolean().optional() }).strict() }).strict();
const simpleMark = z.object({ type: z.enum(["bold", "italic", "underline", "strike"]) }).strict();
export const richTextMarkSchema = z.union([linkMark, simpleMark]);

export const richTextInlineSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("text"),
      text: plain(5000, 1),
      marks: z
        .array(richTextMarkSchema)
        .max(5)
        .refine((marks) => new Set(marks.map((mark) => mark.type)).size === marks.length, "Each mark at most once")
        .optional(),
    })
    .strict(),
  z.object({ type: z.literal("variable"), attrs: z.object({ key: z.string().regex(VARIABLE_KEY_PATTERN) }).strict() }).strict(),
  z.object({ type: z.literal("hardBreak") }).strict(),
]);
export type RichTextInline = z.infer<typeof richTextInlineSchema>;

const inlineContent = z.array(richTextInlineSchema).max(500);
const paragraph = z.object({ type: z.literal("paragraph"), content: inlineContent.optional() }).strict();
const heading = z
  .object({ type: z.literal("heading"), attrs: z.object({ level: z.union([z.literal(1), z.literal(2), z.literal(3)]) }).strict(), content: inlineContent.optional() })
  .strict();
const listItem = z.object({ type: z.literal("listItem"), content: z.array(paragraph).min(1).max(20) }).strict();
const bulletList = z.object({ type: z.literal("bulletList"), content: z.array(listItem).min(1).max(100) }).strict();
const orderedList = z.object({ type: z.literal("orderedList"), content: z.array(listItem).min(1).max(100) }).strict();

export const richTextNodeSchema = z.discriminatedUnion("type", [paragraph, heading, bulletList, orderedList]);
export const richTextDocSchema = z.object({ type: z.literal("doc"), content: z.array(richTextNodeSchema).min(1).max(200) }).strict();
export type RichTextDoc = z.infer<typeof richTextDocSchema>;
export type RichTextNode = z.infer<typeof richTextNodeSchema>;

/** designJson of a `rich_text` template. */
export const richTextDocumentSchema = z
  .object({ schemaVersion: z.literal(RICH_TEXT_SCHEMA_VERSION), type: z.literal("rich_text"), doc: richTextDocSchema })
  .strict();
export type RichTextDocument = z.infer<typeof richTextDocumentSchema>;

// ----------------------------------------------------------------------------------------------
// Blocks
// ----------------------------------------------------------------------------------------------
const headingBlock = z
  .object({ type: z.literal("heading"), id: blockId, level: z.union([z.literal(1), z.literal(2), z.literal(3)]), content: z.array(richTextInlineSchema).min(1).max(200), align: align.default("left") })
  .strict();
const textBlock = z.object({ type: z.literal("text"), id: blockId, content: richTextDocSchema, align: align.default("left") }).strict();
const imageBlock = z
  .object({
    type: z.literal("image"),
    id: blockId,
    src: imageSrc,
    /** Required. Empty only when `decorative` is true (the renderer then writes alt=""). */
    alt: plain(300),
    decorative: z.boolean().default(false),
    width: z.number().int().min(16).max(600).optional(),
    href: link.optional(),
    noTrack: z.boolean().optional(),
    align: align.default("center"),
  })
  .strict()
  .refine((block) => block.decorative || block.alt.trim().length > 0, { message: "IMAGE_ALT_REQUIRED", path: ["alt"] });
const buttonBlock = z
  .object({
    type: z.literal("button"),
    id: blockId,
    label: plain(80, 1),
    href: link,
    noTrack: z.boolean().optional(),
    backgroundColor: colour.default("#1a73e8"),
    textColor: colour.default("#ffffff"),
    fullWidth: z.boolean().default(false),
    align: align.default("center"),
  })
  .strict();
const dividerBlock = z
  .object({ type: z.literal("divider"), id: blockId, color: colour.default("#dadce0"), thickness: z.number().int().min(1).max(8).default(1), paddingY: z.number().int().min(0).max(48).default(16) })
  .strict();
const spacerBlock = z.object({ type: z.literal("spacer"), id: blockId, height: z.number().int().min(4).max(120) }).strict();
export const SOCIAL_NETWORKS = ["facebook", "instagram", "linkedin", "x", "youtube", "whatsapp", "website"] as const;
const socialBlock = z
  .object({
    type: z.literal("social"),
    id: blockId,
    links: z
      .array(z.object({ network: z.enum(SOCIAL_NETWORKS), url: z.string().max(2048).refine((url) => checkTemplateUrl(url).ok && /^https:/i.test(url) && !/\{\{/.test(url), "SOCIAL_URL_HTTPS_ONLY") }).strict())
      .min(1)
      .max(8),
    align: align.default("center"),
  })
  .strict();
/**
 * Arbitrary HTML inside a block template. Marked for sanitization: WP-3C must run it through the
 * pinned server sanitizer at save and again at render, and store the sanitizer version. Until that
 * exists a template containing one cannot be sent (templateVersionSendBlockers).
 */
const customHtmlBlock = z
  .object({
    type: z.literal("custom_html"),
    id: blockId,
    html: z.string().min(1).refine((html) => new TextEncoder().encode(html).length <= MAX_CUSTOM_HTML_BLOCK_BYTES, "CUSTOM_HTML_TOO_LARGE"),
    sanitize: z.literal("required"),
  })
  .strict();
/**
 * The compliance footer slot. The renderer always writes the unsubscribe link
 * ({{system.unsubscribe_url}}, never tracked) and the postal address ({{system.postal_address}}),
 * plus the preference link when `showPreferences`. Authors may add a line of their own text above it.
 * Required (exactly one, last) in MARKETING templates; allowed once, last, otherwise.
 */
const footerBlock = z
  .object({
    type: z.literal("footer"),
    id: blockId,
    content: z.array(richTextInlineSchema).max(200).optional(),
    unsubscribeLabel: plain(60, 1).default("Unsubscribe"),
    showPreferences: z.boolean().default(true),
    preferencesLabel: plain(60, 1).default("Email preferences"),
    showAddress: z.literal(true).default(true),
    align: align.default("center"),
  })
  .strict();

/** Blocks allowed inside a column (no nested columns, no footer). */
export const leafBlockSchema = z.discriminatedUnion("type", [headingBlock, textBlock, imageBlock, buttonBlock, dividerBlock, spacerBlock, socialBlock, customHtmlBlock]);
const column = z.object({ widthPercent: z.number().int().min(10).max(90).optional(), blocks: z.array(leafBlockSchema).max(20) }).strict();
const columnsBlock = z
  .object({ type: z.literal("columns"), id: blockId, columns: z.array(column).min(2).max(3), stackOnMobile: z.boolean().default(true) })
  .strict()
  .refine((block) => {
    const widths = block.columns.map((col) => col.widthPercent);
    return widths.every((width) => width === undefined) || (widths.every((width) => width !== undefined) && widths.reduce((sum, width) => sum + (width ?? 0), 0) === 100);
  }, "COLUMN_WIDTHS_MUST_TOTAL_100");

export const blockSchema = z.discriminatedUnion("type", [headingBlock, textBlock, imageBlock, buttonBlock, dividerBlock, spacerBlock, socialBlock, customHtmlBlock, footerBlock, columnsBlock]);
export type Block = z.infer<typeof blockSchema>;
export type LeafBlock = z.infer<typeof leafBlockSchema>;
export type BlockType = Block["type"];

export const FONT_FAMILIES = ["arial", "helvetica", "georgia", "times", "verdana", "tahoma", "trebuchet", "courier"] as const;

export const blockDocumentSettingsSchema = z
  .object({
    /** Content width in px (fixed 600 in v1, kept as a field so v2 can widen it). */
    width: z.literal(600).default(600),
    backgroundColor: colour.default("#f1f3f4"),
    contentBackgroundColor: colour.default("#ffffff"),
    textColor: colour.default("#202124"),
    linkColor: colour.default("#1a73e8"),
    fontFamily: z.enum(FONT_FAMILIES).default("arial"),
    /** Hidden preview text shown by mail clients after the subject. */
    preheader: plain(200).optional(),
    /** The html lang attribute (accessibility). */
    lang: z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/).default("en"),
  })
  .strict();

/** designJson of a `blocks` template. */
export const blockDocumentSchema = z
  .object({
    schemaVersion: z.literal(BLOCK_SCHEMA_VERSION),
    type: z.literal("email"),
    settings: blockDocumentSettingsSchema.default({ width: 600, backgroundColor: "#f1f3f4", contentBackgroundColor: "#ffffff", textColor: "#202124", linkColor: "#1a73e8", fontFamily: "arial", lang: "en" }),
    blocks: z.array(blockSchema).min(1).max(MAX_TOP_LEVEL_BLOCKS),
  })
  .strict()
  .superRefine((doc, ctx) => {
    const footers = doc.blocks.map((block, index) => (block.type === "footer" ? index : -1)).filter((index) => index >= 0);
    if (footers.length > 1) ctx.addIssue({ code: "custom", path: ["blocks"], message: "FOOTER_AT_MOST_ONCE" });
    if (footers.length === 1 && footers[0] !== doc.blocks.length - 1) ctx.addIssue({ code: "custom", path: ["blocks", footers[0]], message: "FOOTER_MUST_BE_LAST" });
    const ids = new Set<string>();
    const visit = (id: string, path: (string | number)[]) => {
      if (ids.has(id)) ctx.addIssue({ code: "custom", path, message: "BLOCK_ID_DUPLICATE" });
      ids.add(id);
    };
    doc.blocks.forEach((block, index) => {
      visit(block.id, ["blocks", index, "id"]);
      if (block.type === "columns") block.columns.forEach((col, c) => col.blocks.forEach((leaf, l) => visit(leaf.id, ["blocks", index, "columns", c, "blocks", l, "id"])));
    });
  });
export type BlockDocument = z.infer<typeof blockDocumentSchema>;

export type DesignIssue = { path: string; message: string };

function sizeOf(value: unknown) {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function toIssues(error: z.ZodError): DesignIssue[] {
  return error.issues.slice(0, 50).map((issue) => ({ path: issue.path.map(String).join("."), message: issue.message }));
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; issues: DesignIssue[] };

export function parseBlockDocument(value: unknown): ParseResult<BlockDocument> {
  if (sizeOf(value) > MAX_DESIGN_JSON_BYTES) return { ok: false, issues: [{ path: "", message: "DESIGN_TOO_LARGE" }] };
  const result = blockDocumentSchema.safeParse(value);
  return result.success ? { ok: true, value: result.data } : { ok: false, issues: toIssues(result.error) };
}

export function parseRichTextDocument(value: unknown): ParseResult<RichTextDocument> {
  if (sizeOf(value) > MAX_DESIGN_JSON_BYTES) return { ok: false, issues: [{ path: "", message: "DESIGN_TOO_LARGE" }] };
  const result = richTextDocumentSchema.safeParse(value);
  return result.success ? { ok: true, value: result.data } : { ok: false, issues: toIssues(result.error) };
}

// ----------------------------------------------------------------------------------------------
// Walking a document: every piece of author text with the context its variables land in. Used by
// validation (WP-3B) and by the plain-text preview; WP-3C's renderer uses the same contexts.
// ----------------------------------------------------------------------------------------------
export type DocumentSegment = {
  location: string;
  value: string;
  kind: "text" | "link" | "alt";
  /** Placeholders ({{system.*}}) may appear here (the footer slot only). */
  allowSystem: boolean;
};

function inlineText(content: readonly RichTextInline[] | undefined): string {
  return (content ?? []).map((node) => (node.type === "text" ? node.text : node.type === "variable" ? `{{${node.attrs.key}}}` : "\n")).join("");
}

function inlineSegments(content: readonly RichTextInline[] | undefined, location: string, allowSystem = false): DocumentSegment[] {
  const segments: DocumentSegment[] = [{ location, value: inlineText(content), kind: "text", allowSystem }];
  (content ?? []).forEach((node, index) => {
    if (node.type !== "text") return;
    for (const mark of node.marks ?? []) if (mark.type === "link") segments.push({ location: `${location}.${index}.link`, value: mark.attrs.href, kind: "link", allowSystem: false });
  });
  return segments;
}

function richTextSegments(doc: RichTextDoc, location: string): DocumentSegment[] {
  return doc.content.flatMap((node, index) => {
    const at = `${location}.${index}`;
    if (node.type === "paragraph" || node.type === "heading") return inlineSegments(node.content, at);
    return node.content.flatMap((item, i) => item.content.flatMap((para, p) => inlineSegments(para.content, `${at}.${i}.${p}`)));
  });
}

function leafSegments(block: LeafBlock | Block, location: string): DocumentSegment[] {
  switch (block.type) {
    case "heading":
      return inlineSegments(block.content, location);
    case "text":
      return richTextSegments(block.content, location);
    case "image":
      return [
        { location: `${location}.alt`, value: block.alt, kind: "alt", allowSystem: false },
        ...(block.href ? [{ location: `${location}.href`, value: block.href, kind: "link" as const, allowSystem: false }] : []),
      ];
    case "button":
      return [
        { location: `${location}.label`, value: block.label, kind: "text", allowSystem: false },
        { location: `${location}.href`, value: block.href, kind: "link", allowSystem: false },
      ];
    case "social":
      return block.links.map((entry, index) => ({ location: `${location}.links.${index}`, value: entry.url, kind: "link" as const, allowSystem: false }));
    case "custom_html":
      // Raw HTML: variables are checked here; WP-3C's sanitizer and renderer decide their contexts.
      return [{ location: `${location}.html`, value: block.html, kind: "text", allowSystem: true }];
    case "footer":
      return inlineSegments(block.content, `${location}.content`, true);
    case "columns":
      return block.columns.flatMap((col, c) => col.blocks.flatMap((leaf, l) => leafSegments(leaf, `${location}.columns.${c}.${l}`)));
    default:
      return [];
  }
}

export function blockDocumentSegments(doc: BlockDocument): DocumentSegment[] {
  return doc.blocks.flatMap((block, index) => leafSegments(block, `blocks.${index}`));
}

export function richTextDocumentSegments(doc: RichTextDocument): DocumentSegment[] {
  return richTextSegments(doc.doc, "doc");
}

export function blockDocumentHas(doc: BlockDocument, type: BlockType): boolean {
  return doc.blocks.some((block) => block.type === type || (block.type === "columns" && block.columns.some((col) => col.blocks.some((leaf) => leaf.type === type))));
}

// ----------------------------------------------------------------------------------------------
// Plain-text form (tokens left in place). Stored as the version's text part and legacy `body`, and
// used by the WP-3B preview. WP-3C's renderer produces the final text part from the same document.
// ----------------------------------------------------------------------------------------------
/** One string per node: paragraphs and headings as they are, a list as one line per item. */
function richTextToText(doc: RichTextDoc): string[] {
  return doc.content.map((node) => {
    if (node.type === "paragraph" || node.type === "heading") return inlineText(node.content);
    return node.content.map((item, index) => `${node.type === "orderedList" ? `${index + 1}.` : "-"} ${item.content.map((para) => inlineText(para.content)).join(" ")}`).join("\n");
  });
}

function linkText(href: string) {
  return href;
}

function leafToText(block: LeafBlock | Block): string[] {
  switch (block.type) {
    case "heading":
      return [inlineText(block.content)];
    case "text":
      return [richTextToText(block.content).join("\n\n")];
    case "image":
      return block.decorative ? [] : [`[${block.alt}]${block.href ? ` ${linkText(block.href)}` : ""}`];
    case "button":
      return [`${block.label}: ${linkText(block.href)}`];
    case "divider":
      return ["----------"];
    case "spacer":
      return [];
    case "social":
      return block.links.map((entry) => `${entry.network}: ${entry.url}`);
    case "custom_html":
      return ["[Custom HTML content: shown in the HTML part]"];
    case "footer":
      return [
        ...(block.content?.length ? [inlineText(block.content)] : []),
        `${block.unsubscribeLabel}: {{system.unsubscribe_url}}`,
        ...(block.showPreferences ? [`${block.preferencesLabel}: {{system.preference_url}}`] : []),
        "{{system.postal_address}}",
      ];
    case "columns":
      return block.columns.flatMap((col) => col.blocks.flatMap(leafToText));
    default:
      return [];
  }
}

export function blockDocumentToText(doc: BlockDocument): string {
  const parts = doc.blocks.map((block) => leafToText(block).join("\n")).filter((part) => part.trim() !== "");
  return `${parts.join("\n\n")}\n`;
}

export function richTextDocumentToText(doc: RichTextDocument): string {
  return `${richTextToText(doc.doc).join("\n\n")}\n`;
}
