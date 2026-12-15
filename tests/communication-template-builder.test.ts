import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { parseBlockDocument, parseRichTextDocument, richTextDocSchema, type BlockDocument } from "@/lib/communication-templates/block-document";
import {
  duplicateInDocument,
  emptyDocument,
  insertBlock,
  moveBlockBy,
  newBlock,
  removeBlock,
  reorderBody,
  setFooter,
  splitFooter,
  PALETTE,
} from "@/components/communications/templates/builder/block-model";
import { NO_TRACK_CLASS, editorJsonToRichTextDoc, richTextDocToEditorJson } from "@/components/communications/templates/builder/rich-text-map";
import { contentPayload, draftFromVersion } from "@/components/communications/templates/builder/template-builder";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), useParams: () => ({}) }));
vi.mock("@/lib/api", () => ({ apiFetch: vi.fn(() => new Promise(() => undefined)) }));

import { BlockCanvas } from "@/components/communications/templates/builder/block-canvas";
import { BlockProperties, DocumentSettings } from "@/components/communications/templates/builder/block-properties";
import { EmailPreview } from "@/components/communications/templates/builder/email-preview";
import { TemplateBuilder } from "@/components/communications/templates/builder/template-builder";
import { TemplateList } from "@/components/communications/templates/builder/template-list";
import type { PreviewResponse, TemplateVersionView } from "@/components/communications/templates/builder/types";

// P3 WP-3C: the builder. Document operations keep the document valid for the server (footer last,
// fresh ids on duplicate, limits); the Tiptap JSON is mapped onto the strict WP-3B rich-text schema
// (unknown nodes, marks and attributes dropped); the components render accessible controls (labelled
// drag handles with keyboard instructions, move/duplicate/delete buttons, sandboxed preview iframe).

let n = 0;
const ids = () => `id${++n}`;
const render = (element: ReturnType<typeof createElement>) => renderToStaticMarkup(element);
const valid = (doc: BlockDocument) => parseBlockDocument(doc).ok;

describe("block document operations", () => {
  it("every palette block is valid for the server schema", () => {
    for (const entry of PALETTE) {
      const block = newBlock(entry.type, ids);
      const doc = { ...emptyDocument("TRANSACTIONAL", ids), blocks: [block] };
      // A new image/button/social starts with "https://" for the author to complete; everything else is valid at once.
      if (["image", "button", "social"].includes(entry.type)) continue;
      expect(parseBlockDocument(doc).ok, entry.type).toBe(true);
    }
    expect(valid(emptyDocument("MARKETING", ids))).toBe(true);
    expect(splitFooter(emptyDocument("MARKETING", ids)).footer).not.toBeNull();
    expect(splitFooter(emptyDocument("TRANSACTIONAL", ids)).footer).toBeNull();
  });

  it("insert, reorder, move, duplicate and delete keep the footer last and ids unique", () => {
    let doc = emptyDocument("MARKETING", ids);
    const [heading, text] = doc.blocks;
    const spacer = newBlock("spacer", ids);
    doc = insertBlock(doc, spacer, heading.id);
    expect(doc.blocks.map((block) => block.type)).toEqual(["heading", "spacer", "text", "footer"]);
    doc = reorderBody(doc, text.id, heading.id);
    expect(doc.blocks.map((block) => block.type)).toEqual(["text", "heading", "spacer", "footer"]);
    doc = moveBlockBy(doc, spacer.id, -1);
    expect(doc.blocks.map((block) => block.type)).toEqual(["text", "spacer", "heading", "footer"]);
    doc = moveBlockBy(doc, heading.id, 1); // already last before the footer: no change
    expect(doc.blocks.at(-1)?.type).toBe("footer");
    const columns = newBlock("columns", ids);
    doc = insertBlock(doc, columns);
    doc = duplicateInDocument(doc, columns.id, ids);
    const allIds = doc.blocks.flatMap((block) => [block.id, ...(block.type === "columns" ? block.columns.flatMap((col) => col.blocks.map((leaf) => leaf.id)) : [])]);
    expect(new Set(allIds).size).toBe(allIds.length);
    expect(doc.blocks.at(-1)?.type).toBe("footer");
    expect(valid(doc)).toBe(true);
    doc = removeBlock(doc, spacer.id);
    expect(doc.blocks.some((block) => block.id === spacer.id)).toBe(false);
    expect(duplicateInDocument(doc, doc.blocks.at(-1)!.id, ids)).toBe(doc); // the footer is never duplicated
  });

  it("the footer can be added and removed (pinned last)", () => {
    let doc = emptyDocument("TRANSACTIONAL", ids);
    doc = setFooter(doc, true, ids);
    expect(doc.blocks.at(-1)?.type).toBe("footer");
    expect(setFooter(doc, true, ids)).toBe(doc);
    doc = insertBlock(doc, newBlock("divider", ids));
    expect(doc.blocks.at(-1)?.type).toBe("footer");
    doc = setFooter(doc, false);
    expect(doc.blocks.some((block) => block.type === "footer")).toBe(false);
  });
});

