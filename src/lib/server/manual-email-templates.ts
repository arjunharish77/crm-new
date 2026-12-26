import { query, queryOne } from "@/lib/db/query";
import { mergedVariableFields } from "@/lib/server/merged-fields";
import { withTransaction } from "@/lib/db/transaction";
import { parseRichTextDocument, type RichTextDoc } from "@/lib/communication-templates/block-document";
import { EMPTY_COMPOSER_DOC, fillDocVariables, plainTextToRichTextDoc, rewriteDocText } from "@/lib/communication-templates/composer-doc";
import { templateVersionSendBlockers } from "@/lib/communication-templates/content";
import {
  isSystemPlaceholder,
  renderTemplateVariables,
  templateVariableListSchema,
  type TemplateVariable,
  type VariableValue,
} from "@/lib/communication-templates/variables";
import { buildTemplatePreview, templateHtmlForDelivery } from "@/lib/communication-html/template-pipeline";
import { templateVariableValuesForRecord, type SendIntentUser } from "@/lib/server/comm-send-intent";

// Record email composer (piece 2, 2026-12-16): the templates a person may pick for a one-to-one email,
// and a picked template rendered for one record.
//
// Owner rulings: one-to-one only, never MARKETING. Simple templates (plain text, rich text) load
// Subject + Body into the editor with the record's values filled in by the SERVER (the person's record
// scope and field permissions, exactly as a send resolves them) and stay editable; what is sent is the
// edited content (ad-hoc, category BUSINESS_COMMUNICATION). Designed templates (blocks, custom HTML) are
// shown as a read-only preview and sent exactly as designed, by templateId, through the send intent.
//
// Which templates are offered (composerTemplateKind):
//   - EMAIL, active, purpose BUSINESS_COMMUNICATION or TRANSACTIONAL (MARKETING and purpose-less rows
//     never), with no send blocker under the workspace's approval policy (templateVersionSendBlockers:
//     approval required -> APPROVED only; REJECTED never; HTML rendered / sanitized);
//   - a designed template only when its purpose is BUSINESS_COMMUNICATION (the composer always sends
//     that category and the intent refuses a template whose purpose differs) and only on the
//     Communications route (the legacy connector sends plain text and refuses designed templates);
//   - the newest such version per template name + locale.

export type ComposerRoute = "COMM_SERVICE" | "LEGACY";
export type ComposerTemplateKind = "EDITABLE" | "DESIGNED";

export type ComposerTemplateRow = {
  id: string;
  name: string;
  locale: string | null;
  version: number | string | null;
  channel: string | null;
  isActive: boolean | null;
  purpose: string | null;
  editorType: string | null;
  approvalStatus: string | null;
  subject: string | null;
  body: string | null;
  textBody: string | null;
  htmlBody: string | null;
  designJson: unknown;
  sanitizerVersion: string | null;
  variableSchema: unknown;
  tokenDefaults: unknown;
};

export type ComposerTemplateOption = { id: string; name: string; locale: string | null; purpose: string; kind: ComposerTemplateKind; subject: string | null };

const COMPOSER_PURPOSES = new Set(["BUSINESS_COMMUNICATION", "TRANSACTIONAL"]);
const EDITABLE_TYPES = new Set(["plain", "rich_text"]);
const DESIGNED_TYPES = new Set(["blocks", "custom_html"]);

/** Pure: whether (and how) the composer may use this template version on this route; null = not offered. */
export function composerTemplateKind(row: ComposerTemplateRow, options: { approvalRequired: boolean; route: ComposerRoute }): ComposerTemplateKind | null {
  if (row.channel !== "EMAIL" || row.isActive === false) return null;
  if (!row.purpose || !COMPOSER_PURPOSES.has(row.purpose)) return null;
  const blockers = templateVersionSendBlockers(
    { editorType: row.editorType, purpose: row.purpose, approvalStatus: row.approvalStatus, htmlBody: row.htmlBody, sanitizerVersion: row.sanitizerVersion, designJson: row.designJson, isActive: row.isActive, channel: row.channel },
    { approvalRequired: options.approvalRequired },
  );
  if (blockers.length) return null;
  const editorType = row.editorType ?? "plain";
  if (EDITABLE_TYPES.has(editorType)) {
    // A rich-text template is edited from its stored design.
    if (editorType === "rich_text" && !parseRichTextDocument(row.designJson).ok) return null;
    return "EDITABLE";
  }
  if (DESIGNED_TYPES.has(editorType) && row.purpose === "BUSINESS_COMMUNICATION" && options.route === "COMM_SERVICE") return "DESIGNED";
  return null;
}

