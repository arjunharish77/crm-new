import { z } from "zod";
import {
  blockDocumentHas,
  blockDocumentSegments,
  blockDocumentToText,
  parseBlockDocument,
  parseRichTextDocument,
  richTextDocumentSegments,
  richTextDocumentToText,
  BLOCK_SCHEMA_VERSION,
  RICH_TEXT_SCHEMA_VERSION,
  type DocumentSegment,
} from "@/lib/communication-templates/block-document";
import { findTemplateField, templateFieldVisible, type FieldAccessMap, type TemplateField } from "@/lib/communication-templates/fields";
import {
  checkTemplateText,
  checkTemplateUrl,
  templateVariableListSchema,
  type TemplateVariable,
  type TokenIssue,
} from "@/lib/communication-templates/variables";

// Communications P3 WP-3B: the content of one template version and its validation. Pure.
//
// Editor types (LEDGER P3-01 Q5):
//   plain        text only (the existing editor; also WhatsApp/SMS). textBody required.
//   rich_text    designJson = RichTextDocument; text part derived; HTML rendered by WP-3C.
//   blocks       designJson = BlockDocument; text part derived; HTML rendered by WP-3C.
//   custom_html  htmlBody + textBody written by an admin; sanitized by WP-3C's pinned sanitizer, so it
//                can't be sent until a sanitizer version is recorded.
// Purpose (spec §9 categories) decides consent; tenant templates are never AUTHENTICATION or SYSTEM.
// MARKETING compliance: a block template must contain the footer block; custom HTML must contain the
// unsubscribe and postal-address placeholders; plain and rich-text templates get the footer appended
// by the send pipeline (P2 WP-H), as plain marketing text does today.

export const TEMPLATE_EDITOR_TYPES = ["blocks", "rich_text", "custom_html", "plain"] as const;
export type TemplateEditorType = (typeof TEMPLATE_EDITOR_TYPES)[number];
export const TEMPLATE_PURPOSES = ["TRANSACTIONAL", "BUSINESS_COMMUNICATION", "MARKETING"] as const;
export type TemplatePurpose = (typeof TEMPLATE_PURPOSES)[number];
export const TEMPLATE_CHANNELS = ["EMAIL", "WHATSAPP", "SMS"] as const;
export type TemplateChannel = (typeof TEMPLATE_CHANNELS)[number];

export const MAX_SUBJECT_LENGTH = 300;
export const MAX_TEXT_BODY_BYTES = 256 * 1024;
export const MAX_HTML_BODY_BYTES = 512 * 1024;

const byteLimit = (max: number) => (value: string) => new TextEncoder().encode(value).length <= max;

// eslint-disable-next-line no-control-regex
const SINGLE_LINE = /^[^\u0000-\u001f\u007f\u2028\u2029]*$/;

export const templateContentSchema = z
  .object({
    editorType: z.enum(TEMPLATE_EDITOR_TYPES),
    purpose: z.enum(TEMPLATE_PURPOSES),
    subject: z.string().trim().max(MAX_SUBJECT_LENGTH).regex(SINGLE_LINE, "SUBJECT_SINGLE_LINE").nullable().optional(),
    designJson: z.unknown().optional(),
    textBody: z.string().refine(byteLimit(MAX_TEXT_BODY_BYTES), "TEXT_TOO_LARGE").nullable().optional(),
    htmlBody: z.string().refine(byteLimit(MAX_HTML_BODY_BYTES), "HTML_TOO_LARGE").nullable().optional(),
    variables: templateVariableListSchema.default([]),
    description: z.string().trim().max(500).regex(SINGLE_LINE).nullable().optional(),
  })
  .strict();
export type TemplateContentInput = z.infer<typeof templateContentSchema>;

const templateName = z.string().trim().min(1).max(120).regex(SINGLE_LINE, "NAME_SINGLE_LINE");
const locale = z.string().regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/);
const recordId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export const createTemplateSchema = templateContentSchema
  .extend({ channel: z.enum(TEMPLATE_CHANNELS).default("EMAIL"), name: templateName, locale: locale.default("en"), folderId: recordId.nullable().optional() })
  .strict();