describe("rich-text editor mapping", () => {
  it("keeps only allowed nodes, marks and attributes", () => {
    const editorJson = {
      type: "doc",
      content: [
        { type: "paragraph", attrs: { textAlign: "center" }, content: [
          { type: "text", text: "Hi ", marks: [{ type: "bold" }, { type: "bold" }, { type: "code" }, { type: "textStyle", attrs: { color: "red" } }] },
          { type: "variable", attrs: { key: "first_name" } },
          { type: "variable", attrs: { key: "Bad-Key" } },
          { type: "text", text: "link", marks: [{ type: "link", attrs: { href: "https://x.example/?a={{first_name}}", target: "_blank", rel: "noopener", class: NO_TRACK_CLASS } }] },
          { type: "hardBreak" },
          { type: "image", attrs: { src: "https://x" } },
          { type: "text", text: "a\u0000b" },
        ] },
        { type: "heading", attrs: { level: 5 }, content: [{ type: "text", text: "H" }] },
        { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "one" }] }, { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "nested" }] }] }] }] }] },
        { type: "codeBlock", content: [{ type: "text", text: "code" }] },
        { type: "table", content: [] },
      ],
    };
    const doc = editorJsonToRichTextDoc(editorJson);
    expect(richTextDocSchema.safeParse(doc).success).toBe(true);
    expect(doc.content[0]).toEqual({
      type: "paragraph",
      content: [
        { type: "text", text: "Hi ", marks: [{ type: "bold" }] },
        { type: "variable", attrs: { key: "first_name" } },
        { type: "text", text: "link", marks: [{ type: "link", attrs: { href: "https://x.example/?a={{first_name}}", noTrack: true } }] },
        { type: "hardBreak" },
        { type: "text", text: "a b" },
      ],
    });
    expect(doc.content[1]).toEqual({ type: "heading", attrs: { level: 3 }, content: [{ type: "text", text: "H" }] });
    expect(doc.content[2]).toEqual({ type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "one" }] }, { type: "paragraph", content: [{ type: "text", text: "nested" }] }] }] });
    expect(doc.content[3]).toEqual({ type: "paragraph", content: [{ type: "text", text: "code" }] });
    expect(doc.content).toHaveLength(4);
    expect(editorJsonToRichTextDoc(null)).toEqual({ type: "doc", content: [{ type: "paragraph" }] });
  });

  it("round-trips a schema document through the editor format", () => {
    const original = {
      type: "doc" as const,
      content: [
        { type: "paragraph" as const, content: [{ type: "text" as const, text: "x", marks: [{ type: "italic" as const }, { type: "link" as const, attrs: { href: "https://e.example/", noTrack: true } }] }, { type: "variable" as const, attrs: { key: "k" } }] },
        { type: "orderedList" as const, content: [{ type: "listItem" as const, content: [{ type: "paragraph" as const }] }] },
        { type: "heading" as const, attrs: { level: 2 as const } },
      ],
    };
    const editor = richTextDocToEditorJson(original);
    expect(editor.content?.[0].content?.[0].marks?.[1]).toEqual({ type: "link", attrs: { href: "https://e.example/", class: NO_TRACK_CLASS } });
    expect(editorJsonToRichTextDoc(editor)).toEqual(original);
  });
});

