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
// UI audit Batch C: the builder uses the unsaved-changes guard, the app dialogs and the signed-in user.
const { guardCalls } = vi.hoisted(() => ({ guardCalls: [] as Array<[boolean, string | undefined]> }));
vi.mock("@/hooks/use-unsaved-changes-guard", () => ({ useUnsavedChangesGuard: (dirty: boolean, what?: string) => { guardCalls.push([dirty, what]); } }));
vi.mock("@/components/common/dialogs-provider", () => ({ useConfirm: () => vi.fn(async () => true), useAskText: () => vi.fn(async () => null) }));
vi.mock("@/providers/auth-provider", () => ({ useAuth: () => ({ user: { id: "user_me", email: "me@example.test", tenantId: "t1" } }) }));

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
    expect(html).toContain("never tracked: unsubscribe and preference links");
    expect(html).not.toContain("system link");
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
    expect(list).toContain("Choose a purpose"); // TB-04: blockers in words, not lowercased codes
    expect(list).not.toContain("template purpose required");
    expect(list).toContain("Plain text · edit in Settings"); // TL-02
    expect(list).toContain('href="/dashboard/settings/messaging/email?section=own-server"');
    expect(list).not.toContain("email-templates/tpl_2");
  });
});

// ---------------------------------------------------------------------------------------------
// UI audit Batch C (2026-12-16): the template builder items.
// ---------------------------------------------------------------------------------------------
import { apiFetch } from "@/lib/api";
import { validateTemplateContent } from "@/lib/communication-templates/content";
import { STANDARD_TEMPLATE_FIELDS } from "@/lib/communication-templates/fields";
import { extractTemplateTokens, isSystemPlaceholder } from "@/lib/communication-templates/variables";
import { restoreBlock } from "@/components/communications/templates/builder/block-model";
import { DEFAULT_CUSTOM_HTML } from "@/components/communications/templates/builder/draft";
import { ensureVariable, insertAtCaret, variableKeyFor } from "@/components/communications/templates/builder/variable-insert";
import { blockIdsWithIssues, blockerSummary, describeIssue, issuesToShow, linkDecisionText } from "@/components/communications/templates/builder/issue-copy";
import { approvalOptions, changeTemplateApproval } from "@/components/communications/templates/builder/approval";
import { deletionOf } from "@/components/communications/templates/builder/template-builder";
import { previewScale } from "@/components/communications/templates/builder/email-preview";
import { filterTemplates } from "@/components/communications/templates/builder/template-list";
import { issueText, type FieldOption } from "@/components/communications/templates/builder/types";

const catalogue = STANDARD_TEMPLATE_FIELDS;
const access = { leads: {}, opportunities: {} };
const validate = (payload: unknown) => validateTemplateContent(payload as never, { channel: "EMAIL", catalogue, access });
const leadName: FieldOption = { source: "lead", fieldId: "lead_name", label: "Lead name", type: "TEXT", custom: false };
const ownerName: FieldOption = { source: "owner", fieldId: "owner_name", label: "Record owner name", type: "TEXT", custom: false };
const draftVersion: TemplateVersionView = { id: "tpl_d", channel: "EMAIL", name: "Draft", locale: "en", version: 1, approvalStatus: "DRAFT", isActive: true, editorType: "blocks", purpose: "MARKETING", subject: "Hi", designJson: null, textBody: "", htmlBody: null, variables: [], folderId: null, description: null, contentHash: "b".repeat(64), sanitizerVersion: null, editable: true, sendBlockers: ["TEMPLATE_HTML_NOT_RENDERED"], updatedAt: "2026-12-10T10:00:00.000Z", createdBy: "user_me" };

describe("Batch C: no undeclared variable in a new template (TB-01, TB-02)", () => {
  it("every new draft validates as the server would, with no variable to declare", () => {
    for (const kind of ["blocks", "rich_text", "custom_html"] as const) {
      const draft = { ...draftFromVersion(null, kind), subject: "Hello" };
      const result = validate(contentPayload(draft));
      expect(result.ok, `${kind}: ${JSON.stringify(result.ok ? [] : result.issues)}`).toBe(true);
    }
    const html = draftFromVersion(null, "custom_html");
    expect(html.htmlBody).toBe(DEFAULT_CUSTOM_HTML);
    for (const text of [html.htmlBody, html.textBody]) expect(extractTemplateTokens(text).keys.every(isSystemPlaceholder)).toBe(true);
    expect(html.htmlBody).not.toContain("first_name");
  });

  it("the heading hint doesn't invite an undeclared variable", () => {
    const heading = render(createElement(BlockProperties, { block: newBlock("heading", ids), onChange: vi.fn(), variables: [], purpose: "MARKETING" }));
    expect(heading).not.toContain("first_name");
    expect(heading).toContain("add a field");
  });
});

