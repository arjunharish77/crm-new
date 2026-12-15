import type { RichTextDoc, RichTextInline, RichTextNode } from "@/lib/communication-templates/block-document";

// Communications P3 WP-3C: Tiptap (ProseMirror) JSON <-> the WP-3B RichTextDoc. Pure and
// client-safe. The editor's JSON is NEVER trusted as is: this keeps only the allowed nodes and marks
// (paragraph, heading 1-3, one level of bullet/ordered lists, text, hard break, variable chip; bold,
// italic, underline, strike, link) and drops every other attribute. The server validates the result
// again with richTextDocSchema and renders the HTML itself; editor HTML is never sent.
//
// A link's "don't track" flag travels through Tiptap's link `class` attribute as NO_TRACK_CLASS
// (StarterKit's link has no custom attributes); it becomes `noTrack: true` here.

export const NO_TRACK_CLASS = "comm-no-track";
const SIMPLE_MARKS = new Set(["bold", "italic", "underline", "strike"]);
const MAX_TEXT = 5000;

/** What the editor is given (Tiptap JSONContent-compatible). */
export type EditorJson = { type: string; text?: string; attrs?: Record<string, unknown>; marks?: Array<{ type: string; attrs?: Record<string, unknown> }>; content?: EditorJson[] };

type PMNode = { type?: string; text?: string; attrs?: Record<string, unknown>; marks?: Array<{ type?: string; attrs?: Record<string, unknown> }>; content?: PMNode[] };

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/g;

type TextMarks = NonNullable<Extract<RichTextInline, { type: "text" }>["marks"]>;

function marksOf(node: PMNode): TextMarks | undefined {
  const out: TextMarks = [];
  const seen = new Set<string>();
  for (const mark of node.marks ?? []) {
    const type = String(mark?.type ?? "");
    if (seen.has(type)) continue;
    if (SIMPLE_MARKS.has(type)) {
      out.push({ type: type as "bold" | "italic" | "underline" | "strike" });
      seen.add(type);
    } else if (type === "link" && typeof mark.attrs?.href === "string" && mark.attrs.href.trim()) {
      const noTrack = String(mark.attrs.class ?? "").split(/\s+/).includes(NO_TRACK_CLASS);
      out.push({ type: "link", attrs: noTrack ? { href: mark.attrs.href.trim(), noTrack: true } : { href: mark.attrs.href.trim() } });
      seen.add(type);
    }
  }
  return out.length ? out : undefined;
}

function inline(nodes: PMNode[] | undefined): RichTextInline[] {
  const out: RichTextInline[] = [];
  for (const node of nodes ?? []) {
    if (node?.type === "text" && typeof node.text === "string") {
      const text = node.text.replace(CONTROL, " ").slice(0, MAX_TEXT);
      if (!text) continue;
      const marks = marksOf(node);
      out.push(marks ? { type: "text", text, marks } : { type: "text", text });
    } else if (node?.type === "hardBreak") out.push({ type: "hardBreak" });
    else if (node?.type === "variable" && typeof node.attrs?.key === "string" && /^[a-z][a-z0-9_]{0,47}$/.test(node.attrs.key)) {
      out.push({ type: "variable", attrs: { key: node.attrs.key } });
    }
  }
  return out;
}

function paragraph(node: PMNode): Extract<RichTextNode, { type: "paragraph" }> {
  const content = inline(node.content);
  return content.length ? { type: "paragraph", content } : { type: "paragraph" };
}

/** Paragraphs inside a list item (nested lists are flattened into extra paragraphs). */
function itemParagraphs(item: PMNode): Array<Extract<RichTextNode, { type: "paragraph" }>> {
  const out: Array<Extract<RichTextNode, { type: "paragraph" }>> = [];
  for (const child of item.content ?? []) {
    if (child?.type === "paragraph" || child?.type === "heading") out.push(paragraph(child));
    else if (child?.type === "bulletList" || child?.type === "orderedList") for (const nested of child.content ?? []) out.push(...itemParagraphs(nested));
  }
  return out.length ? out.slice(0, 20) : [{ type: "paragraph" }];
}

export function editorJsonToRichTextDoc(json: unknown): RichTextDoc {
  const root = (json ?? {}) as PMNode;
  const content: RichTextNode[] = [];
  for (const node of root.content ?? []) {
    if (node?.type === "paragraph") content.push(paragraph(node));
    else if (node?.type === "heading") {
      const level = Number(node.attrs?.level);
      const inlineContent = inline(node.content);
      const attrs = { level: (level === 1 || level === 2 || level === 3 ? level : 3) as 1 | 2 | 3 };
      content.push(inlineContent.length ? { type: "heading", attrs, content: inlineContent } : { type: "heading", attrs });
    } else if (node?.type === "bulletList" || node?.type === "orderedList") {
      const items = (node.content ?? []).filter((item) => item?.type === "listItem").slice(0, 100).map((item) => ({ type: "listItem" as const, content: itemParagraphs(item) }));
      if (items.length) content.push({ type: node.type, content: items });
    } else if (node?.type === "codeBlock") {
      content.push(paragraph(node));
    } else if (node?.type === "blockquote") {
      for (const child of node.content ?? []) if (child?.type === "paragraph" || child?.type === "heading") content.push(paragraph(child));
    }
    if (content.length >= 200) break;
  }
  return { type: "doc", content: content.length ? content : [{ type: "paragraph" }] };
}

function inlineToEditor(content: readonly RichTextInline[] | undefined): EditorJson[] {
  return (content ?? []).map((node) => {
    if (node.type === "hardBreak") return { type: "hardBreak" };
    if (node.type === "variable") return { type: "variable", attrs: { key: node.attrs.key } };
    const marks = (node.marks ?? []).map((mark) =>
      mark.type === "link" ? { type: "link", attrs: { href: mark.attrs.href, class: mark.attrs.noTrack ? NO_TRACK_CLASS : null } } : { type: mark.type },
    );
    return marks.length ? { type: "text", text: node.text, marks } : { type: "text", text: node.text };
  });
}

export function richTextDocToEditorJson(doc: RichTextDoc): EditorJson {
  return {
    type: "doc",
    content: doc.content.map((node) => {
      if (node.type === "paragraph") return node.content?.length ? { type: "paragraph", content: inlineToEditor(node.content) } : { type: "paragraph" };
      if (node.type === "heading") return { type: "heading", attrs: { level: node.attrs.level }, ...(node.content?.length ? { content: inlineToEditor(node.content) } : {}) };
      return {
        type: node.type,
        content: node.content.map((item) => ({ type: "listItem", content: item.content.map((para) => (para.content?.length ? { type: "paragraph", content: inlineToEditor(para.content) } : { type: "paragraph" })) })),
      };
    }),
  };
}
