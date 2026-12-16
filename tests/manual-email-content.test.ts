import { describe, expect, it } from "vitest";
import type { RichTextDoc } from "@/lib/communication-templates/block-document";
import {
  EMPTY_COMPOSER_DOC,
  docVariableKeys,
  fillDocVariables,
  isComposerDocEmpty,
  plainTextToRichTextDoc,
  rewriteDocText,
} from "@/lib/communication-templates/composer-doc";
import { ComposerContentError, cleanComposerSubject, composeEmail, composerPreviewDocument, parseComposerDoc, renderComposerBody } from "@/lib/communication-html/composer-email";
import { composerTemplateKind, composerTemplateOptions, fillTemplateTokens, type ComposerTemplateRow } from "@/lib/server/manual-email-templates";
import { createSendIntent, renderSendIntentContent, SendIntentError } from "@/lib/server/comm-send-intent";
import { templateHtmlForDelivery } from "@/lib/communication-html/template-pipeline";

// Record email composer (piece 2): the server-side content pipeline (document -> escaped HTML -> shared
// sanitizer -> plain-text alternative), the template filter (one-to-one only, never marketing) and the
// server-side variable filling for simple templates.

const doc = (content: RichTextDoc["content"]): RichTextDoc => ({ type: "doc", content });
const codeOf = (fn: () => unknown) => {
  try {
    fn();
    return "OK";
  } catch (error) {
    return error instanceof ComposerContentError ? error.code : `other:${String(error)}`;
  }
};

const rich = doc([
  { type: "paragraph", content: [{ type: "text", text: "Hello " }, { type: "text", text: "Asha", marks: [{ type: "bold" }] }, { type: "text", text: "," }] },
  { type: "paragraph", content: [{ type: "text", text: "Line one" }, { type: "hardBreak" }, { type: "text", text: "line two", marks: [{ type: "italic" }] }] },
  { type: "bulletList", content: [
    { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "Fees" }] }] },
    { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "Dates" }] }] },
  ] },
  { type: "paragraph", content: [{ type: "text", text: "the brochure", marks: [{ type: "link", attrs: { href: "https://example.org/brochure" } }] }] },
]);