describe("Batch C: Insert field declares the variable (TB-20)", () => {
  it("adds a variable bound to the field, reuses it the second time and keeps keys unique", () => {
    const first = ensureVariable([], leadName);
    expect(first).toMatchObject({ key: "lead_name", added: true });
    expect(first.variables).toEqual([{ key: "lead_name", source: "lead", fieldId: "lead_name", label: "Lead name", required: false }]);
    const again = ensureVariable(first.variables, leadName);
    expect(again).toMatchObject({ key: "lead_name", added: false });
    expect(again.variables).toHaveLength(1);
    expect(ensureVariable(first.variables, ownerName).key).toBe("record_owner_name");
    expect(variableKeyFor({ label: "Lead name", fieldId: "x" }, ["lead_name", "lead_name_2"])).toBe("lead_name_3");
    expect(variableKeyFor({ label: "123 Kurs ✓", fieldId: "cf_9" }, [])).toBe("kurs");
    expect(variableKeyFor({ label: "", fieldId: "" }, [])).toBe("field");
  });

  it("a subject that uses the inserted field passes the server's validation", () => {
    const { variables, key } = ensureVariable([], leadName);
    const inserted = insertAtCaret("Hello", `{{${key}}}`);
    expect(inserted.value).toBe("Hello {{lead_name}}");
    const draft = { ...draftFromVersion(null, "rich_text"), subject: inserted.value, variables };
    expect(validate(contentPayload(draft)).ok).toBe(true);
    const undeclared = { ...draft, variables: [] };
    const failed = validate(contentPayload(undeclared));
    expect(failed.ok).toBe(false);
    expect(insertAtCaret('<a href="">', "{{system.unsubscribe_url}}", 9, 9, false).value).toBe('<a href="{{system.unsubscribe_url}}">');
  });
});

describe("Batch C: problems in plain words that point at the block (TB-03, TB-21, TB-04, TB-06)", () => {
  const doc = emptyDocument("MARKETING", ids);
  const columns = newBlock("columns", ids);
  const withColumns = insertBlock(doc, columns);

  it("maps codes and data paths to a sentence and a block", () => {
    const unknown = describeIssue({ code: "TEMPLATE_VARIABLE_UNKNOWN", key: "first_name", location: "designJson.blocks.1.content.0" }, { doc });
    expect(unknown.where).toBe("Block 2 (Text)");
    expect(unknown.blockId).toBe(doc.blocks[1].id);
    expect(unknown.text).toContain("{{first_name}} isn't set up");
    expect(unknown.text).not.toMatch(/designJson|TEMPLATE_|blocks\.1/);
    const footer = describeIssue({ code: "TEMPLATE_URL_INVALID", location: "designJson.blocks.2.content.0.link" }, { doc });
    expect(footer).toMatchObject({ where: "Footer", blockId: doc.blocks[2].id });
    const leaf = describeIssue({ code: "DESIGN_INVALID", location: "designJson.blocks.2.columns.0.blocks.0.alt", message: "IMAGE_ALT_REQUIRED" }, { doc: withColumns });
    expect(leaf.where).toMatch(/^Block 3 \(Columns\), column 1(, \w+)?$/);
    expect(leaf.sentence).toBe("Describe the image (alt text), or mark it as decorative.");
    expect(describeIssue({ code: "SUBJECT_REQUIRED", location: "subject" })).toMatchObject({ text: "Subject: Add a subject.", area: "subject", blockId: null });
    expect(describeIssue({ code: "DESIGN_INVALID", location: "designJson.blocks.0.content", message: "Too small: expected array to have >=1 items" }, { doc }).sentence).toBe("Add some text, or delete this block.");
    expect(describeIssue({ code: "COMPLIANCE_PLACEHOLDER_REQUIRED", location: "htmlBody", key: "system.postal_address" }).text).toBe("HTML: Marketing email must show your postal address: add {{system.postal_address}}.");
    expect(describeIssue({ code: "TEMPLATE_VARIABLE_UNUSED", location: "variables", key: "lead_name" }, { variables: [{ key: "lead_name", source: "lead", fieldId: "lead_name", label: "Lead name", required: false }] }).text).toBe("Variables: {{lead_name}} (Lead name) is set up but not used. Remove it under Variables if you don't need it.");
    expect(issueText({ code: "TEMPLATE_VARIABLE_SYNTAX", location: "designJson.blocks.3.content.0.0" })).not.toMatch(/designJson|TEMPLATE_/);
    expect(blockIdsWithIssues([{ code: "X", location: "designJson.blocks.0.content" }, { code: "SUBJECT_REQUIRED", location: "subject" }], doc)).toEqual(new Set([doc.blocks[0].id]));
  });

  it("statuses, blockers and link decisions read as words", () => {
    expect(blockerSummary(["TEMPLATE_NOT_APPROVED", "TEMPLATE_HTML_NOT_RENDERED"], "DRAFT")).toBe("Waiting for approval · Save once to build the email");
    expect(blockerSummary(["TEMPLATE_NOT_APPROVED"], "PENDING_APPROVAL")).toBe("");
    expect(linkDecisionText("AUTHOR_NO_TRACK", false)).toBe("not tracked: you turned tracking off for this link");
  });

  it("a new template's problems wait until a field is left or a save is tried (S1)", () => {
    const subject = describeIssue({ code: "SUBJECT_REQUIRED", location: "subject" });
    const html = describeIssue({ code: "HTML_REQUIRED", location: "htmlBody" });
    expect(issuesToShow([subject, html], { checkAll: false, left: new Set() })).toEqual([]);
    expect(issuesToShow([subject, html], { checkAll: false, left: new Set(["subject"] as const) })).toEqual([subject]);
    expect(issuesToShow([subject, html], { checkAll: true, left: new Set() })).toEqual([subject, html]);
  });

  it("the builder shows no problems before a save is tried (TB-12)", () => {
    const html = render(createElement(TemplateBuilder, { initial: null, newEditorType: "custom_html" }));
    expect(html).not.toContain("first_name");
    expect(html).not.toContain("Fix these before saving");
  });
});

