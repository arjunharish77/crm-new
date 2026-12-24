import type { Block, BlockDocument, BlockType, LeafBlock, RichTextDoc, RichTextInline } from "@/lib/communication-templates/block-document";

// Communications P3 WP-3C: the builder's document operations. Pure and client-safe (no React, no
// sanitizer). The builder edits a BlockDocument (WP-3B schema v1) and sends it to the server, which
// validates, sanitizes and renders it; nothing here produces HTML.
//
// Rules kept here so the canvas can't build a document the server would refuse:
// - at most one footer, always last (it is pinned below the sortable list);
// - ids unique across the whole document (duplicates get fresh ids, nested ones too);
// - at most 100 top-level blocks and 20 per column.

export type EditableBlock = Block;
export const MAX_BLOCKS = 100;
export const MAX_COLUMN_BLOCKS = 20;

/** Block types offered in the palette, in order (footer is managed separately). */
export const PALETTE: Array<{ type: Exclude<BlockType, "footer">; label: string; description: string }> = [
  { type: "heading", label: "Heading", description: "A title (level 1 to 3)" },
  { type: "text", label: "Text", description: "Paragraphs, lists and links" },
  { type: "image", label: "Image", description: "An https image with alt text" },
  { type: "button", label: "Button", description: "A call-to-action link" },
  { type: "columns", label: "Columns", description: "Two or three side by side" },
  { type: "divider", label: "Divider", description: "A horizontal line" },
  { type: "spacer", label: "Spacer", description: "Empty vertical space" },
  { type: "social", label: "Social links", description: "Links to your profiles" },
  { type: "custom_html", label: "Custom HTML", description: "Sanitized on the server" },
];

export const LEAF_PALETTE = PALETTE.filter((entry) => entry.type !== "columns") as Array<{ type: LeafBlock["type"]; label: string; description: string }>;

export function blockTypeLabel(type: BlockType): string {
  if (type === "footer") return "Footer";
  return PALETTE.find((entry) => entry.type === type)?.label ?? type;
}

export type IdSource = () => string;

let counter = 0;
/** Short ids matching /^[A-Za-z0-9_-]{1,40}$/. */
export const defaultIdSource: IdSource = () => {
  counter += 1;
  const random = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID().replace(/-/g, "").slice(0, 8) : Math.random().toString(36).slice(2, 10);
  return `b${random}${counter.toString(36)}`;
};

export function paragraphDoc(text: string): RichTextDoc {
  return { type: "doc", content: [{ type: "paragraph", content: text ? [{ type: "text", text }] : undefined }] };
}

export function newBlock(type: BlockType, nextId: IdSource = defaultIdSource): Block {
  const id = nextId();
  switch (type) {
    case "heading":
      return { type, id, level: 1, content: [{ type: "text", text: "Your heading" }], align: "left" };
    case "text":
      return { type, id, content: paragraphDoc("Write your message here."), align: "left" };
    case "image":
      return { type, id, src: "https://", alt: "", decorative: false, align: "center" };
    case "button":
      return { type, id, label: "Learn more", href: "https://", backgroundColor: "#1a73e8", textColor: "#ffffff", fullWidth: false, align: "center" };
    case "divider":
      return { type, id, color: "#dadce0", thickness: 1, paddingY: 16 };
    case "spacer":
      return { type, id, height: 24 };
    case "social":
      return { type, id, links: [{ network: "website", url: "https://" }], align: "center" };
    case "custom_html":
      return { type, id, html: "<p>Your HTML</p>", sanitize: "required" };
    case "columns":
      return { type, id, columns: [{ blocks: [newBlock("text", nextId) as LeafBlock] }, { blocks: [newBlock("text", nextId) as LeafBlock] }], stackOnMobile: true };
    case "footer":
    default:
      return { type: "footer", id, unsubscribeLabel: "Unsubscribe", showPreferences: true, preferencesLabel: "Email preferences", showAddress: true, align: "center" };
  }
}

/** A deep copy with fresh ids (the block's own and every nested block's). */
export function duplicateBlock<T extends Block | LeafBlock>(block: T, nextId: IdSource = defaultIdSource): T {
  const copy = JSON.parse(JSON.stringify(block)) as T;
  copy.id = nextId();
  if (copy.type === "columns") copy.columns = copy.columns.map((col) => ({ ...col, blocks: col.blocks.map((leaf) => duplicateBlock(leaf, nextId)) }));
  return copy;
}

export function splitFooter(doc: BlockDocument): { body: Block[]; footer: Extract<Block, { type: "footer" }> | null } {
  const footer = doc.blocks.find((block): block is Extract<Block, { type: "footer" }> => block.type === "footer") ?? null;
  return { body: doc.blocks.filter((block) => block.type !== "footer"), footer };
}

export function joinFooter(doc: BlockDocument, body: Block[], footer: Extract<Block, { type: "footer" }> | null): BlockDocument {
  return { ...doc, blocks: footer ? [...body, footer] : body };
}

export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  if (from === to || from < 0 || to < 0 || from >= list.length || to >= list.length) return [...list];
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}

export function insertBlock(doc: BlockDocument, block: Block, afterId?: string | null): BlockDocument {
  const { body, footer } = splitFooter(doc);
  if (body.length >= MAX_BLOCKS - (footer ? 1 : 0)) return doc;
  const at = afterId ? body.findIndex((item) => item.id === afterId) + 1 : body.length;
  const next = [...body];
  next.splice(at <= 0 ? body.length : at, 0, block);
  return joinFooter(doc, next, footer);
}

