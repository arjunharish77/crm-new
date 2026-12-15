import { describe, expect, it } from "vitest";
import { buildTemplateFieldCatalogue, templateFieldVisible, type FieldAccessMap } from "@/lib/communication-templates/fields";
import { createTemplateSchema, templateContentSchema, templateVersionSendBlockers, updateDraftSchema, validateTemplateContent } from "@/lib/communication-templates/content";

// P3 WP-3B: template content validation (variables on stable field ids, permission-aware, editor
// types, MARKETING compliance) and the send blockers WP-J will check.

const catalogue = buildTemplateFieldCatalogue({
  lead: [
    { id: "fd_city", key: "city", label: "City", type: "TEXT" },
    { id: "fd_salary", key: "salary", label: "Salary", type: "NUMBER" },
    { id: "fd_file", key: "resume", label: "Resume", type: "FILE" },
    { id: "lead_name", key: "shadow", label: "Shadow", type: "TEXT" },
  ],
  opportunity: [],
});
const open: FieldAccessMap = { leads: {}, opportunities: {} };
const salaryHidden: FieldAccessMap = { leads: { salary: "hidden", phone: "readonly" }, opportunities: {} };
const footer = { type: "footer", id: "f" };
const blocks = (extra: unknown[] = [footer]) => ({ schemaVersion: 1, type: "email", blocks: [{ type: "text", id: "t", content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Hi " }, { type: "variable", attrs: { key: "first_name" } }] }] } }, ...extra] });
const firstName = { key: "first_name", source: "lead" as const, fieldId: "lead_name", required: false, default: "there" };

function codes(result: ReturnType<typeof validateTemplateContent>) {
  return result.ok ? [] : result.issues.map((issue) => `${issue.code}${issue.key ? `:${issue.key}` : ""}`);
}
function input(value: Record<string, unknown>) {
  return templateContentSchema.parse({ variables: [], ...value });
}

describe("field catalogue", () => {
  it("lists standard fields by stable id plus printable custom fields by FieldDefinition id", () => {
    const ids = catalogue.map((field) => `${field.source}:${field.fieldId}`);
    expect(ids).toContain("lead:lead_name");
    expect(ids).toContain("lead:fd_city");
    expect(ids).not.toContain("lead:fd_file");
    expect(catalogue.filter((field) => field.fieldId === "lead_name")).toHaveLength(1);
    expect(ids.some((id) => /password|token|reset|invite|otp/i.test(id))).toBe(false);
  });

  it("hidden fields are not visible; readonly ones are", () => {
    const salary = catalogue.find((field) => field.fieldId === "fd_salary")!;
    const phone = catalogue.find((field) => field.fieldId === "lead_phone")!;
    expect(templateFieldVisible(salary, salaryHidden)).toBe(false);
    expect(templateFieldVisible(phone, salaryHidden)).toBe(true);
  });
});

describe("validateTemplateContent", () => {
  it("accepts a valid MARKETING block template and derives the text part", () => {
    const result = validateTemplateContent(input({ editorType: "blocks", purpose: "MARKETING", subject: "Hi {{first_name}}", designJson: blocks(), variables: [firstName] }), { channel: "EMAIL", catalogue, access: open });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.content.designSchemaVersion).toBe(1);
    expect(result.content.textBody).toContain("Hi {{first_name}}");
    expect(result.content.textBody).toContain("{{system.unsubscribe_url}}");
    expect(result.content.htmlBody).toBeNull();
  });

  it("refuses variables bound to unknown fields or fields the author can't read", () => {
    const unknown = validateTemplateContent(input({ editorType: "plain", purpose: "TRANSACTIONAL", subject: "S", textBody: "{{x}}", variables: [{ key: "x", source: "lead", fieldId: "fd_gone" }] }), { channel: "EMAIL", catalogue, access: open });
    expect(codes(unknown)).toContain("TEMPLATE_VARIABLE_FIELD_UNKNOWN:x");
    const forbidden = validateTemplateContent(input({ editorType: "plain", purpose: "TRANSACTIONAL", subject: "S", textBody: "{{pay}}", variables: [{ key: "pay", source: "lead", fieldId: "fd_salary" }] }), { channel: "EMAIL", catalogue, access: salaryHidden });
    expect(codes(forbidden)).toContain("TEMPLATE_VARIABLE_FIELD_FORBIDDEN:pay");
    const wrongSource = validateTemplateContent(input({ editorType: "plain", purpose: "TRANSACTIONAL", subject: "S", textBody: "{{x}}", variables: [{ key: "x", source: "opportunity", fieldId: "lead_name" }] }), { channel: "EMAIL", catalogue, access: open });
    expect(codes(wrongSource)).toContain("TEMPLATE_VARIABLE_FIELD_UNKNOWN:x");
  });

  it("unknown variables anywhere fail validation", () => {
    const result = validateTemplateContent(input({ editorType: "blocks", purpose: "MARKETING", subject: "{{oops}}", designJson: blocks([{ type: "button", id: "b", label: "{{nope}}", href: "https://x.test/?a={{gone}}" }, footer]), variables: [firstName] }), { channel: "EMAIL", catalogue, access: open });
    expect(codes(result)).toEqual(expect.arrayContaining(["TEMPLATE_VARIABLE_UNKNOWN:oops", "TEMPLATE_VARIABLE_UNKNOWN:nope", "TEMPLATE_VARIABLE_UNKNOWN:gone"]));
  });

  it("MARKETING block templates need the footer; others don't", () => {
    const noFooter = blocks([]);
    expect(codes(validateTemplateContent(input({ editorType: "blocks", purpose: "MARKETING", subject: "S", designJson: noFooter, variables: [firstName] }), { channel: "EMAIL", catalogue, access: open }))).toContain("FOOTER_REQUIRED");
    expect(validateTemplateContent(input({ editorType: "blocks", purpose: "TRANSACTIONAL", subject: "S", designJson: noFooter, variables: [firstName] }), { channel: "EMAIL", catalogue, access: open }).ok).toBe(true);
  });

  it("compliance placeholders only in the footer slot, custom HTML and plain text", () => {
    const inHeading = blocks([{ type: "heading", id: "h", level: 1, content: [{ type: "text", text: "{{system.postal_address}}" }] }, footer]);
    expect(codes(validateTemplateContent(input({ editorType: "blocks", purpose: "MARKETING", subject: "S", designJson: inHeading, variables: [firstName] }), { channel: "EMAIL", catalogue, access: open }))).toContain("TEMPLATE_VARIABLE_NOT_ALLOWED:system.postal_address");
    expect(codes(validateTemplateContent(input({ editorType: "plain", purpose: "MARKETING", subject: "{{system.unsubscribe_url}}", textBody: "x" }), { channel: "EMAIL", catalogue, access: open }))).toContain("TEMPLATE_VARIABLE_NOT_ALLOWED:system.unsubscribe_url");
  });

  it("custom HTML: HTML and text parts required; MARKETING needs unsubscribe and address placeholders", () => {
    const missing = validateTemplateContent(input({ editorType: "custom_html", purpose: "MARKETING", subject: "S", htmlBody: "<p>Hi</p>", textBody: "Hi" }), { channel: "EMAIL", catalogue, access: open });
    expect(codes(missing)).toEqual(expect.arrayContaining(["COMPLIANCE_PLACEHOLDER_REQUIRED:system.unsubscribe_url", "COMPLIANCE_PLACEHOLDER_REQUIRED:system.postal_address"]));
    expect(codes(validateTemplateContent(input({ editorType: "custom_html", purpose: "TRANSACTIONAL", subject: "S", htmlBody: "<p>Hi</p>" }), { channel: "EMAIL", catalogue, access: open }))).toContain("TEXT_REQUIRED");
    const ok = validateTemplateContent(input({ editorType: "custom_html", purpose: "MARKETING", subject: "S", htmlBody: '<p>Hi</p><a href="{{system.unsubscribe_url}}">u</a>{{system.postal_address}}', textBody: "Hi" }), { channel: "EMAIL", catalogue, access: open });
    expect(ok.ok).toBe(true);
  });

  it("refuses client HTML for block/rich-text templates, designs for plain, non-plain for WhatsApp/SMS, and a missing subject", () => {
    expect(codes(validateTemplateContent(input({ editorType: "blocks", purpose: "MARKETING", subject: "S", designJson: blocks(), htmlBody: "<p>x</p>", variables: [firstName] }), { channel: "EMAIL", catalogue, access: open }))).toContain("HTML_NOT_ACCEPTED");
    expect(codes(validateTemplateContent(input({ editorType: "plain", purpose: "MARKETING", subject: "S", textBody: "x", designJson: blocks() }), { channel: "EMAIL", catalogue, access: open }))).toContain("DESIGN_NOT_ACCEPTED");
    expect(codes(validateTemplateContent(input({ editorType: "blocks", purpose: "MARKETING", designJson: blocks(), variables: [firstName] }), { channel: "WHATSAPP", catalogue, access: open }))).toContain("EDITOR_TYPE_EMAIL_ONLY");
    expect(codes(validateTemplateContent(input({ editorType: "plain", purpose: "MARKETING", textBody: "x" }), { channel: "EMAIL", catalogue, access: open }))).toContain("SUBJECT_REQUIRED");
    expect(validateTemplateContent(input({ editorType: "plain", purpose: "BUSINESS_COMMUNICATION", textBody: "Hi {{snippet:sig}}" }), { channel: "SMS", catalogue, access: open }).ok).toBe(true);
  });

  it("strict input schemas: unknown fields, AUTHENTICATION/SYSTEM purpose and multi-line subjects are refused", () => {
    expect(templateContentSchema.safeParse({ editorType: "plain", purpose: "MARKETING", textBody: "x", tenantId: "other" }).success).toBe(false);
    expect(templateContentSchema.safeParse({ editorType: "plain", purpose: "AUTHENTICATION", textBody: "x" }).success).toBe(false);
    expect(templateContentSchema.safeParse({ editorType: "plain", purpose: "SYSTEM", textBody: "x" }).success).toBe(false);
    expect(templateContentSchema.safeParse({ editorType: "plain", purpose: "MARKETING", subject: "a\r\nBcc: x", textBody: "x" }).success).toBe(false);
    expect(createTemplateSchema.safeParse({ editorType: "plain", purpose: "MARKETING", textBody: "x", name: "N", contentHash: "a" }).success).toBe(false);
    expect(updateDraftSchema.safeParse({ editorType: "plain", purpose: "MARKETING", textBody: "x" }).success).toBe(false);
  });

  it("warns about unused variables and http links", () => {
    const result = validateTemplateContent(input({ editorType: "blocks", purpose: "TRANSACTIONAL", subject: "S", designJson: blocks([{ type: "button", id: "b", label: "Go", href: "http://x.test" }]), variables: [firstName, { key: "city", source: "lead", fieldId: "fd_city" }] }), { channel: "EMAIL", catalogue, access: open });
    expect(result.ok && result.content.warnings.map((w) => `${w.code}${w.key ? `:${w.key}` : ""}`).sort()).toEqual(["HTTP_LINK", "TEMPLATE_VARIABLE_UNUSED:city"]);
  });
});

describe("templateVersionSendBlockers", () => {
  const base = { editorType: "plain", purpose: "MARKETING", approvalStatus: "APPROVED", htmlBody: null, sanitizerVersion: null, designJson: null, isActive: true, channel: "EMAIL" };
  it("blocks unrendered or unsanitized HTML, unclassified, archived and unapproved versions", () => {
    expect(templateVersionSendBlockers(base, { approvalRequired: true })).toEqual([]);
    expect(templateVersionSendBlockers({ ...base, purpose: null }, { approvalRequired: false })).toEqual(["TEMPLATE_PURPOSE_REQUIRED"]);
    expect(templateVersionSendBlockers({ ...base, approvalStatus: "DRAFT" }, { approvalRequired: true })).toEqual(["TEMPLATE_NOT_APPROVED"]);
    expect(templateVersionSendBlockers({ ...base, approvalStatus: "DRAFT" }, { approvalRequired: false })).toEqual([]);
    expect(templateVersionSendBlockers({ ...base, editorType: "blocks", designJson: blocks() }, { approvalRequired: false })).toEqual(["TEMPLATE_HTML_NOT_RENDERED"]);
    expect(templateVersionSendBlockers({ ...base, editorType: "custom_html", htmlBody: "<p>x</p>" }, { approvalRequired: false })).toEqual(["TEMPLATE_HTML_NOT_SANITIZED"]);
    expect(templateVersionSendBlockers({ ...base, editorType: "blocks", htmlBody: "<p/>", designJson: blocks([{ type: "custom_html", id: "x", html: "<i>", sanitize: "required" }, footer]) }, { approvalRequired: false })).toEqual(["TEMPLATE_HTML_NOT_SANITIZED"]);
    expect(templateVersionSendBlockers({ ...base, isActive: false }, { approvalRequired: false })).toEqual(["TEMPLATE_ARCHIVED"]);
  });
});