describe("composer body: sanitized HTML and its plain-text alternative", () => {
  it("bold, italic, line breaks, lists and links become sanitized HTML, and text is derived from it", () => {
    const out = composeEmail({ subject: "  Your visit  ", doc: rich });
    expect(out.subject).toBe("Your visit");
    expect(out.html).toContain("<strong>Asha</strong>");
    expect(out.html).toContain("<em>line two</em>");
    expect(out.html).toMatch(/Line one<br \/>/);
    expect(out.html).toMatch(/<ul[^>]*><li[^>]*>Fees<\/li><li[^>]*>Dates<\/li><\/ul>/);
    expect(out.html).toMatch(/<a href="https:\/\/example\.org\/brochure"[^>]*>the brochure<\/a>/);
    expect(out.text).toContain("Hello Asha,");
    expect(out.text).toContain("Line one\nline two");
    expect(out.text).toContain("- Fees\n- Dates");
    expect(out.text).toContain("the brochure (https://example.org/brochure)");
    expect(out.text).not.toMatch(/<[a-z]/i);
  });

  it("text that looks like HTML is escaped, never markup (no script, no handler)", () => {
    const out = renderComposerBody(doc([{ type: "paragraph", content: [{ type: "text", text: "<script>alert(1)</script><img src=x onerror=alert(1)>" }] }]));
    expect(out.html).not.toMatch(/<script|<img/i);
    expect(out.html).not.toMatch(/<[^>]*\sonerror=/i);
    expect(out.html).toContain("&lt;script&gt;");
    expect(out.text).toContain("<script>alert(1)</script>");
  });

  it("the editor document is validated on the server: dangerous links, unknown nodes and empty bodies are refused", () => {
    const withLink = (href: string) => doc([{ type: "paragraph", content: [{ type: "text", text: "x", marks: [{ type: "link", attrs: { href } }] }] }]);
    expect(codeOf(() => parseComposerDoc(withLink("javascript:alert(1)")))).toBe("BODY_INVALID");
    expect(codeOf(() => parseComposerDoc(withLink("data:text/html,hi")))).toBe("BODY_INVALID");
    expect(codeOf(() => parseComposerDoc({ type: "doc", content: [{ type: "html", html: "<b>x</b>" }] }))).toBe("BODY_INVALID");
    expect(codeOf(() => parseComposerDoc("<p>browser html</p>"))).toBe("BODY_INVALID");
    expect(codeOf(() => parseComposerDoc(EMPTY_COMPOSER_DOC))).toBe("BODY_REQUIRED");
    expect(codeOf(() => parseComposerDoc(rich))).toBe("OK");
  });

  it("no placeholders: variable chips, {{tokens}} and compliance links are refused", () => {
    expect(codeOf(() => parseComposerDoc(doc([{ type: "paragraph", content: [{ type: "variable", attrs: { key: "lead_name" } }] }])))).toBe("PLACEHOLDER_NOT_ALLOWED");
    expect(codeOf(() => renderComposerBody(doc([{ type: "paragraph", content: [{ type: "text", text: "Hi {{lead_name}}" }] }])))).toBe("PLACEHOLDER_NOT_ALLOWED");
    expect(codeOf(() => renderComposerBody(doc([{ type: "paragraph", content: [{ type: "text", text: "stop", marks: [{ type: "link", attrs: { href: "{{system.unsubscribe_url}}" } }] }] }])))).toBe("PLACEHOLDER_NOT_ALLOWED");
    expect(codeOf(() => cleanComposerSubject("Hi {{lead_name}}"))).toBe("PLACEHOLDER_NOT_ALLOWED");
  });

  it("the subject is required, one line, at most 300 characters", () => {
    expect(codeOf(() => cleanComposerSubject(""))).toBe("SUBJECT_REQUIRED");
    expect(codeOf(() => cleanComposerSubject(undefined))).toBe("SUBJECT_REQUIRED");
    expect(codeOf(() => cleanComposerSubject("a\nBcc: x@example.org"))).toBe("SUBJECT_INVALID");
    expect(codeOf(() => cleanComposerSubject("x".repeat(301)))).toBe("SUBJECT_INVALID");
    expect(cleanComposerSubject("x".repeat(300))).toHaveLength(300);
  });

  it("the preview is the document the intent builds, inert (CSP, links without href)", () => {
    const out = composeEmail({ subject: "Hi", doc: rich });
    const preview = composerPreviewDocument(out.html, out.text);
    expect(preview).toContain("Content-Security-Policy");
    expect(preview).toContain("<strong>Asha</strong>");
    expect(preview).not.toContain('href="https://example.org/brochure"');
  });
});

describe("send intent: composer HTML (sanitized again, never from a request)", () => {
  const user = { id: "u1", tenantId: "t1", isTenantAdmin: true, role: { permissions: { modules: { admin: "full" } } }, permissionTemplates: [] };
  const body = { category: "BUSINESS_COMMUNICATION", purposeKey: "business_updates", subject: "Hi", text: "Hello", html: "<p>Hello</p>", recipients: [{ to: "a@example.org" }] };
  const codeOfIntent = (promise: Promise<unknown>) => promise.then(() => "OK", (error: unknown) => (error instanceof SendIntentError ? error.code : `other:${String(error)}`));

  it("the composer option is refused for any caller other than one person's individual send", async () => {
    expect(await codeOfIntent(createSendIntent("WORKFLOW", { kind: "WORKFLOW", tenantId: "t1" }, body, {}, { composerHtml: true }))).toBe("INVALID_REQUEST");
    expect(await codeOfIntent(createSendIntent("API", { kind: "API_KEY", tenantId: "t1", apiKeyId: "k" }, body, {}, { composerHtml: true }))).toBe("INVALID_REQUEST");
    expect(await codeOfIntent(createSendIntent("BULK", { kind: "USER", user }, body, {}, { composerHtml: true }))).toBe("INVALID_REQUEST");
  });

  it("whatever fragment arrives, the intent's custom-HTML shell sanitizes it again before rendering", () => {
    const hostile = '<p onclick="steal()">Hi <a href="javascript:alert(1)">x</a><script>alert(1)</script><img src="http://tracker.example/p.gif"></p>';
    const html = templateHtmlForDelivery({ editorType: "custom_html", htmlBody: hostile, textBody: "Hi x" });
    expect(html).toContain("<!DOCTYPE html>");
    expect(html).not.toMatch(/onclick|javascript:|<script|tracker\.example/i);
    const links = { oneClickUrl: "https://crm.example.test/u/1", preferencePageUrl: "https://crm.example.test/p/1", headers: {} } as never;
    const rendered = renderSendIntentContent({ templateId: null, subject: "Hi", text: "Hi x", html, variables: [], pipeline: true }, {}, links, false, "BUSINESS_COMMUNICATION", null);
    expect(rendered.html).toContain("Hi ");
    expect(rendered.html).not.toMatch(/onclick|javascript:|<script/i);
    // Business email: no footer is appended and no link is rewritten for tracking.
    expect(rendered.footerHtml).toBeNull();
    expect(rendered.text).toBe("Hi x");
  });
});