/** Puts a new block just above `beforeId` (dropping a block from the list onto the design), or last when it is null. */
export function insertBlockBefore(doc: BlockDocument, block: Block, beforeId: string | null): BlockDocument {
  const { body, footer } = splitFooter(doc);
  if (body.length >= MAX_BLOCKS - (footer ? 1 : 0)) return doc;
  const at = beforeId ? body.findIndex((item) => item.id === beforeId) : -1;
  const next = [...body];
  next.splice(at < 0 ? body.length : at, 0, block);
  return joinFooter(doc, next, footer);
}

/** Moves a block to the end of the email, above the footer. */
export function moveBlockToEnd(doc: BlockDocument, id: string): BlockDocument {
  const { body, footer } = splitFooter(doc);
  const block = body.find((item) => item.id === id);
  return block ? joinFooter(doc, [...body.filter((item) => item.id !== id), block], footer) : doc;
}

export function updateBlock(doc: BlockDocument, id: string, change: (block: Block) => Block): BlockDocument {
  return { ...doc, blocks: doc.blocks.map((block) => (block.id === id ? change(block) : block)) };
}

export function removeBlock(doc: BlockDocument, id: string): BlockDocument {
  return { ...doc, blocks: doc.blocks.filter((block) => block.id !== id) };
}

/**
 * UI audit TB-23: put a deleted block back where it was. `index` is its position in the whole block
 * list when it was deleted; a footer always goes back last, and nothing is restored twice or past the
 * block limit.
 */
export function restoreBlock(doc: BlockDocument, block: Block, index: number): BlockDocument {
  if (doc.blocks.some((item) => item.id === block.id)) return doc;
  const { body, footer } = splitFooter(doc);
  if (block.type === "footer") return footer ? doc : joinFooter(doc, body, block);
  if (body.length >= MAX_BLOCKS - (footer ? 1 : 0)) return doc;
  const next = [...body];
  next.splice(Math.max(0, Math.min(index, body.length)), 0, block);
  return joinFooter(doc, next, footer);
}

export function duplicateInDocument(doc: BlockDocument, id: string, nextId: IdSource = defaultIdSource): BlockDocument {
  const block = doc.blocks.find((item) => item.id === id);
  if (!block || block.type === "footer") return doc;
  return insertBlock(doc, duplicateBlock(block, nextId), id);
}

export function reorderBody(doc: BlockDocument, activeId: string, overId: string): BlockDocument {
  const { body, footer } = splitFooter(doc);
  const from = body.findIndex((block) => block.id === activeId);
  const to = body.findIndex((block) => block.id === overId);
  if (from === -1 || to === -1) return doc;
  return joinFooter(doc, moveItem(body, from, to), footer);
}

export function moveBlockBy(doc: BlockDocument, id: string, delta: -1 | 1): BlockDocument {
  const { body, footer } = splitFooter(doc);
  const from = body.findIndex((block) => block.id === id);
  return from === -1 ? doc : joinFooter(doc, moveItem(body, from, from + delta), footer);
}

export function setFooter(doc: BlockDocument, on: boolean, nextId: IdSource = defaultIdSource): BlockDocument {
  const { body, footer } = splitFooter(doc);
  if (on && !footer) return joinFooter(doc, body, newBlock("footer", nextId) as Extract<Block, { type: "footer" }>);
  if (!on && footer) return joinFooter(doc, body, null);
  return doc;
}

export function emptyDocument(purpose: string, nextId: IdSource = defaultIdSource): BlockDocument {
  const blocks: Block[] = [newBlock("heading", nextId), newBlock("text", nextId)];
  if (purpose === "MARKETING") blocks.push(newBlock("footer", nextId));
  return {
    schemaVersion: 1,
    type: "email",
    settings: { width: 600, backgroundColor: "#f1f3f4", contentBackgroundColor: "#ffffff", textColor: "#202124", linkColor: "#1a73e8", fontFamily: "arial", lang: "en" },
    blocks,
  };
}

/** Plain text <-> inline content for the single-line fields (heading, footer line). Tokens stay text. */
export function inlineToPlain(content: readonly RichTextInline[] | undefined): string {
  return (content ?? []).map((node) => (node.type === "text" ? node.text : node.type === "variable" ? `{{${node.attrs.key}}}` : " ")).join("");
}

export function plainToInline(text: string): RichTextInline[] {
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ").slice(0, 5000);
  return clean ? [{ type: "text", text: clean }] : [];
}

/** A one-line summary for the canvas card. */
export function blockSummary(block: Block | LeafBlock): string {
  switch (block.type) {
    case "heading":
      return inlineToPlain(block.content) || "Empty heading";
    case "text": {
      const first = block.content.content[0];
      const text = first && (first.type === "paragraph" || first.type === "heading") ? inlineToPlain(first.content) : first ? "List" : "";
      return text || "Empty text";
    }
    case "image":
      return block.alt || (block.decorative ? "Decorative image" : "Image without a description");
    case "button":
      return `${block.label} → ${block.href}`;
    case "divider":
      return `${block.thickness}px line`;
    case "spacer":
      return `${block.height}px space`;
    case "social":
      return block.links.map((link) => link.network).join(", ");
    case "custom_html":
      return `${block.html.length} characters of HTML`;
    case "columns":
      return `${block.columns.length} columns`;
    case "footer":
      return "Unsubscribe link, preferences and postal address";
    default:
      return "";
  }
}