describe("Batch C: approval from the builder uses the existing API (TB-17)", () => {
  it("submit, approve and reject POST the status to /communications/templates/:id/approval, then read the version back", async () => {
    const mocked = vi.mocked(apiFetch);
    for (const [action, status] of [["submit", "PENDING_APPROVAL"], ["approve", "APPROVED"], ["reject", "REJECTED"]] as const) {
      mocked.mockClear();
      mocked.mockResolvedValueOnce({ id: "tpl 1" }).mockResolvedValueOnce({ ...draftVersion, approvalStatus: status });
      const next = await changeTemplateApproval("tpl 1", action);
      expect(mocked).toHaveBeenNthCalledWith(1, "/communications/templates/tpl%201/approval", { method: "POST", body: JSON.stringify({ status }) });
      expect(mocked).toHaveBeenNthCalledWith(2, "/communications/templates/tpl%201");
      expect(next.approvalStatus).toBe(status);
    }
    mocked.mockReset();
    mocked.mockImplementation(() => new Promise(() => undefined));
  });

  it("offers the actions the server allows for the version's status", () => {
    const base = { dirty: false, userId: "user_me", requireApproval: true };
    expect(approvalOptions({ ...base, version: null })).toMatchObject({ actions: [] });
    expect(approvalOptions({ ...base, version: { approvalStatus: "DRAFT", createdBy: "user_me" } }).actions).toEqual(["submit"]);
    expect(approvalOptions({ ...base, dirty: true, version: { approvalStatus: "DRAFT", createdBy: "user_me" } })).toEqual({ actions: [], note: "Save your changes, then submit this version for approval." });
    expect(approvalOptions({ ...base, version: { approvalStatus: "REJECTED", createdBy: "x" } })).toEqual({ actions: [], note: "Rejected, so it can't be sent. Correct it and save (that makes a new version), then submit that one." });
    expect(approvalOptions({ ...base, version: { approvalStatus: "PENDING_APPROVAL", createdBy: "someone_else" } }).actions).toEqual(["approve", "reject"]);
    // The author can't approve their own version while approval is required (server: TEMPLATE_SELF_APPROVAL).
    expect(approvalOptions({ ...base, version: { approvalStatus: "PENDING_APPROVAL", createdBy: "user_me" } }).actions).toEqual(["reject"]);
    expect(approvalOptions({ ...base, requireApproval: false, version: { approvalStatus: "PENDING_APPROVAL", createdBy: "user_me" } }).actions).toEqual(["approve", "reject"]);
    expect(approvalOptions({ ...base, version: { approvalStatus: "APPROVED", createdBy: "x" } }).actions).toEqual([]);
  });

  it("the builder shows the status, the next step and Submit for approval", () => {
    const html = render(createElement(TemplateBuilder, { initial: draftVersion }));
    expect(html).toContain('data-testid="template-approval-bar"');
    expect(html).toContain("Draft");
    expect(html).toContain("Next: submit this version for approval so campaigns can use it.");
    expect(html).toContain("Submit for approval");
    expect(html).toContain("Save once to build the email");
    expect(html).toContain("Versions");
    const fresh = render(createElement(TemplateBuilder, { initial: null, newEditorType: "blocks" }));
    expect(fresh).toContain("Campaigns can use a template only after a version of it is approved.");
    expect(fresh).not.toContain("Submit for approval");
  });
});

