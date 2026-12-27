import type { RichTextDoc, RichTextInline, RichTextNode } from "@/lib/communication-templates/block-document";

// Record email composer (piece 2, 2026-12-16): helpers over the WP-3B RichTextDoc the composer edits.
// Pure and client-safe. The server validates every document again (richTextDocSchema) and renders
// the HTML itself (composer-email.ts); nothing here produces HTML.

type TextNode = Extract<RichTextInline, { type: "text" }>;
type Paragraph = Extract<RichTextNode, { type: "paragraph" }>;

/** WP-3B limit for one text node. */
const MAX_TEXT_NODE = 5000;
// eslint-disable-next-line no-control-regex
const CONTROL_EXCEPT_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f\u2028\u2029]/g;

export const EMPTY_COMPOSER_DOC: RichTextDoc = { type: "doc", content: [{ type: "paragraph" }] };

/** Text with line breaks -> inline nodes: each line a text node (split at the WP-3B length limit), joined by hard breaks. */
function inlineFromText(text: string, marks?: TextNode["marks"]): RichTextInline[] {
  const out: RichTextInline[] = [];
  const lines = text.replace(/\r\n?/g, "\n").replace(CONTROL_EXCEPT_NEWLINE, " ").split("\n");
  lines.forEach((line, index) => {
    if (index > 0) out.push({ type: "hardBreak" });
    for (let start = 0; start < line.length; start += MAX_TEXT_NODE) {
      const piece = line.slice(start, start + MAX_TEXT_NODE);
      if (piece) out.push(marks?.length ? { type: "text", text: piece, marks } : { type: "text", text: piece });
    }
  });
  return out;
}

/** A plain-text template body -> a document: blank lines separate paragraphs, single line breaks become hard breaks. */
export function plainTextToRichTextDoc(text: string): RichTextDoc {
  const paragraphs = String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .split(/\n[ \t]*\n+/)
    .map((block) => block.replace(/^\n+|\n+$/g, ""))
    .filter((block) => block.trim().length > 0)
    .slice(0, 200)
    .map((block): Paragraph => {
      const content = inlineFromText(block).slice(0, 500);
      return content.length ? { type: "paragraph", content } : { type: "paragraph" };
    });
  return paragraphs.length ? { type: "doc", content: paragraphs } : EMPTY_COMPOSER_DOC;
}

function mapInline(content: readonly RichTextInline[] | undefined, map: (node: RichTextInline) => RichTextInline[]): RichTextInline[] | undefined {
  if (!content) return content;
  return content.flatMap(map);
}

/** Applies `map` to every inline node of the document (paragraphs, headings, list items). */
export function mapDocInline(doc: RichTextDoc, map: (node: RichTextInline) => RichTextInline[]): RichTextDoc {
  const paragraph = (node: Paragraph): Paragraph => {
    const content = mapInline(node.content, map);
    return content && content.length ? { type: "paragraph", content } : { type: "paragraph" };
  };
  return {
    type: "doc",
    content: doc.content.map((node): RichTextNode => {
      if (node.type === "paragraph") return paragraph(node);
      if (node.type === "heading") {
        const content = mapInline(node.content, map);
        return content && content.length ? { type: "heading", attrs: node.attrs, content } : { type: "heading", attrs: node.attrs };
      }
      return { type: node.type, content: node.content.map((item) => ({ type: "listItem" as const, content: item.content.map(paragraph) })) };
    }),
  };
}

/** Every inline node, in order. */
export function docInlineNodes(doc: RichTextDoc): RichTextInline[] {
  const out: RichTextInline[] = [];
  mapDocInline(doc, (node) => {
    out.push(node);
    return [node];
  });
  return out;
}

/** True when the document has no text at all (only empty paragraphs / breaks). */
export function isComposerDocEmpty(doc: RichTextDoc): boolean {
  return !docInlineNodes(doc).some((node) => (node.type === "text" && node.text.trim().length > 0) || node.type === "variable");
}

/** The document as plain text, for keeping what was written: paragraphs apart, list items on lines of their own. */
export function composerDocText(doc: RichTextDoc): string {
  const line = (content: readonly RichTextInline[] | undefined) => (content ?? []).map((node) => (node.type === "text" ? node.text : node.type === "hardBreak" ? "\n" : "")).join("");
  return doc.content
    .map((node) => {
      if (node.type === "paragraph" || node.type === "heading") return line(node.content);
      return node.content.map((item, index) => `${node.type === "orderedList" ? `${index + 1}.` : "-"} ${item.content.map((part) => line(part.content)).join("\n")}`).join("\n");
    })
    .filter((block) => block.trim())
    .join("\n\n");
}

/** The variable chips left in the document (a template's {{key}} the server did not fill in). */
export function docVariableKeys(doc: RichTextDoc): string[] {
  return [...new Set(docInlineNodes(doc).flatMap((node) => (node.type === "variable" ? [node.attrs.key] : [])))];
}

/** Replaces each variable chip with its value as plain text (an empty value removes the chip). */
export function fillDocVariables(doc: RichTextDoc, valueOf: (key: string) => string): RichTextDoc {
  return mapDocInline(doc, (node) => (node.type === "variable" ? inlineFromText(valueOf(node.attrs.key).replace(/\n/g, " ")) : [node]));
}

/** Rewrites the text of every text node (keeping its marks); line breaks in the result become hard breaks. */
export async function rewriteDocText(doc: RichTextDoc, rewrite: (text: string) => Promise<string>): Promise<RichTextDoc> {
  const texts = docInlineNodes(doc).flatMap((node) => (node.type === "text" ? [node.text] : []));
  const rewritten = new Map<string, string>();
  for (const text of new Set(texts)) rewritten.set(text, await rewrite(text));
  return mapDocInline(doc, (node) => (node.type === "text" ? inlineFromText(rewritten.get(node.text) ?? node.text, node.marks) : [node]));
}