/** Pure: the offered templates, newest usable version per name + locale, sorted by name. */
export function composerTemplateOptions(rows: readonly ComposerTemplateRow[], options: { approvalRequired: boolean; route: ComposerRoute }): ComposerTemplateOption[] {
  const newest = new Map<string, { row: ComposerTemplateRow; kind: ComposerTemplateKind }>();
  for (const row of rows) {
    const kind = composerTemplateKind(row, options);
    if (!kind) continue;
    const key = `${row.name.toLowerCase()}\u0000${row.locale ?? ""}`;
    const current = newest.get(key);
    if (!current || Number(row.version ?? 0) > Number(current.row.version ?? 0)) newest.set(key, { row, kind });
  }
  return [...newest.values()]
    .map(({ row, kind }) => ({ id: row.id, name: row.name, locale: row.locale, purpose: row.purpose as string, kind, subject: row.subject }))
    .sort((a, b) => a.name.localeCompare(b.name) || String(a.locale ?? "").localeCompare(String(b.locale ?? "")));
}

const TEMPLATE_COLUMNS = `id, name, locale, version, channel, "isActive", purpose, "editorType", "approvalStatus", subject, body, "textBody", "htmlBody",
  "designJson", "sanitizerVersion", "variableSchema", "tokenDefaults"`;

export async function templateApprovalRequired(tenantId: string): Promise<boolean> {
  const row = await queryOne<{ requireTemplateApproval: boolean | null }>(`select "requireTemplateApproval" from "MessagingSettings" where "tenantId" = $1`, [tenantId]);
  return row?.requireTemplateApproval === true;
}

export async function listComposerTemplates(tenantId: string, route: ComposerRoute): Promise<ComposerTemplateOption[]> {
  const [rows, approvalRequired] = await Promise.all([
    query<ComposerTemplateRow>(
      `select ${TEMPLATE_COLUMNS} from "CommunicationTemplate"
        where "tenantId" = $1 and channel = 'EMAIL' and "isActive" = true and purpose in ('BUSINESS_COMMUNICATION', 'TRANSACTIONAL')
        order by lower(name) asc, version desc limit 500`,
      [tenantId],
    ),
    templateApprovalRequired(tenantId),
  ]);
  return composerTemplateOptions(rows, { approvalRequired, route });
}

/** One template of THIS workspace (another workspace's id reads as not found), with its kind on this route. */
export async function loadComposerTemplate(tenantId: string, templateId: string, route: ComposerRoute): Promise<{ row: ComposerTemplateRow; kind: ComposerTemplateKind | null } | null> {
  const row = await queryOne<ComposerTemplateRow>(`select ${TEMPLATE_COLUMNS} from "CommunicationTemplate" where "tenantId" = $1 and id = $2`, [tenantId, templateId]);
  if (!row || row.channel !== "EMAIL") return null;
  return { row, kind: composerTemplateKind(row, { approvalRequired: await templateApprovalRequired(tenantId), route }) };
}

// ---------------------------------------------------------------------------------------------
// Filling a simple template for the editor
// ---------------------------------------------------------------------------------------------
const TOKEN = /\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

export type FilledTemplate = { subject: string; body: RichTextDoc; unfilled: string[] };

/**
 * Pure: a simple template's text with every {{key}} replaced by the record's value (or the declared
 * default; a field the person can't read, or an empty one without a default, becomes empty and is
 * reported in `unfilled`). Compliance placeholders become empty (never in a one-to-one email). Legacy
 * templates without a variable schema fill their tokens from the template's token defaults, as the
 * legacy send path does. {{snippet:key}} is left for the send to expand.
 */
export function fillTemplateTokens(text: string, input: { variables: readonly TemplateVariable[]; values: Readonly<Record<string, VariableValue>>; legacyDefaults: Readonly<Record<string, unknown>> }, unfilled: Set<string>): string {
  const byKey = new Map(input.variables.map((variable) => [variable.key, variable]));
  return String(text ?? "").replace(TOKEN, (_match, key: string) => {
    if (isSystemPlaceholder(key)) return "";
    const variable = byKey.get(key);
    let resolved = "";
    if (variable) {
      const value = input.values[key];
      if (value?.state === "value") resolved = String(value.value);
      if (!resolved.trim() && variable.default) resolved = variable.default;
      if (!resolved.trim()) unfilled.add(variable.label ?? key);
    } else {
      const fallback = input.legacyDefaults[key];
      resolved = fallback === undefined || fallback === null ? "" : String(fallback);
      if (!resolved.trim()) unfilled.add(key);
    }
    return resolved.replace(CONTROL, " ").trim();
  });
}