describe("composer document helpers", () => {
  it("a plain-text template body becomes paragraphs and hard breaks", () => {
    const out = plainTextToRichTextDoc("Dear Asha,\r\n\r\nThanks for visiting.\nSee you soon.\n\n\n");
    expect(out.content).toHaveLength(2);
    expect(out.content[1]).toEqual({ type: "paragraph", content: [{ type: "text", text: "Thanks for visiting." }, { type: "hardBreak" }, { type: "text", text: "See you soon." }] });
    expect(plainTextToRichTextDoc("   ")).toEqual(EMPTY_COMPOSER_DOC);
    expect(isComposerDocEmpty(EMPTY_COMPOSER_DOC)).toBe(true);
    expect(isComposerDocEmpty(out)).toBe(false);
  });

  it("variable chips are filled as plain text; an empty value removes the chip", () => {
    const withChips = doc([{ type: "paragraph", content: [{ type: "text", text: "Hi " }, { type: "variable", attrs: { key: "lead_name" } }, { type: "variable", attrs: { key: "course" } }] }]);
    expect(docVariableKeys(withChips)).toEqual(["lead_name", "course"]);
    const filled = fillDocVariables(withChips, (key) => (key === "lead_name" ? "<b>Asha</b>" : ""));
    expect(docVariableKeys(filled)).toEqual([]);
    expect(filled.content[0]).toEqual({ type: "paragraph", content: [{ type: "text", text: "Hi " }, { type: "text", text: "<b>Asha</b>" }] });
    // Escaped when rendered, never markup.
    expect(renderComposerBody(filled).html).toContain("&lt;b&gt;Asha&lt;/b&gt;");
  });

  it("text rewriting (snippet expansion) keeps marks and turns new lines into hard breaks", async () => {
    const source = doc([{ type: "paragraph", content: [{ type: "text", text: "{{snippet:sign}}", marks: [{ type: "italic" }] }] }]);
    const out = await rewriteDocText(source, async (text) => text.replace("{{snippet:sign}}", "Regards,\nAdmissions"));
    expect(out.content[0]).toEqual({ type: "paragraph", content: [
      { type: "text", text: "Regards,", marks: [{ type: "italic" }] }, { type: "hardBreak" }, { type: "text", text: "Admissions", marks: [{ type: "italic" }] },
    ] });
  });
});