describe("builder payloads", () => {
  it("sends only the fields the strict content schema accepts for each editor", () => {
    const blocks = draftFromVersion(null, "blocks");
    expect(Object.keys(contentPayload(blocks)).sort()).toEqual(["description", "designJson", "editorType", "purpose", "subject", "variables"]);
    expect(valid((contentPayload(blocks) as { designJson: BlockDocument }).designJson)).toBe(true);
    const rich = draftFromVersion(null, "rich_text");
    expect(parseRichTextDocument((contentPayload(rich) as { designJson: unknown }).designJson).ok).toBe(true);
    const html = draftFromVersion(null, "custom_html");
    expect(Object.keys(contentPayload(html)).sort()).toEqual(["description", "editorType", "htmlBody", "purpose", "subject", "textBody", "variables"]);
    expect((contentPayload(html) as { htmlBody: string }).htmlBody).toContain("{{system.unsubscribe_url}}");
  });
});

describe("builder components (static render)", () => {
  const actions = { onSelect: vi.fn(), onReorder: vi.fn(), onMove: vi.fn(), onDuplicate: vi.fn(), onDelete: vi.fn(), onAdd: vi.fn(), onToggleFooter: vi.fn() };

  it("canvas: labelled drag handles with keyboard instructions, move/duplicate/delete, pinned footer", () => {
    const doc = emptyDocument("MARKETING", ids);
    const html = render(createElement(BlockCanvas, { doc, selectedId: doc.blocks[0].id, purpose: "MARKETING", actions }));
    expect(html).toContain('aria-label="Reorder Heading (block 1 of 2). Press space to lift, arrow keys to move."');
    expect(html).toContain('aria-label="Move Heading up"');
    expect(html).toContain('aria-label="Move Text down"');
    expect(html).toContain('aria-label="Duplicate Text"');
    expect(html).toContain('aria-label="Delete Heading"');
    expect(html).toContain('aria-label="Email blocks"');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain("Footer (always last)");
    expect(html).toContain("Required for marketing");
    for (const entry of PALETTE) expect(html).toContain(entry.label);
    const transactional = render(createElement(BlockCanvas, { doc: setFooter(doc, false), selectedId: null, purpose: "TRANSACTIONAL", actions }));
    expect(transactional).toContain("Add the compliance footer");
  });

  it("properties: labelled fields and the https-only image rule", () => {
    const image = render(createElement(BlockProperties, { block: { type: "image", id: "i", src: "http://x.example/a.png", alt: "", decorative: false, align: "center" }, onChange: vi.fn(), variables: [], purpose: "MARKETING" }));
    expect(image).toContain("Image address");
    expect(image).toContain("Use an https address you host");
    expect(image).toContain("Describe the image for people who can&#x27;t see it.");
    const button = render(createElement(BlockProperties, { block: { type: "button", id: "b", label: "Go", href: "javascript:alert(1)", backgroundColor: "#1a73e8", textColor: "#ffffff", fullWidth: false, align: "center" }, onChange: vi.fn(), variables: [], purpose: "MARKETING" }));
    expect(button).toContain("Use an https, http, mailto or tel link.");
    expect(button).toContain("Marketing links are tracked by default.");
    const text = render(createElement(BlockProperties, { block: { type: "text", id: "t", content: { type: "doc", content: [{ type: "paragraph" }] }, align: "left" }, onChange: vi.fn(), variables: [{ key: "first_name", source: "lead", fieldId: "lead_name", required: false }], purpose: "MARKETING" }));
    expect(text).toContain('role="toolbar"');
    expect(text).toContain('aria-label="Bold"');
    expect(text).toContain('aria-label="Insert variable"');
    const footer = render(createElement(BlockProperties, { block: newBlock("footer", ids), onChange: vi.fn(), variables: [], purpose: "MARKETING" }));
    expect(footer).toContain("never tracked");
    const columns = render(createElement(BlockProperties, { block: newBlock("columns", ids), onChange: vi.fn(), variables: [], purpose: "MARKETING" }));
    expect(columns).toContain("Column 1");
    expect(columns).toContain("Stack columns on phones");
    const settings = render(createElement(DocumentSettings, { settings: emptyDocument("MARKETING", ids).settings, onChange: vi.fn() }));
    expect(settings).toContain("Preview text (optional)");
  });

  it("preview: sandboxed iframe with srcdoc, checks and the link plan", () => {
    const preview: PreviewResponse = {
      subject: "Hi Asha", text: "Hi", html: "<!DOCTYPE html><html><head></head><body><p>Hi</p></body></html>", htmlAvailable: true,
      links: { purpose: "MARKETING", marketing: true, clickTracking: true, openTracking: true, clickRewrite: "PLAN_ONLY", utm: {}, linkCount: 2, trackedLinkCount: 1, links: [
        { id: "link-1", kind: "web", label: "Go", href: "https://e.example", finalHref: "https://e.example", track: true, decision: "TRACKED", utmAdded: [] },
        { id: "link-2", kind: "unsubscribe", label: "Unsubscribe", href: "{{system.unsubscribe_url}}", finalHref: "{{system.unsubscribe_url}}", track: false, decision: "SYSTEM_LINK", utmAdded: [] },
      ] },
      checks: { issues: [{ code: "IMAGE_ALT_MISSING", severity: "error", location: "img[1]", message: "Every image needs a description." }], stats: { htmlBytes: 2048, textBytes: 2, linkCount: 2, imageCount: 1, headingCount: 0 } },
      masked: ["salary"], defaulted: [], missing: ["code"], note: null,
    };
    const html = render(createElement(EmailPreview, { preview, loading: false, loadImages: false, onLoadImagesChange: vi.fn() }));
    expect(html).toMatch(/<iframe[^>]*sandbox=""/);
    expect(html).toMatch(/<iframe[^>]*srcdoc="&lt;!DOCTYPE html&gt;/i); // attribute names are case-insensitive
    expect(html).not.toMatch(/allow-scripts|allow-same-origin/);
    expect(html).toContain("Desktop");
    expect(html).toContain("Mobile");
    expect(html).toContain("Must fix: Every image needs a description.");
    expect(html).toContain("Links (1 of 2 tracked)");
    expect(html).toContain("not tracked (system link)");
    expect(html).toContain("Hidden from you, shown as •••: salary");
    expect(html).toContain("Required but empty (a send would fail): code");
  });

  it("builder and list render", () => {
    const builder = render(createElement(TemplateBuilder, { initial: null, newEditorType: "blocks" }));
    expect(builder).toContain('data-testid="template-builder"');
    expect(builder).toContain("New template");
    expect(builder).toContain('data-testid="block-canvas"');
    const version: TemplateVersionView = { id: "tpl_1", channel: "EMAIL", name: "Welcome", locale: "en", version: 2, approvalStatus: "APPROVED", isActive: true, editorType: "custom_html", purpose: "MARKETING", subject: "Hi", designJson: null, textBody: "Hi", htmlBody: "<p>Hi</p>", variables: [], folderId: null, description: null, contentHash: "a".repeat(64), sanitizerVersion: "x", editable: false, sendBlockers: [], updatedAt: null };
    const frozen = render(createElement(TemplateBuilder, { initial: version }));
    expect(frozen).toContain("This version is frozen; saving creates a new version.");
    expect(frozen).toContain("Save as new version");
    const list = render(createElement(TemplateList, { templates: [version, { ...version, id: "tpl_2", name: "Old", editorType: "plain", sendBlockers: ["TEMPLATE_PURPOSE_REQUIRED"] }] }));
    expect(list).toContain('href="/dashboard/communications/templates/tpl_1"');
    expect(list).toContain("Custom HTML");
    expect(list).toContain("template purpose required");
    expect(list).not.toContain("email-templates/tpl_2");
  });
});