/** The record's values for a simple template, then its subject and body filled in for the editor. */
export async function fillComposerTemplate(
  user: SendIntentUser & { tenantId: string },
  record: { entityType: "LEAD" | "OPPORTUNITY"; entityId: string },
  row: ComposerTemplateRow,
): Promise<FilledTemplate> {
  const parsedVariables = templateVariableListSchema.safeParse(row.variableSchema ?? []);
  const variables = parsedVariables.success ? parsedVariables.data : [];
  const values = await withTransaction({ id: user.id, tenantId: user.tenantId }, (tx) =>
    templateVariableValuesForRecord(tx, user.tenantId, record, { kind: "USER", user }, variables));
  const legacyDefaults = variables.length === 0 && row.tokenDefaults && typeof row.tokenDefaults === "object" ? (row.tokenDefaults as Record<string, unknown>) : {};
  const unfilled = new Set<string>();
  const fill = (text: string) => fillTemplateTokens(text, { variables, values, legacyDefaults }, unfilled);
  const subject = fill(row.subject ?? "").replace(/\s+/g, " ").trim();
  let body: RichTextDoc;
  if ((row.editorType ?? "plain") === "rich_text") {
    const parsed = parseRichTextDocument(row.designJson);
    const doc = parsed.ok ? parsed.value.doc : EMPTY_COMPOSER_DOC;
    const chips = fillDocVariables(doc, (key) => fill(`{{${key}}}`));
    body = await rewriteDocText(chips, async (text) => fill(text));
  } else {
    body = plainTextToRichTextDoc(fill(row.textBody ?? row.body ?? ""));
  }
  return { subject, body, unfilled: [...unfilled].sort() };
}

/**
 * Which record fields a simple template's text was filled from for this person (merged-fields.ts): its
 * declared variables, without the ones they can't read (those are never filled in). Null when the
 * template isn't this workspace's.
 */
export async function composerTemplateFields(user: SendIntentUser & { tenantId: string }, record: { entityType: "LEAD" | "OPPORTUNITY"; entityId: string }, templateId: string): Promise<string[] | null> {
  const row = await queryOne<{ variableSchema: unknown }>(`select "variableSchema" from "CommunicationTemplate" where "tenantId" = $1 and id = $2 and channel = 'EMAIL'`, [user.tenantId, templateId]);
  if (!row) return null;
  const parsed = templateVariableListSchema.safeParse(row.variableSchema ?? []);
  if (!parsed.success || !parsed.data.length) return [];
  const values = await withTransaction({ id: user.id, tenantId: user.tenantId }, (tx) =>
    templateVariableValuesForRecord(tx, user.tenantId, record, { kind: "USER", user }, parsed.data));
  return mergedVariableFields(parsed.data, [parsed.data.map((variable) => `{{${variable.key}}}`).join(" ")], record.entityType, values);
}

/** A designed template's read-only preview for one record (fields the person can't read show as •••). */
export async function previewDesignedTemplate(
  user: SendIntentUser & { tenantId: string },
  record: { entityType: "LEAD" | "OPPORTUNITY"; entityId: string },
  row: ComposerTemplateRow,
): Promise<{ subject: string; previewHtml: string | null; masked: string[]; missing: string[] }> {
  const parsedVariables = templateVariableListSchema.safeParse(row.variableSchema ?? []);
  const variables = parsedVariables.success ? parsedVariables.data : [];
  const values = await withTransaction({ id: user.id, tenantId: user.tenantId }, (tx) =>
    templateVariableValuesForRecord(tx, user.tenantId, record, { kind: "USER", user }, variables));
  const subject = renderTemplateVariables(row.subject ?? "", { variables, values, mode: "preview", context: "header" });
  const html = templateHtmlForDelivery({ editorType: row.editorType, htmlBody: row.htmlBody, textBody: row.textBody, locale: row.locale });
  if (!html) return { subject: subject.output, previewHtml: null, masked: subject.masked, missing: subject.missing };
  const preview = buildTemplatePreview({ templateHtml: html, purpose: row.purpose, variables, values, loadImages: false });
  return {
    subject: subject.output,
    previewHtml: preview.html,
    masked: [...new Set([...subject.masked, ...preview.masked])].sort(),
    missing: [...new Set([...subject.missing, ...preview.missing])].sort(),
  };
}