const row = (over: Partial<ComposerTemplateRow> = {}): ComposerTemplateRow => ({
  id: "tpl_1", name: "Follow up", locale: "en", version: 1, channel: "EMAIL", isActive: true, purpose: "BUSINESS_COMMUNICATION", editorType: "plain",
  approvalStatus: "APPROVED", subject: "Hi", body: "Hello", textBody: "Hello", htmlBody: null, designJson: null, sanitizerVersion: null, variableSchema: [], tokenDefaults: {}, ...over,
});
const RICH_DESIGN = { schemaVersion: 1, type: "rich_text", doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Hi" }] }] } };

describe("template filter: one-to-one templates only", () => {
  const comm = { approvalRequired: false, route: "COMM_SERVICE" as const };
  const legacy = { approvalRequired: false, route: "LEGACY" as const };

  it("never MARKETING, never a template without a purpose, never another channel, never archived", () => {
    expect(composerTemplateKind(row({ purpose: "MARKETING" }), comm)).toBeNull();
    expect(composerTemplateKind(row({ purpose: null }), comm)).toBeNull();
    expect(composerTemplateKind(row({ channel: "SMS" }), comm)).toBeNull();
    expect(composerTemplateKind(row({ isActive: false }), comm)).toBeNull();
    expect(composerTemplateKind(row(), comm)).toBe("EDITABLE");
    expect(composerTemplateKind(row({ purpose: "TRANSACTIONAL" }), comm)).toBe("EDITABLE");
  });

  it("follows the workspace approval policy (approved only when required; rejected never)", () => {
    expect(composerTemplateKind(row({ approvalStatus: "DRAFT" }), comm)).toBe("EDITABLE");
    expect(composerTemplateKind(row({ approvalStatus: "DRAFT" }), { ...comm, approvalRequired: true })).toBeNull();
    expect(composerTemplateKind(row({ approvalStatus: "REJECTED" }), comm)).toBeNull();
  });

  it("simple templates are editable on both routes; designed ones only as business email on the Communications route", () => {
    expect(composerTemplateKind(row({ editorType: "rich_text", htmlBody: "<html></html>", designJson: RICH_DESIGN }), legacy)).toBe("EDITABLE");
    expect(composerTemplateKind(row({ editorType: "rich_text", htmlBody: "<html></html>", designJson: { broken: true } }), comm)).toBeNull();
    const designed = row({ editorType: "blocks", htmlBody: "<html></html>", designJson: { schemaVersion: 1, type: "email", blocks: [] } });
    expect(composerTemplateKind(designed, comm)).toBe("DESIGNED");
    expect(composerTemplateKind(designed, legacy)).toBeNull();
    expect(composerTemplateKind({ ...designed, purpose: "TRANSACTIONAL" }, comm)).toBeNull();
    expect(composerTemplateKind(row({ editorType: "custom_html", htmlBody: "<p>x</p>", sanitizerVersion: "email-html-1" }), comm)).toBe("DESIGNED");
    // Not sanitized yet: a send blocker.
    expect(composerTemplateKind(row({ editorType: "custom_html", htmlBody: "<p>x</p>", sanitizerVersion: null }), comm)).toBeNull();
  });

  it("offers the newest usable version per name and locale, sorted by name", () => {
    const options = composerTemplateOptions([
      row({ id: "a1", name: "Welcome", version: 1 }),
      row({ id: "a2", name: "Welcome", version: 3 }),
      row({ id: "a3", name: "Welcome", version: 4, approvalStatus: "REJECTED" }),
      row({ id: "b1", name: "Brochure", version: 2, locale: "hi" }),
      row({ id: "m1", name: "Newsletter", purpose: "MARKETING" }),
    ], comm);
    expect(options.map((option) => option.id)).toEqual(["b1", "a2"]);
    expect(options[1]).toMatchObject({ kind: "EDITABLE", purpose: "BUSINESS_COMMUNICATION" });
  });
});

describe("simple template values, filled on the server", () => {
  const variables = [
    { key: "lead_name", source: "lead" as const, fieldId: "lead_name", required: true, label: "Lead name" },
    { key: "course", source: "lead" as const, fieldId: "lead_course", required: false, default: "our programmes" },
    { key: "phone", source: "lead" as const, fieldId: "lead_phone", required: false },
  ];

  it("record values, then defaults; hidden or empty fields are reported, never shown", () => {
    const unfilled = new Set<string>();
    const out = fillTemplateTokens("Hi {{lead_name}}, about {{ course }} ({{phone}}).", {
      variables,
      values: { lead_name: { state: "value", value: "Asha\nRao" }, course: { state: "empty" }, phone: { state: "hidden" } },
      legacyDefaults: {},
    }, unfilled);
    expect(out).toBe("Hi Asha Rao, about our programmes ().");
    expect([...unfilled]).toEqual(["phone"]);
  });

  it("compliance placeholders are blanked; snippets are left for the send; legacy tokens use the token defaults", () => {
    const unfilled = new Set<string>();
    const out = fillTemplateTokens("{{name}} / {{city}} / {{system.unsubscribe_url}} / {{snippet:sign}}", { variables: [], values: {}, legacyDefaults: { name: "there" } }, unfilled);
    expect(out).toBe("there /  /  / {{snippet:sign}}");
    expect([...unfilled]).toEqual(["city"]);
  });
});
