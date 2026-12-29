import { z } from "zod";

// The text of a message, as a small document: paragraphs, lists, bold, italic, underline, strike, links and
// @mentions. The browser's editor sends its own JSON; editorJsonToMessageDoc keeps only what is allowed and
// the server checks the result again with messageDocSchema. HTML is never sent or stored.

export type MessageMark = { type: "bold" | "italic" | "underline" | "strike" } | { type: "link"; attrs: { href: string } };
export type MessageInline = { type: "text"; text: string; marks?: MessageMark[] } | { type: "hardBreak" } | { type: "mention"; attrs: { id: string; label: string } };
export type MessageParagraph = { type: "paragraph"; content?: MessageInline[] };
export type MessageBlock = MessageParagraph | { type: "bulletList" | "orderedList"; content: Array<{ type: "listItem"; content: MessageParagraph[] }> };
export type MessageDoc = { type: "doc"; content: MessageBlock[] };

export const MOST_MESSAGE_CHARACTERS = 10_000;
/** With its formatting: links and marks take room that the characters above don't count. */
const MOST_STORED = 200_000;

/** Web, email and phone links only: never a script. */
export function safeHref(value: unknown): string | null {
    const href = typeof value === "string" ? value.trim() : "";
    if (!href || href.length > 2000 || /[\u0000-\u0020]/.test(href)) return null;
    return /^(https?:\/\/[^/]|mailto:|tel:)/i.test(href) ? href : null;
}

const mark = z.union([
    z.strictObject({ type: z.enum(["bold", "italic", "underline", "strike"]) }),
    z.strictObject({ type: z.literal("link"), attrs: z.strictObject({ href: z.string().refine((href) => safeHref(href) === href) }) }),
]);
const inline = z.union([
    z.strictObject({ type: z.literal("text"), text: z.string().min(1).max(MOST_MESSAGE_CHARACTERS), marks: z.array(mark).max(5).optional() }),
    z.strictObject({ type: z.literal("hardBreak") }),
    z.strictObject({ type: z.literal("mention"), attrs: z.strictObject({ id: z.string().min(1).max(100), label: z.string().min(1).max(200) }) }),
]);
const paragraph = z.strictObject({ type: z.literal("paragraph"), content: z.array(inline).max(500).optional() });
const list = z.strictObject({ type: z.enum(["bulletList", "orderedList"]), content: z.array(z.strictObject({ type: z.literal("listItem"), content: z.array(paragraph).min(1).max(20) })).min(1).max(100) });
export const messageDocSchema = z.strictObject({ type: z.literal("doc"), content: z.array(z.union([paragraph, list])).min(1).max(300) })
    .refine((doc) => messageText(doc as MessageDoc).length <= MOST_MESSAGE_CHARACTERS, { message: `A message can have up to ${MOST_MESSAGE_CHARACTERS.toLocaleString("en-IN")} characters.` })
    .refine((doc) => JSON.stringify(doc).length <= MOST_STORED, { message: "This message has too much formatting. Shorten it or send it in parts." });

type Raw = { type?: string; text?: string; attrs?: Record<string, unknown>; marks?: Array<{ type?: string; attrs?: Record<string, unknown> }>; content?: Raw[] };
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
/** What a browser sends isn't always a list where one belongs. */
const items = <T,>(value: T[] | undefined): T[] => (Array.isArray(value) ? value : []);

function inlines(nodes: Raw[] | undefined): MessageInline[] {
    const out: MessageInline[] = [];
    for (const node of items(nodes)) {
        if (node?.type === "hardBreak") out.push({ type: "hardBreak" });
        else if (node?.type === "mention" && typeof node.attrs?.id === "string" && node.attrs.id) out.push({ type: "mention", attrs: { id: node.attrs.id, label: String(node.attrs.label ?? "").replace(CONTROL, " ").trim().slice(0, 200) || "Someone" } });
        else if (node?.type === "text" && typeof node.text === "string") {
            const text = node.text.replace(CONTROL, " ");
            if (!text) continue;
            const marks: MessageMark[] = [];
            for (const entry of items(node.marks)) {
                if (marks.some((kept) => kept.type === entry?.type)) continue;
                if (entry?.type === "bold" || entry?.type === "italic" || entry?.type === "underline" || entry?.type === "strike") marks.push({ type: entry.type });
                else if (entry?.type === "link") { const href = safeHref(entry.attrs?.href); if (href) marks.push({ type: "link", attrs: { href } }); }
            }
            out.push(marks.length ? { type: "text", text, marks } : { type: "text", text });
        }
    }
    return out;
}
const toParagraph = (node: Raw): MessageParagraph => { const content = inlines(node.content); return content.length ? { type: "paragraph", content } : { type: "paragraph" }; };
function itemParagraphs(item: Raw, depth = 0): MessageParagraph[] {
    const out: MessageParagraph[] = [];
    if (depth < 10) for (const child of items(item?.content)) {
        if (child?.type === "bulletList" || child?.type === "orderedList") for (const nested of items(child.content)) out.push(...itemParagraphs(nested, depth + 1));
        else if (child?.content || child?.type === "paragraph") out.push(toParagraph(child));
    }
    return out.length ? out.slice(0, 20) : [{ type: "paragraph" }];
}

/** The editor's JSON with everything that isn't allowed dropped. */
export function editorJsonToMessageDoc(json: unknown): MessageDoc {
    const content: MessageBlock[] = [];
    for (const node of items(((json ?? {}) as Raw).content)) {
        if (node?.type === "bulletList" || node?.type === "orderedList") {
            const entries = items(node.content).filter((item) => item?.type === "listItem").slice(0, 100).map((item) => ({ type: "listItem" as const, content: itemParagraphs(item) }));
            if (entries.length) content.push({ type: node.type, content: entries });
        } else if (node?.type === "blockquote") content.push(...itemParagraphs(node));
        else if (node?.type) content.push(toParagraph(node));
        if (content.length >= 300) break;
    }
    return { type: "doc", content: content.length ? content : [{ type: "paragraph" }] };
}

const paragraphText = (node: MessageParagraph) => (node.content ?? []).map((part) => (part.type === "text" ? part.text : part.type === "mention" ? `@${part.attrs.label}` : "\n")).join("");

/** The plain words, for searches, alerts and short previews. */
export function messageText(doc: MessageDoc): string {
    return doc.content.flatMap((block) => (block.type === "paragraph" ? [paragraphText(block)] : block.content.map((item, index) => `${block.type === "orderedList" ? `${index + 1}.` : "•"} ${item.content.map(paragraphText).join(" ")}`))).join("\n").trim();
}

export function mentionsIn(doc: MessageDoc): string[] {
    const found = new Set<string>();
    const look = (paragraphs: MessageParagraph[]) => { for (const node of paragraphs) for (const part of node.content ?? []) if (part.type === "mention") found.add(part.attrs.id); };
    for (const block of doc.content) look(block.type === "paragraph" ? [block] : block.content.flatMap((item) => item.content));
    return [...found];
}

export function textToMessageDoc(text: string): MessageDoc {
    return { type: "doc", content: text.replace(/\r\n?/g, "\n").split("\n").map((line) => (line.trim() ? { type: "paragraph", content: [{ type: "text", text: line.replace(CONTROL, " ") }] } : { type: "paragraph" })) };
}