export type CreateTemplateInput = z.infer<typeof createTemplateSchema>;

/** Edit a DRAFT, unused version in place. `expectedContentHash` stops two editors overwriting each other. */
export const updateDraftSchema = templateContentSchema.extend({ expectedContentHash: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
/** New version of a template family (the only way to change a used, submitted or approved version). */
export const newVersionSchema = templateContentSchema.extend({ basedOnVersionId: recordId.optional() }).strict();
export const folderNameSchema = z.object({ name: templateName.max(80) }).strict();
export const moveFolderSchema = z.object({ folderId: recordId.nullable() }).strict();
export const archiveSchema = z.object({ archived: z.boolean() }).strict();
// TB-22 (21 Dec 2026): rename every version of a template.
export const renameTemplateSchema = z.object({ name: templateName }).strict();
export const cloneSystemSchema = z.object({ name: templateName, locale: locale.optional(), folderId: recordId.nullable().optional() }).strict();
const sampleValuesSchema = z
  .record(z.string().regex(/^[a-z][a-z0-9_]{0,47}$/), z.string().max(500))
  .refine((value) => Object.keys(value).length <= 100, "TOO_MANY_SAMPLE_VALUES");
export const previewSchema = z
  .object({
    /** A lead the viewer may open: its masked values fill the preview. */
    sampleLeadId: recordId.optional(),
    /** Or an opportunity they may open: its own values, with its student's phone and email. */
    sampleOpportunityId: recordId.optional(),
    /** Values typed by the viewer for keys (used where no sample record value exists). */
    sampleValues: sampleValuesSchema.optional(),
    /** WP-3C: load the author's remote (https) images in the sandboxed HTML preview. Off by default. */
    loadImages: z.boolean().optional(),
  })
  .strict();
export type PreviewInput = z.infer<typeof previewSchema>;
/** Preview of unsaved content (the editor's live preview). */
export const previewContentSchema = z
  .object({ content: templateContentSchema, channel: z.enum(TEMPLATE_CHANNELS).default("EMAIL"), sampleLeadId: recordId.optional(), sampleOpportunityId: recordId.optional(), sampleValues: sampleValuesSchema.optional(), loadImages: z.boolean().optional() })
  .strict();
/** WP-3O follow-up: the read-only approved-version read (query string, so text booleans). */
export const approvedReadQuerySchema = z
  .object({ sampleLeadId: recordId.optional(), sampleOpportunityId: recordId.optional(), loadImages: z.enum(["true", "false"]).optional() })
  .strict();
export const listFilterSchema = z
  .object({
    folderId: z.union([recordId, z.literal("none")]).optional(),
    purpose: z.enum(TEMPLATE_PURPOSES).optional(),
    channel: z.enum(TEMPLATE_CHANNELS).optional(),
    editorType: z.enum(TEMPLATE_EDITOR_TYPES).optional(),
    includeArchived: z.enum(["true", "false"]).optional(),
  })
  .strict();

export type ContentIssue = { code: string; location: string; key?: string; message?: string };

export type NormalizedTemplateContent = {
  editorType: TemplateEditorType;
  purpose: TemplatePurpose;
  subject: string | null;
  designJson: unknown | null;
  designSchemaVersion: number | null;
  /** The plain-text part (authored, or derived from the design with tokens left in place). */
  textBody: string;
  /** Authored HTML (custom_html only). Rendered HTML for blocks/rich_text comes from WP-3C. */
  htmlBody: string | null;
  variables: TemplateVariable[];
  description: string | null;
  /** Snippet keys referenced ({{snippet:key}}); the service checks they exist. */
  snippets: string[];
  warnings: ContentIssue[];
};

export type ValidationResult = { ok: true; content: NormalizedTemplateContent } | { ok: false; issues: ContentIssue[] };

type Text = { location: string; value: string; allowSystem: boolean; allowSnippets: boolean; link?: boolean };

/**
 * Validates one version's content against the workspace's field catalogue and the author's field
 * access. Returns the normalized content to store, or every problem found. Never throws for bad input.
 */
export function validateTemplateContent(
  input: TemplateContentInput,
  options: { channel: TemplateChannel; catalogue: readonly TemplateField[]; access: FieldAccessMap },
): ValidationResult {
  const issues: ContentIssue[] = [];
  const warnings: ContentIssue[] = [];
  const { editorType, purpose } = input;
  const subject = input.subject?.trim() ? input.subject.trim() : null;
  const isEmail = options.channel === "EMAIL";

  if (!isEmail && editorType !== "plain") issues.push({ code: "EDITOR_TYPE_EMAIL_ONLY", location: "editorType" });
  if (isEmail && !subject) issues.push({ code: "SUBJECT_REQUIRED", location: "subject" });
  if (editorType !== "custom_html" && input.htmlBody) issues.push({ code: "HTML_NOT_ACCEPTED", location: "htmlBody", message: "HTML is rendered on the server from the design" });
  if ((editorType === "plain" || editorType === "custom_html") && input.designJson !== undefined && input.designJson !== null) {
    issues.push({ code: "DESIGN_NOT_ACCEPTED", location: "designJson" });
  }

  // Variables: each binds to a real field the author may read.
  for (const [index, variable] of input.variables.entries()) {
    const field = findTemplateField(options.catalogue, variable.source, variable.fieldId);
    if (!field) issues.push({ code: "TEMPLATE_VARIABLE_FIELD_UNKNOWN", location: `variables.${index}`, key: variable.key });
    else if (!templateFieldVisible(field, options.access)) issues.push({ code: "TEMPLATE_VARIABLE_FIELD_FORBIDDEN", location: `variables.${index}`, key: variable.key });
  }

  let designJson: unknown | null = null;
  let designSchemaVersion: number | null = null;
  let textBody = "";
  let htmlBody: string | null = null;
  const texts: Text[] = [];
  if (subject) texts.push({ location: "subject", value: subject, allowSystem: false, allowSnippets: true });

  if (editorType === "plain") {
    const body = input.textBody ?? "";
    if (!body.trim()) issues.push({ code: "TEXT_REQUIRED", location: "textBody" });
    textBody = body;
    texts.push({ location: "textBody", value: body, allowSystem: true, allowSnippets: true });
  } else if (editorType === "custom_html") {
    const html = input.htmlBody ?? "";
    const text = input.textBody ?? "";
    if (!html.trim()) issues.push({ code: "HTML_REQUIRED", location: "htmlBody" });
    if (!text.trim()) issues.push({ code: "TEXT_REQUIRED", location: "textBody", message: "Custom HTML needs a plain-text version" });
    htmlBody = html;
    textBody = text;
    texts.push({ location: "htmlBody", value: html, allowSystem: true, allowSnippets: false });
    texts.push({ location: "textBody", value: text, allowSystem: true, allowSnippets: false });
    if (purpose === "MARKETING") {
      for (const placeholder of ["system.unsubscribe_url", "system.postal_address"]) {
        if (!new RegExp(`\\{\\{\\s*${placeholder.replace(".", "\\.")}\\s*\\}\\}`).test(html)) issues.push({ code: "COMPLIANCE_PLACEHOLDER_REQUIRED", location: "htmlBody", key: placeholder });
      }
    }
  } else {
    if (input.textBody) issues.push({ code: "TEXT_DERIVED", location: "textBody", message: "The text part is produced from the design" });
    const parsed = editorType === "blocks" ? parseBlockDocument(input.designJson) : parseRichTextDocument(input.designJson);
    if (!parsed.ok) {
      for (const issue of parsed.issues) issues.push({ code: "DESIGN_INVALID", location: `designJson${issue.path ? `.${issue.path}` : ""}`, message: issue.message });
    } else {
      designJson = parsed.value;
      let segments: DocumentSegment[];
      if (editorType === "blocks") {
        const doc = parsed.value as Extract<typeof parsed.value, { type: "email" }>;
        designSchemaVersion = BLOCK_SCHEMA_VERSION;
        segments = blockDocumentSegments(doc);
        textBody = blockDocumentToText(doc);
        if (purpose === "MARKETING" && !blockDocumentHas(doc, "footer")) issues.push({ code: "FOOTER_REQUIRED", location: "designJson.blocks" });
        if (blockDocumentHas(doc, "custom_html")) warnings.push({ code: "CUSTOM_HTML_NEEDS_SANITIZER", location: "designJson" });
      } else {
        const doc = parsed.value as Extract<typeof parsed.value, { type: "rich_text" }>;
        designSchemaVersion = RICH_TEXT_SCHEMA_VERSION;
        segments = richTextDocumentSegments(doc);
        textBody = richTextDocumentToText(doc);
      }
      for (const segment of segments) {
        texts.push({
          location: `designJson.${segment.location}`,
          value: segment.value,
          allowSystem: segment.allowSystem,
          allowSnippets: false,
          link: segment.kind === "link",
        });
      }
    }
  }

  // Every token: syntax, declared, placeholders only where allowed, links only in safe positions.
  const declared = new Set(input.variables.map((variable) => variable.key));
  const used = new Set<string>();
  const snippets = new Set<string>();
  for (const text of texts) {
    const result = checkTemplateText(text.value, { location: text.location, declared, allowSystem: text.allowSystem, allowSnippets: text.allowSnippets });
    issues.push(...result.issues.map((issue: TokenIssue) => ({ code: issue.code, location: issue.location, ...(issue.key ? { key: issue.key } : {}) })));
    result.used.forEach((key) => used.add(key));
    result.snippets.forEach((key) => snippets.add(key));
    if (text.link) {
      const check = checkTemplateUrl(text.value);
      if (!check.ok) issues.push({ code: check.code, location: text.location });
      else if (check.warning) warnings.push({ code: check.warning, location: text.location });
    }
  }
  for (const variable of input.variables) if (!used.has(variable.key)) warnings.push({ code: "TEMPLATE_VARIABLE_UNUSED", location: "variables", key: variable.key });

  if (issues.length) return { ok: false, issues: dedupe(issues) };
  return {
    ok: true,
    content: {
      editorType,
      purpose,
      subject,
      designJson,
      designSchemaVersion,
      textBody,
      htmlBody,
      variables: input.variables,
      description: input.description?.trim() ? input.description.trim() : null,
      snippets: [...snippets],
      warnings: dedupe(warnings),
    },
  };
}

function dedupe(list: ContentIssue[]) {
  const seen = new Set<string>();
  return list.filter((issue) => {
    const id = `${issue.code}|${issue.location}|${issue.key ?? ""}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

export type SendBlockerRow = {
  editorType: string | null;
  purpose: string | null;
  approvalStatus: string | null;
  htmlBody: string | null;
  sanitizerVersion: string | null;
  designJson: unknown | null;
  isActive: boolean | null;
  channel: string | null;
};

/**
 * Why a stored version can't be sent yet (empty = nothing in the template blocks it; approval policy,
 * consent, sender and every other control still apply at send time). For WP-J/WP-3A to call.
 */
export function templateVersionSendBlockers(row: SendBlockerRow, options: { approvalRequired: boolean }): string[] {
  const blockers: string[] = [];
  if (row.isActive === false) blockers.push("TEMPLATE_ARCHIVED");
  if (!row.purpose) blockers.push("TEMPLATE_PURPOSE_REQUIRED");
  if (options.approvalRequired && row.approvalStatus !== "APPROVED") blockers.push("TEMPLATE_NOT_APPROVED");
  if (row.approvalStatus === "REJECTED") blockers.push("TEMPLATE_REJECTED");
  const editorType = row.editorType ?? "plain";
  if ((editorType === "blocks" || editorType === "rich_text") && !row.htmlBody) blockers.push("TEMPLATE_HTML_NOT_RENDERED");
  if (editorType === "custom_html" && !row.sanitizerVersion) blockers.push("TEMPLATE_HTML_NOT_SANITIZED");
  if (editorType === "blocks" && !row.sanitizerVersion && row.designJson) {
    const parsed = parseBlockDocument(row.designJson);
    if (parsed.ok && blockDocumentHas(parsed.value, "custom_html")) blockers.push("TEMPLATE_HTML_NOT_SANITIZED");
  }
  return blockers;
}