describe("Batch C: safety (TB-19, TB-23, TB-26)", () => {
  it("undo puts the last deleted block back where it was", () => {
    const doc = insertBlock(emptyDocument("MARKETING", ids), newBlock("spacer", ids));
    const target = doc.blocks[1];
    const deleted = deletionOf(doc, target.id)!;
    expect(deleted.index).toBe(1);
    const removed = removeBlock(doc, target.id);
    const restored = restoreBlock(removed, deleted.block, deleted.index);
    expect(restored.blocks.map((block) => block.id)).toEqual(doc.blocks.map((block) => block.id));
    expect(restoreBlock(restored, deleted.block, deleted.index)).toBe(restored); // never twice
    const footer = deletionOf(doc, doc.blocks.at(-1)!.id)!;
    const back = restoreBlock(insertBlock(removeBlock(doc, footer.block.id), newBlock("divider", ids)), footer.block, footer.index);
    expect(back.blocks.at(-1)?.type).toBe("footer");
    expect(valid(back)).toBe(true);
    expect(deletionOf(doc, "missing")).toBeNull();
  });

  it("wires the unsaved-changes guard and Ctrl/Cmd+S, and keeps Send test disabled with a reason", () => {
    guardCalls.length = 0;
    const html = render(createElement(TemplateBuilder, { initial: null, newEditorType: "rich_text" }));
    expect(guardCalls).toContainEqual([false, "your template changes"]);
    expect(html).toContain('aria-keyshortcuts="Control+S Meta+S"');
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>.*Send test/);
    expect(html).toContain("Test emails aren&#x27;t available yet");
  });
});

describe("Batch C: layout, preview and list (TB-18, TB-24, TL-01)", () => {
  it("the preview keeps the true width and says how much it is scaled", () => {
    expect(previewScale(null, 680)).toBe(1);
    expect(previewScale(800, 680)).toBe(1);
    expect(previewScale(500, 680)).toBe(0.73);
    expect(previewScale(10, 680)).toBe(0.25);
    const preview: PreviewResponse = { subject: "Hi", text: "Hi", html: "<p>Hi</p>", htmlAvailable: true, links: null, checks: null, masked: ["lead_name"], defaulted: [], missing: [], note: null };
    const html = render(createElement(EmailPreview, { preview, loading: false, loadImages: false, onLoadImagesChange: vi.fn(), variableLabel: (key: string) => (key === "lead_name" ? "Lead name" : key) }));
    expect(html).toContain("Desktop: 680 pixels wide.");
    expect(html).toMatch(/<iframe[^>]*style="width:680px;height:640px/);
    expect(html).toContain("Hidden from you, shown as •••: Lead name");
  });

  it("the builder has Edit / Preview switching below xl and the three panes on xl", () => {
    const html = render(createElement(TemplateBuilder, { initial: null, newEditorType: "blocks" }));
    expect(html).toContain('data-testid="builder-panes"');
    // Blocks on the left, the email in the middle, settings on the right (second UI review, 23 Dec 2026).
    expect(html).toContain("xl:grid-cols-[300px_minmax(0,1fr)_340px]");
    expect(html).toMatch(/xl:order-1[\s\S]*xl:order-3[\s\S]*xl:order-2/);
    expect(html).toMatch(/aria-pressed="true"[^>]*>.*Edit/);
    expect(html).toContain("xl:sticky");
    expect(html).toContain("New blocks go at the end, above the footer.");
  });

  it("search, purpose filter and archived rows", () => {
    const rows: TemplateVersionView[] = [
      { ...draftVersion, id: "a", name: "Welcome", purpose: "MARKETING" },
      { ...draftVersion, id: "b", name: "Receipt", purpose: "TRANSACTIONAL", subject: "Your payment" },
      { ...draftVersion, id: "c", name: "Old offer", purpose: "MARKETING", isActive: false },
    ];
    expect(filterTemplates(rows, { search: "", purpose: "all", showArchived: false }).map((row) => row.id)).toEqual(["a", "b"]);
    expect(filterTemplates(rows, { search: "payment", purpose: "all", showArchived: false }).map((row) => row.id)).toEqual(["b"]);
    expect(filterTemplates(rows, { search: "", purpose: "MARKETING", showArchived: true }).map((row) => row.id)).toEqual(["a", "c"]);
    const list = render(createElement(TemplateList, { templates: rows, actions: { onDuplicate: vi.fn(), onArchive: vi.fn() } }));
    expect(list).toContain('aria-label="Search templates"');
    expect(list).toContain("Updated");
    expect(list).toContain('aria-label="Actions for Welcome"');
    expect(list).toContain("Show archived (1)");
    expect(list).not.toContain("Old offer");
  });
});
