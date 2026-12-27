import { HIDDEN_EMAIL, HIDDEN_NUMBER } from "@/lib/server/contact-text";
import { randomUUID } from "crypto";
import { withTransaction, type TransactionClient } from "@/lib/db/transaction";
import { writeAuditRow } from "@/lib/server/audit-write";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { fieldPermissionMap } from "@/lib/server/field-permissions";
import { listCustomFieldDefinitions } from "@/lib/repositories/custom-field-values-postgres";
import { canUseModule } from "@/lib/module-access";
import { getLeadForTenant, getOpportunityForTenant } from "@/lib/server/crm";
import {
  buildTemplateFieldCatalogue,
  findTemplateField,
  templateFieldVisible,
  type FieldAccessMap,
  type TemplateField,
} from "@/lib/communication-templates/fields";
import {
  templateVersionSendBlockers,
  validateTemplateContent,
  type ContentIssue,
  type CreateTemplateInput,
  type NormalizedTemplateContent,
  type PreviewInput,
  type TemplateChannel,
  type TemplateContentInput,
} from "@/lib/communication-templates/content";
import {
  TemplateVariableError,
  extractTemplateTokens,
  renderTemplateVariables,
  templateVariableListSchema,
  type TemplateVariable,
  type VariableValue,
} from "@/lib/communication-templates/variables";
import { parseBlockDocument, parseRichTextDocument } from "@/lib/communication-templates/block-document";
import {
  buildTemplatePreview,
  prepareTemplateContentForStorage,
  templateHtmlForDelivery,
  type StoredTemplateContent,
} from "@/lib/communication-html/template-pipeline";
import { renderBlockDocument, renderRichTextDocument } from "@/lib/communication-html/render";
import { HtmlScanError } from "@/lib/communication-html/html-scan";
import { campaignRightsFor } from "@/lib/communication-campaigns/state-machine";

// Communications P3 WP-3B (P3_PLAN §6.6; spec §9): the template catalogue service. Extends the
// existing "CommunicationTemplate" versions (migration 0187); the legacy plain-text save in
// communications.ts (upsertCommunicationTemplateForTenant) and its approval flow keep working.
//
// - Tenant Admins only (the existing template rule; partners never). The workspace always comes from
//   the session; every statement runs in withTransaction with app.tenant_id set (restricted runtime
//   pool when ENFORCE_TENANT_RLS=true), and every query also names the workspace explicitly.
// - Variables bind to stable field ids the author may read; a hidden field is never offered, and a
//   saved variable whose field the viewer can't read previews as masked.
// - A DRAFT, unused version can be edited in place (with the content hash as the edit token); any
//   other version is frozen by the database trigger, so changes create a new version.
// - Every write is audited ("AuditLog"), without the template content.
// - Nothing here sends. The test send is a stub until the send pipeline (P2 WP-J) exists.
// - WP-3C: every save of a blocks / rich_text / custom_html version runs the HTML pipeline
//   (src/lib/communication-html/template-pipeline.ts): custom HTML is sanitized, designs are
//   rendered, and htmlBody, textBody and sanitizerVersion are stored with the version. Previews
//   include the sandboxed HTML document.

export type TemplateUser = {
  id: string;
  tenantId: string | null;
  roleId?: string | null;
  isTenantAdmin?: boolean | null;
  isPlatformAdmin?: boolean | null;
  isPartner?: boolean | null;
  isImpersonating?: boolean | null;
  impersonatedBy?: string | null;
  role?: { permissions?: unknown } | string | null;
  permissionTemplates?: Array<{ permissions?: unknown }> | null;
};

export const TEMPLATE_ERROR_STATUS = {
  TENANT_CONTEXT_REQUIRED: 400,
  FORBIDDEN: 403,
  INVALID_INPUT: 400,
  TEMPLATE_CONTENT_INVALID: 422,
  TEMPLATE_NOT_FOUND: 404,
  TEMPLATE_NAME_TAKEN: 409,
  TEMPLATE_VERSION_IMMUTABLE: 409,
  TEMPLATE_VERSION_CHANGED: 409,
  TEMPLATE_VARIABLE_INVALID: 422,
  FOLDER_NOT_FOUND: 404,
  FOLDER_NAME_TAKEN: 409,
  SYSTEM_TEMPLATE_NOT_FOUND: 404,
  SAMPLE_RECORD_NOT_FOUND: 404,
  RATE_LIMITED: 429,
  TEMPLATE_TEST_SEND_UNAVAILABLE: 501,
  TEMPLATE_HTML_NOT_READY: 409,
  TEMPLATE_READ_FORBIDDEN: 403,
} as const;
export type TemplateErrorCode = keyof typeof TEMPLATE_ERROR_STATUS;

export const TEMPLATE_ERROR_MESSAGES: Record<TemplateErrorCode, string> = {
  TENANT_CONTEXT_REQUIRED: "Open a workspace first.",
  FORBIDDEN: "Only workspace admins can manage templates.",
  INVALID_INPUT: "Some details aren't valid. Check the form and try again.",
  TEMPLATE_CONTENT_INVALID: "The template has problems to fix before it can be saved.",
  TEMPLATE_NOT_FOUND: "That template wasn't found.",
  TEMPLATE_NAME_TAKEN: "A template with this name already exists for this channel and language.",
  TEMPLATE_VERSION_IMMUTABLE: "This version has been submitted, approved, rejected or used, so it can't change. Create a new version instead.",
  TEMPLATE_VERSION_CHANGED: "Someone else changed this draft. Reload it and try again.",
  TEMPLATE_VARIABLE_INVALID: "A variable in this template can't be filled in.",
  FOLDER_NOT_FOUND: "That folder wasn't found.",
  FOLDER_NAME_TAKEN: "A folder with this name already exists.",
  SYSTEM_TEMPLATE_NOT_FOUND: "That starter template wasn't found.",
  SAMPLE_RECORD_NOT_FOUND: "That record wasn't found, or you can't open it.",
  RATE_LIMITED: "Too many previews in a short time. Wait a minute and try again.",
  TEMPLATE_TEST_SEND_UNAVAILABLE: "Test sends become available with the new sending pipeline.",
  TEMPLATE_HTML_NOT_READY: "This version has no rendered email yet. Save it again (or create a new version) in the email builder, then submit it.",
  TEMPLATE_READ_FORBIDDEN: "Approved templates are listed for workspace admins and people with the \"Email campaigns: Manage\" right.",
};

export class TemplateCatalogueError extends Error {
  readonly status: number;
  constructor(readonly code: TemplateErrorCode, readonly issues: ContentIssue[] = []) {
    super(code);
    this.name = "TemplateCatalogueError";
    this.status = TEMPLATE_ERROR_STATUS[code];
  }
}

// ---------------------------------------------------------------------------------------------
// Access and helpers
// ---------------------------------------------------------------------------------------------
function requireManager(user: TemplateUser): string {
  if (!user?.tenantId) throw new TemplateCatalogueError("TENANT_CONTEXT_REQUIRED");
  if (user.isPartner || !(user.isTenantAdmin || user.isPlatformAdmin)) throw new TemplateCatalogueError("FORBIDDEN");
  return user.tenantId;
}

/**
 * Read-only access to APPROVED, active email versions (WP-3O follow-up): the campaign Manage right
 * ("Email campaigns: Manage", campaignRightsFor) or any template right. Every template right
 * (communication.template.manage / .html / .publish) maps to the workspace-admin rule today, so that
 * half is the same check as requireManager. Partners never. Writes stay on requireManager.
 */
function requireApprovedReader(user: TemplateUser): string {
  if (!user?.tenantId) throw new TemplateCatalogueError("TENANT_CONTEXT_REQUIRED");
  if (user.isPartner) throw new TemplateCatalogueError("TEMPLATE_READ_FORBIDDEN");
  const templateRight = user.isTenantAdmin === true || user.isPlatformAdmin === true;
  if (!templateRight && !campaignRightsFor(user).manage) throw new TemplateCatalogueError("TEMPLATE_READ_FORBIDDEN");
  return user.tenantId;
}

function inTenant<T>(user: TemplateUser, tenantId: string, work: (tx: TransactionClient) => Promise<T>) {
  return withTransaction({ id: user.id, tenantId, roleId: user.roleId ?? null }, work);
}

function auditor(user: TemplateUser) {
  return { id: user.id, tenantId: user.tenantId, isPlatformAdmin: user.isPlatformAdmin === true, isImpersonating: user.isImpersonating ?? null, impersonatedBy: user.impersonatedBy ?? null };
}

async function audit(tx: TransactionClient, user: TemplateUser, action: string, entityType: string, entityId: string, before: unknown, after: unknown) {
  await writeAuditRow(auditor(user), { action, entityType, entityId, before, after }, tx);
}

function fieldAccess(user: TemplateUser): FieldAccessMap {
  return { leads: fieldPermissionMap(user as never, "leads"), opportunities: fieldPermissionMap(user as never, "opportunities") };
}

async function loadCatalogue(tx: TransactionClient, tenantId: string): Promise<TemplateField[]> {
  const [lead, opportunity] = await Promise.all([
    listCustomFieldDefinitions(tenantId, "LEAD", null, tx),
    listCustomFieldDefinitions(tenantId, "OPPORTUNITY", null, tx),
  ]);
  return buildTemplateFieldCatalogue({ lead, opportunity });
}

function iso(value: unknown): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function mapDatabaseError(error: unknown): never {
  if (error instanceof TemplateCatalogueError) throw error;
  const message = String((error as Error)?.message ?? "");
  const code = (error as { code?: string })?.code;
  if (message.includes("COMM_TEMPLATE_VERSION_IMMUTABLE") || message.includes("COMM_TEMPLATE_APPROVAL_FINAL") || message.includes("COMM_TEMPLATE_VERSION_IN_USE") || message.includes("COMM_TEMPLATE_RENAME_ONLY")) {
    throw new TemplateCatalogueError("TEMPLATE_VERSION_IMMUTABLE");
  }
  if (code === "23505") {
    if (message.includes("CommunicationTemplateFolder")) throw new TemplateCatalogueError("FOLDER_NAME_TAKEN");
    throw new TemplateCatalogueError("TEMPLATE_NAME_TAKEN");
  }
  if (code === "23503" && message.includes("folder")) throw new TemplateCatalogueError("FOLDER_NOT_FOUND");
  throw error;
}

const VERSION_COLUMNS = `id, "tenantId", channel, name, locale, version, subject, body, "approvalStatus", "approvedBy", "approvedAt",
  "isActive", "createdBy", "createdAt", "updatedAt", "editorType", "designJson", "designSchemaVersion", "htmlBody", "textBody",
  purpose, "folderId", "variableSchema", "sanitizerVersion", "contentHash", "usedAt", "sourcePlatformTemplateId", description,
  "lockedHeader", "lockedFooter"`;

type VersionRow = Record<string, any>;

function toVersion(row: VersionRow, approvalRequired: boolean) {
  const editable = row.approvalStatus === "DRAFT" && !row.usedAt;
  return {
    id: row.id,
    channel: row.channel,
    name: row.name,
    locale: row.locale,
    version: Number(row.version),
    approvalStatus: row.approvalStatus,
    approvedAt: iso(row.approvedAt),
    isActive: row.isActive !== false,
    editorType: row.editorType ?? "plain",
    purpose: row.purpose ?? null,
    subject: row.subject ?? null,
    designJson: row.designJson ?? null,
    designSchemaVersion: row.designSchemaVersion ?? null,
    textBody: row.textBody ?? row.body ?? "",
    // Authored custom HTML is returned to its editors only; rendered HTML (WP-3C) likewise.
    htmlBody: row.htmlBody ?? null,
    variables: Array.isArray(row.variableSchema) ? row.variableSchema : [],
    folderId: row.folderId ?? null,
    description: row.description ?? null,
    contentHash: row.contentHash ?? null,
    sanitizerVersion: row.sanitizerVersion ?? null,
    usedAt: iso(row.usedAt),
    sourcePlatformTemplateId: row.sourcePlatformTemplateId ?? null,
    createdBy: row.createdBy ?? null,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    editable,
    sendBlockers: templateVersionSendBlockers(
      { editorType: row.editorType, purpose: row.purpose, approvalStatus: row.approvalStatus, htmlBody: row.htmlBody, sanitizerVersion: row.sanitizerVersion, designJson: row.designJson, isActive: row.isActive, channel: row.channel },
      { approvalRequired },
    ),
  };
}
export type TemplateVersionView = ReturnType<typeof toVersion>;

function auditSummary(row: VersionRow) {
  return { channel: row.channel, name: row.name, locale: row.locale, version: Number(row.version), editorType: row.editorType, purpose: row.purpose, contentHash: row.contentHash, folderId: row.folderId ?? null };
}

async function approvalRequired(tx: TransactionClient, tenantId: string) {
  const { rows } = await tx.query(`select "requireTemplateApproval" from "MessagingSettings" where "tenantId" = $1`, [tenantId]);
  return rows[0]?.requireTemplateApproval === true;
}

async function loadVersion(tx: TransactionClient, tenantId: string, id: string, lock = false): Promise<VersionRow> {
  const { rows } = await tx.query(`select ${VERSION_COLUMNS} from "CommunicationTemplate" where "tenantId" = $1 and id = $2${lock ? " for update" : ""}`, [tenantId, id]);
  if (!rows[0]) throw new TemplateCatalogueError("TEMPLATE_NOT_FOUND");
  return rows[0];
}

async function lockFamily(tx: TransactionClient, tenantId: string, channel: string, name: string, locale: string) {
  await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`comm-template:${tenantId}:${channel}:${locale}:${name.toLowerCase()}`]);
}

async function assertFolder(tx: TransactionClient, tenantId: string, folderId: string | null | undefined) {
  if (!folderId) return;
  const { rows } = await tx.query(`select id from "CommunicationTemplateFolder" where "tenantId" = $1 and id = $2`, [tenantId, folderId]);
  if (!rows[0]) throw new TemplateCatalogueError("FOLDER_NOT_FOUND");
}

/** Validates content for this author and workspace; snippet references must exist. */
async function validateForSave(tx: TransactionClient, user: TemplateUser, tenantId: string, input: TemplateContentInput, channel: TemplateChannel, locale?: string) {
  const catalogue = await loadCatalogue(tx, tenantId);
  const result = validateTemplateContent(input, { channel, catalogue, access: fieldAccess(user) });
  if (!result.ok) throw new TemplateCatalogueError("TEMPLATE_CONTENT_INVALID", result.issues);
  if (result.content.snippets.length) {
    const { rows } = await tx.query(`select key from "MarketingSnippet" where "tenantId" = $1 and key = any($2::text[])`, [tenantId, result.content.snippets]);
    const found = new Set(rows.map((row: { key: string }) => row.key));
    const missing = result.content.snippets.filter((key) => !found.has(key));
    if (missing.length) throw new TemplateCatalogueError("TEMPLATE_CONTENT_INVALID", missing.map((key) => ({ code: "SNIPPET_UNKNOWN", location: "textBody", key: `snippet:${key}` })));
  }
  // WP-3C: sanitize custom HTML, render designs, run the accessibility checks.
  const stored = prepareTemplateContentForStorage(result.content, { locale });
  if (!stored.ok) throw new TemplateCatalogueError("TEMPLATE_CONTENT_INVALID", stored.issues);
  return { content: stored.content, catalogue };
}

function legacyColumns(content: NormalizedTemplateContent | StoredTemplateContent) {
  const tokens = [...new Set([...extractTemplateTokens(content.subject ?? "").keys, ...extractTemplateTokens(content.textBody).keys])];
  return {
    body: content.textBody,
    tokens,
    declaredTokens: content.variables.map((variable) => variable.key),
    tokenDefaults: Object.fromEntries(content.variables.filter((variable) => variable.default).map((variable) => [variable.key, variable.default as string])),
  };
}

async function insertVersion(
  tx: TransactionClient,
  user: TemplateUser,
  tenantId: string,
  family: { channel: string; name: string; locale: string },
  version: number,
  content: StoredTemplateContent,
  extra: { folderId?: string | null; sourcePlatformTemplateId?: string | null; lockedHeader?: string | null; lockedFooter?: string | null },
): Promise<VersionRow> {
  const legacy = legacyColumns(content);
  const now = new Date().toISOString();
  const { rows } = await tx.query(
    `insert into "CommunicationTemplate"
       (id, "tenantId", channel, name, subject, body, tokens, metadata, version, locale, "approvalStatus", "declaredTokens", "tokenDefaults",
        "lockedHeader", "lockedFooter", "isActive", "createdBy", "createdAt", "updatedAt", "editorType", "designJson", "designSchemaVersion",
        "htmlBody", "textBody", purpose, "folderId", "variableSchema", description, "sourcePlatformTemplateId", "sanitizerVersion")
     values ($1, $2, $3, $4, $5, $6, $7, '{}'::jsonb, $8, $9, 'DRAFT', $10, $11, $12, $13, true, $14, $15, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26)
     returning ${VERSION_COLUMNS}`,
    [
      randomUUID(), tenantId, family.channel, family.name, content.subject, legacy.body, legacy.tokens, version, family.locale,
      legacy.declaredTokens, JSON.stringify(legacy.tokenDefaults), extra.lockedHeader ?? null, extra.lockedFooter ?? null, user.id, now,
      content.editorType, content.designJson === null ? null : JSON.stringify(content.designJson), content.designSchemaVersion,
      content.htmlBody, content.textBody, content.purpose, extra.folderId ?? null, JSON.stringify(content.variables), content.description,
      extra.sourcePlatformTemplateId ?? null, content.sanitizerVersion,
    ],
  );
  return rows[0];
}

// ---------------------------------------------------------------------------------------------
// Catalogue reads
// ---------------------------------------------------------------------------------------------
export async function listTemplateCatalogue(
  user: TemplateUser,
  filter: { folderId?: string; purpose?: string; channel?: string; editorType?: string; includeArchived?: "true" | "false" } = {},
) {
  const tenantId = requireManager(user);
  return inTenant(user, tenantId, async (tx) => {
    const required = await approvalRequired(tx, tenantId);
    // The current version of each family (highest number), as the legacy list does.
    const { rows } = await tx.query(
      `select * from (
         select distinct on (channel, name, locale) ${VERSION_COLUMNS}
           from "CommunicationTemplate"
          where "tenantId" = $1 and ($2::boolean or "isActive" = true)
          order by channel asc, name asc, locale asc, version desc
       ) current
       where ($3::text is null or ($3 = 'none' and "folderId" is null) or "folderId" = $3)
         and ($4::text is null or purpose = $4)
         and ($5::text is null or channel = $5)
         and ($6::text is null or "editorType" = $6)
       order by name asc, channel asc, locale asc`,
      [tenantId, filter.includeArchived === "true", filter.folderId ?? null, filter.purpose ?? null, filter.channel ?? null, filter.editorType ?? null],
    );
    return rows.map((row: VersionRow) => toVersion(row, required));
  });
}

export async function getTemplateVersion(user: TemplateUser, id: string) {
  const tenantId = requireManager(user);
  return inTenant(user, tenantId, async (tx) => toVersion(await loadVersion(tx, tenantId, id), await approvalRequired(tx, tenantId)));
}

export async function listTemplateFamilyVersions(user: TemplateUser, id: string) {
  const tenantId = requireManager(user);
  return inTenant(user, tenantId, async (tx) => {
    const anchor = await loadVersion(tx, tenantId, id);
    const required = await approvalRequired(tx, tenantId);
    const { rows } = await tx.query(
      `select ${VERSION_COLUMNS} from "CommunicationTemplate" where "tenantId" = $1 and channel = $2 and name = $3 and locale = $4 order by version desc`,
      [tenantId, anchor.channel, anchor.name, anchor.locale],
    );
    return rows.map((row: VersionRow) => toVersion(row, required));
  });
}

/** The fields the picker offers: only those the user may read, by stable id. */
export async function getTemplateVariableCatalogue(user: TemplateUser) {
  const tenantId = requireManager(user);
  return inTenant(user, tenantId, async (tx) => {
    const access = fieldAccess(user);
    return (await loadCatalogue(tx, tenantId))
      .filter((field) => templateFieldVisible(field, access))
      .map((field) => ({ source: field.source, fieldId: field.fieldId, label: field.label, type: field.type, custom: field.custom }));
  });
}

// ---------------------------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------------------------
export async function createTemplate(user: TemplateUser, input: CreateTemplateInput) {
  const tenantId = requireManager(user);
  try {
    return await inTenant(user, tenantId, async (tx) => {
      const name = input.name.trim();
      await lockFamily(tx, tenantId, input.channel, name, input.locale);
      const { rows: existing } = await tx.query(
        `select 1 from "CommunicationTemplate" where "tenantId" = $1 and channel = $2 and lower(name) = lower($3) and locale = $4 limit 1`,
        [tenantId, input.channel, name, input.locale],
      );
      if (existing[0]) throw new TemplateCatalogueError("TEMPLATE_NAME_TAKEN");
      await assertFolder(tx, tenantId, input.folderId);
      const { content } = await validateForSave(tx, user, tenantId, input, input.channel, input.locale);
      const row = await insertVersion(tx, user, tenantId, { channel: input.channel, name, locale: input.locale }, 1, content, { folderId: input.folderId ?? null });
      await audit(tx, user, "COMMUNICATION_TEMPLATE_CREATED", "COMMUNICATION_TEMPLATE", row.id, null, auditSummary(row));
      return { template: toVersion(row, await approvalRequired(tx, tenantId)), warnings: content.warnings };
    });
  } catch (error) {
    mapDatabaseError(error);
  }
}

/** A new DRAFT version in the same family (folder, locked header/footer carried over). */
export async function createTemplateVersion(user: TemplateUser, id: string, input: TemplateContentInput) {
  const tenantId = requireManager(user);
  try {
    return await inTenant(user, tenantId, async (tx) => {
      const anchor = await loadVersion(tx, tenantId, id);
      await lockFamily(tx, tenantId, anchor.channel, anchor.name, anchor.locale);
      const { rows: latestRows } = await tx.query(
        `select ${VERSION_COLUMNS} from "CommunicationTemplate" where "tenantId" = $1 and channel = $2 and name = $3 and locale = $4 order by version desc limit 1`,
        [tenantId, anchor.channel, anchor.name, anchor.locale],
      );
      const latest = latestRows[0] ?? anchor;
      const { content } = await validateForSave(tx, user, tenantId, input, anchor.channel, anchor.locale);
      const row = await insertVersion(tx, user, tenantId, { channel: anchor.channel, name: anchor.name, locale: anchor.locale }, Number(latest.version) + 1, content, {
        folderId: latest.folderId ?? null,
        lockedHeader: latest.lockedHeader ?? null,
        lockedFooter: latest.lockedFooter ?? null,
      });
      await audit(tx, user, "COMMUNICATION_TEMPLATE_VERSION_CREATED", "COMMUNICATION_TEMPLATE", row.id, { basedOn: anchor.id, version: Number(anchor.version) }, auditSummary(row));
      return { template: toVersion(row, await approvalRequired(tx, tenantId)), warnings: content.warnings };
    });
  } catch (error) {
    mapDatabaseError(error);
  }
}

/** Edit a DRAFT, unused version in place. Anything else is frozen (the trigger refuses it too). */
export async function updateDraftVersion(user: TemplateUser, id: string, input: TemplateContentInput & { expectedContentHash: string }) {
  const tenantId = requireManager(user);
  const { expectedContentHash, ...contentInput } = input;
  try {
    return await inTenant(user, tenantId, async (tx) => {
      const current = await loadVersion(tx, tenantId, id, true);
      if (current.approvalStatus !== "DRAFT" || current.usedAt) throw new TemplateCatalogueError("TEMPLATE_VERSION_IMMUTABLE");
      if (current.contentHash !== expectedContentHash) throw new TemplateCatalogueError("TEMPLATE_VERSION_CHANGED");
      const { content } = await validateForSave(tx, user, tenantId, contentInput, current.channel, current.locale);
      const legacy = legacyColumns(content);
      const { rows } = await tx.query(
        `update "CommunicationTemplate"
            set subject = $3, body = $4, tokens = $5, "declaredTokens" = $6, "tokenDefaults" = $7, "editorType" = $8, "designJson" = $9,
                "designSchemaVersion" = $10, "htmlBody" = $11, "textBody" = $12, purpose = $13, "variableSchema" = $14, description = $15,
                "sanitizerVersion" = $18, "updatedAt" = $16
          where "tenantId" = $1 and id = $2 and "contentHash" = $17 and "approvalStatus" = 'DRAFT' and "usedAt" is null
          returning ${VERSION_COLUMNS}`,
        [
          tenantId, id, content.subject, legacy.body, legacy.tokens, legacy.declaredTokens, JSON.stringify(legacy.tokenDefaults), content.editorType,
          content.designJson === null ? null : JSON.stringify(content.designJson), content.designSchemaVersion, content.htmlBody, content.textBody,
          content.purpose, JSON.stringify(content.variables), content.description, new Date().toISOString(), expectedContentHash,
          content.sanitizerVersion,
        ],
      );
      if (!rows[0]) throw new TemplateCatalogueError("TEMPLATE_VERSION_CHANGED");
      await audit(tx, user, "COMMUNICATION_TEMPLATE_DRAFT_UPDATED", "COMMUNICATION_TEMPLATE", id, auditSummary(current), auditSummary(rows[0]));
      return { template: toVersion(rows[0], await approvalRequired(tx, tenantId)), warnings: content.warnings };
    });
  } catch (error) {
    mapDatabaseError(error);
  }
}

/** Archive or restore a whole template (every version of the family). */
export async function setTemplateArchived(user: TemplateUser, id: string, archived: boolean) {
  const tenantId = requireManager(user);
  return inTenant(user, tenantId, async (tx) => {
    const anchor = await loadVersion(tx, tenantId, id);
    const { rowCount } = await tx.query(
      `update "CommunicationTemplate" set "isActive" = $5, "updatedAt" = $6 where "tenantId" = $1 and channel = $2 and name = $3 and locale = $4 and "isActive" <> $5`,
      [tenantId, anchor.channel, anchor.name, anchor.locale, !archived, new Date().toISOString()],
    );
    if (rowCount) await audit(tx, user, archived ? "COMMUNICATION_TEMPLATE_ARCHIVED" : "COMMUNICATION_TEMPLATE_RESTORED", "COMMUNICATION_TEMPLATE", id, { isActive: archived }, { isActive: !archived, versions: rowCount });
    return { archived, changedVersions: rowCount ?? 0 };
  });
}

/**
 * Rename a whole template: every version of the family (Piece 3 audit TB-22, owner 21 Dec 2026). Only
 * the name changes; content, versions and approvals stay frozen (migration 0207 lets the trigger allow
 * a pure rename and nothing else). Campaigns and workflows point at version ids, so they keep working.
 */
export async function renameTemplate(user: TemplateUser, id: string, input: { name: string }) {
  const tenantId = requireManager(user);
  try {
    return await inTenant(user, tenantId, async (tx) => {
      const anchor = await loadVersion(tx, tenantId, id);
      const name = input.name.trim();
      if (name === anchor.name) return { name, changedVersions: 0 };
      // Both families locked in a fixed order, so two renames can't deadlock or swap names halfway.
      const keys = [anchor.name, name].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
      for (const key of keys) await lockFamily(tx, tenantId, anchor.channel, key, anchor.locale);
      // Another template may not have the new name (any letter case). A change of letter case only is fine.
      const { rows: taken } = await tx.query(
        `select 1 from "CommunicationTemplate" where "tenantId" = $1 and channel = $2 and locale = $3 and lower(name) = lower($4) and name <> $5 limit 1`,
        [tenantId, anchor.channel, anchor.locale, name, anchor.name],
      );
      if (taken[0]) throw new TemplateCatalogueError("TEMPLATE_NAME_TAKEN");
      const { rowCount } = await tx.query(
        `update "CommunicationTemplate" set name = $5, "updatedAt" = $6 where "tenantId" = $1 and channel = $2 and name = $3 and locale = $4`,
        [tenantId, anchor.channel, anchor.name, anchor.locale, name, new Date().toISOString()],
      );
      await audit(tx, user, "COMMUNICATION_TEMPLATE_RENAMED", "COMMUNICATION_TEMPLATE", id, { name: anchor.name }, { name, versions: rowCount ?? 0 });
      return { name, changedVersions: rowCount ?? 0 };
    });
  } catch (error) {
    mapDatabaseError(error);
  }
}

/** Move a whole template (every version) into a folder, or out of folders (null). */
export async function moveTemplateToFolder(user: TemplateUser, id: string, folderId: string | null) {
  const tenantId = requireManager(user);
  try {
    return await inTenant(user, tenantId, async (tx) => {
      const anchor = await loadVersion(tx, tenantId, id);
      await assertFolder(tx, tenantId, folderId);
      await tx.query(
        `update "CommunicationTemplate" set "folderId" = $5, "updatedAt" = $6 where "tenantId" = $1 and channel = $2 and name = $3 and locale = $4`,
        [tenantId, anchor.channel, anchor.name, anchor.locale, folderId, new Date().toISOString()],
      );
      await audit(tx, user, "COMMUNICATION_TEMPLATE_MOVED", "COMMUNICATION_TEMPLATE", id, { folderId: anchor.folderId ?? null }, { folderId });
      return { folderId };
    });
  } catch (error) {
    mapDatabaseError(error);
  }
}

/**
 * Records that a send, campaign version or workflow bound this version (WP-3A / WP-J call it inside
 * their own transaction). From then on the version is frozen and can't be deleted.
 */
export async function markTemplateVersionUsed(tx: TransactionClient, tenantId: string, id: string): Promise<void> {
  const { rowCount } = await tx.query(`update "CommunicationTemplate" set "usedAt" = now() where "tenantId" = $1 and id = $2 and "usedAt" is null`, [tenantId, id]);
  if (rowCount) return;
  const { rows } = await tx.query(`select 1 from "CommunicationTemplate" where "tenantId" = $1 and id = $2`, [tenantId, id]);
  if (!rows[0]) throw new TemplateCatalogueError("TEMPLATE_NOT_FOUND");
}

// ---------------------------------------------------------------------------------------------
// Folders
// ---------------------------------------------------------------------------------------------
export async function listTemplateFolders(user: TemplateUser) {
  const tenantId = requireManager(user);
  return inTenant(user, tenantId, async (tx) => {
    const { rows } = await tx.query(
      `select f.id, f.name, f."createdAt", f."updatedAt",
              (select count(distinct (t.channel, t.name, t.locale))::int from "CommunicationTemplate" t
                where t."tenantId" = f."tenantId" and t."folderId" = f.id and t."isActive" = true) as "templateCount"
         from "CommunicationTemplateFolder" f
        where f."tenantId" = $1
        order by lower(f.name) asc`,
      [tenantId],
    );
    return rows.map((row: VersionRow) => ({ id: row.id, name: row.name, templateCount: Number(row.templateCount ?? 0), createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt) }));
  });
}

export async function createTemplateFolder(user: TemplateUser, input: { name: string }) {
  const tenantId = requireManager(user);
  try {
    return await inTenant(user, tenantId, async (tx) => {
      const now = new Date().toISOString();
      const { rows } = await tx.query(
        `insert into "CommunicationTemplateFolder" (id, "tenantId", name, "createdBy", "updatedBy", "createdAt", "updatedAt")
         values ($1, $2, $3, $4, $4, $5, $5) returning id, name, "createdAt", "updatedAt"`,
        [randomUUID(), tenantId, input.name.trim(), user.id, now],
      );
      await audit(tx, user, "COMMUNICATION_TEMPLATE_FOLDER_CREATED", "COMMUNICATION_TEMPLATE_FOLDER", rows[0].id, null, { name: rows[0].name });
      return { id: rows[0].id, name: rows[0].name, templateCount: 0, createdAt: iso(rows[0].createdAt), updatedAt: iso(rows[0].updatedAt) };
    });
  } catch (error) {
    mapDatabaseError(error);
  }
}

export async function renameTemplateFolder(user: TemplateUser, folderId: string, input: { name: string }) {
  const tenantId = requireManager(user);
  try {
    return await inTenant(user, tenantId, async (tx) => {
      const { rows: before } = await tx.query(`select name from "CommunicationTemplateFolder" where "tenantId" = $1 and id = $2 for update`, [tenantId, folderId]);
      if (!before[0]) throw new TemplateCatalogueError("FOLDER_NOT_FOUND");
      const { rows } = await tx.query(
        `update "CommunicationTemplateFolder" set name = $3, "updatedBy" = $4, "updatedAt" = $5 where "tenantId" = $1 and id = $2 returning id, name, "createdAt", "updatedAt"`,
        [tenantId, folderId, input.name.trim(), user.id, new Date().toISOString()],
      );
      await audit(tx, user, "COMMUNICATION_TEMPLATE_FOLDER_RENAMED", "COMMUNICATION_TEMPLATE_FOLDER", folderId, { name: before[0].name }, { name: rows[0].name });
      return { id: rows[0].id, name: rows[0].name, createdAt: iso(rows[0].createdAt), updatedAt: iso(rows[0].updatedAt) };
    });
  } catch (error) {
    mapDatabaseError(error);
  }
}

/** Removes the folder; its templates stay, with no folder (foreign key ON DELETE SET NULL). */
export async function deleteTemplateFolder(user: TemplateUser, folderId: string) {
  const tenantId = requireManager(user);
  return inTenant(user, tenantId, async (tx) => {
    const { rows } = await tx.query(`delete from "CommunicationTemplateFolder" where "tenantId" = $1 and id = $2 returning name`, [tenantId, folderId]);
    if (!rows[0]) throw new TemplateCatalogueError("FOLDER_NOT_FOUND");
    await audit(tx, user, "COMMUNICATION_TEMPLATE_FOLDER_DELETED", "COMMUNICATION_TEMPLATE_FOLDER", folderId, { name: rows[0].name }, null);
    return { deleted: true };
  });
}

// ---------------------------------------------------------------------------------------------
// System catalogue
// ---------------------------------------------------------------------------------------------
const PLATFORM_COLUMNS = `id, "templateKey", version, locale, name, description, purpose, "editorType", subject, "designJson", "designSchemaVersion",
  "textBody", "variableSchema", "contentHash", "publishedAt"`;

function toSystemTemplate(row: VersionRow) {
  return {
    id: row.id,
    templateKey: row.templateKey,
    version: Number(row.version),
    locale: row.locale,
    name: row.name,
    description: row.description ?? null,
    purpose: row.purpose,
    editorType: row.editorType,
    subject: row.subject,
    designJson: row.designJson ?? null,
    designSchemaVersion: row.designSchemaVersion ?? null,
    textBody: row.textBody,
    variables: Array.isArray(row.variableSchema) ? row.variableSchema : [],
    contentHash: row.contentHash,
    publishedAt: iso(row.publishedAt),
  };
}

/** Published starter templates (latest published version per key and language). Read-only. */
export async function listSystemTemplates(user: TemplateUser) {
  const tenantId = requireManager(user);
  return inTenant(user, tenantId, async (tx) => {
    // "status" is filtered here too: in owner-pool mode row security doesn't apply.
    const { rows } = await tx.query(
      `select distinct on ("templateKey", locale) ${PLATFORM_COLUMNS}
         from "PlatformCommunicationTemplate" where status = 'PUBLISHED'
        order by "templateKey" asc, locale asc, version desc`,
    );
    return rows.map(toSystemTemplate);
  });
}

/** Copies a published system template into the workspace as version 1 of a new DRAFT template. */
export async function cloneSystemTemplate(user: TemplateUser, systemId: string, input: { name: string; locale?: string; folderId?: string | null }) {
  const tenantId = requireManager(user);
  try {
    return await inTenant(user, tenantId, async (tx) => {
      const { rows: sources } = await tx.query(`select ${PLATFORM_COLUMNS} from "PlatformCommunicationTemplate" where id = $1 and status = 'PUBLISHED'`, [systemId]);
      const source = sources[0];
      if (!source) throw new TemplateCatalogueError("SYSTEM_TEMPLATE_NOT_FOUND");
      const variables = templateVariableListSchema.safeParse(source.variableSchema ?? []);
      if (!variables.success) throw new TemplateCatalogueError("TEMPLATE_CONTENT_INVALID", [{ code: "SYSTEM_TEMPLATE_VARIABLES_INVALID", location: "variables" }]);
      const name = input.name.trim();
      const locale = input.locale ?? source.locale;
      await lockFamily(tx, tenantId, "EMAIL", name, locale);
      const { rows: existing } = await tx.query(
        `select 1 from "CommunicationTemplate" where "tenantId" = $1 and channel = 'EMAIL' and lower(name) = lower($2) and locale = $3 limit 1`,
        [tenantId, name, locale],
      );
      if (existing[0]) throw new TemplateCatalogueError("TEMPLATE_NAME_TAKEN");
      await assertFolder(tx, tenantId, input.folderId);
      const contentInput: TemplateContentInput = {
        editorType: source.editorType,
        purpose: source.purpose,
        subject: source.subject,
        variables: variables.data,
        description: source.description ?? null,
        ...(source.editorType === "plain" ? { textBody: source.textBody } : { designJson: source.designJson }),
      };
      const { content } = await validateForSave(tx, user, tenantId, contentInput, "EMAIL", locale);
      const row = await insertVersion(tx, user, tenantId, { channel: "EMAIL", name, locale }, 1, content, { folderId: input.folderId ?? null, sourcePlatformTemplateId: source.id });
      await audit(tx, user, "COMMUNICATION_TEMPLATE_CLONED", "COMMUNICATION_TEMPLATE", row.id, { systemTemplateId: source.id, systemContentHash: source.contentHash }, auditSummary(row));
      return { template: toVersion(row, await approvalRequired(tx, tenantId)), warnings: content.warnings };
    });
  } catch (error) {
    mapDatabaseError(error);
  }
}

// ---------------------------------------------------------------------------------------------
// Preview (text and variables; the HTML preview comes with WP-3C) and the test-send stub
// ---------------------------------------------------------------------------------------------
/**
 * The record a preview is filled from. An opportunity comes with its student's name, phone and email; when the
 * viewer can't open its lead (`leadClosed`), the lead's other fields stay masked (owner decision, 27 Dec 2026).
 */
type SampleRecord = { lead: Record<string, any>; opportunity?: Record<string, any>; leadClosed?: boolean } | null;
/** Marks the unbound variables a legacy (pre-0187) version previews with. Never stored. */
const LEGACY_FIELD_ID = "__legacy_token__";

function printable(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (Array.isArray(value)) return value.map((item) => printable(item)).filter(Boolean).join(", ") || null;
  if (typeof value === "object") return null;
  const text = String(value).trim();
  return text || null;
}

async function resolveValues(
  tx: TransactionClient,
  tenantId: string,
  user: TemplateUser,
  variables: readonly TemplateVariable[],
  catalogue: readonly TemplateField[],
  sample: SampleRecord,
  sampleValues: Record<string, string> | undefined,
): Promise<Record<string, VariableValue>> {
  const access = fieldAccess(user);
  let owner: { name: string | null; email: string | null } | null = null;
  let tenantName: string | null = null;
  const record = sample?.opportunity ?? sample?.lead ?? null;
  if (record?.ownerId && variables.some((variable) => variable.source === "owner")) {
    const { rows } = await tx.query(`select name, email from "User" where "tenantId" = $1 and id = $2`, [tenantId, record.ownerId]);
    owner = rows[0] ?? null;
  }
  if (variables.some((variable) => variable.source === "tenant")) {
    const { rows } = await tx.query(`select name from "Tenant" where id = $1`, [tenantId]);
    tenantName = rows[0]?.name ?? null;
  }
  const values: Record<string, VariableValue> = {};
  for (const variable of variables) {
    if (variable.fieldId === LEGACY_FIELD_ID) {
      const typed = printable(sampleValues?.[variable.key]);
      values[variable.key] = typed === null ? { state: "empty" } : { state: "value", value: typed };
      continue;
    }
    const field = findTemplateField(catalogue, variable.source, variable.fieldId);
    // A field removed since the template was saved, or one this viewer may not read: never shown.
    if (!field || !templateFieldVisible(field, access)) {
      values[variable.key] = { state: "hidden" };
      continue;
    }
    let value: string | null = null;
    const from = field.source === "lead" ? sample?.lead : field.source === "opportunity" ? sample?.opportunity : undefined;
    if (from) {
      const closed = field.source === "lead" && sample?.leadClosed === true && (field.custom || !["name", "phone", "email"].includes(field.key));
      if (closed || from[`${field.key}Hidden`] === true) {
        values[variable.key] = { state: "hidden" };
        continue;
      }
      value = printable(field.custom ? from.customFields?.[field.key] : from[field.key]);
    } else if (record && field.source === "owner") {
      value = printable(field.key === "name" ? (owner?.name ?? record.ownerName) : owner?.email);
    } else if (field.source === "tenant") {
      value = printable(tenantName);
    }
    if (value === null && sampleValues?.[variable.key] !== undefined) value = printable(sampleValues[variable.key]);
    // The record comes without the numbers this person may not see; a name that lost one is treated like a hidden name.
    const cut = !!from && (value?.includes(HIDDEN_NUMBER) || value?.includes(HIDDEN_EMAIL));
    values[variable.key] = value === null ? { state: "empty" } : cut ? { state: "hidden" } : { state: "value", value };
  }
  return values;
}

async function expandSnippets(tx: TransactionClient, tenantId: string, text: string) {
  const keys = extractTemplateTokens(text).snippets;
  if (!keys.length) return text;
  const { rows } = await tx.query(`select key, body from "MarketingSnippet" where "tenantId" = $1 and key = any($2::text[])`, [tenantId, keys]);
  const bodies = new Map(rows.map((row: { key: string; body: string }) => [row.key, row.body]));
  return text.replace(/\{\{\s*snippet:([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, key: string) => bodies.get(key) ?? "");
}

type PreviewSource = {
  editorType: string;
  subject: string | null;
  textBody: string;
  variables: TemplateVariable[];
  allowSnippets: boolean;
  /** WP-3C: the template-mode HTML document (null for plain text). */
  purpose?: string | null;
  templateHtml?: string | null;
  doc?: unknown;
  htmlNote?: string | null;
};

async function renderPreview(tx: TransactionClient, tenantId: string, user: TemplateUser, source: PreviewSource, catalogue: readonly TemplateField[], sample: SampleRecord, input: PreviewInput) {
  const values = await resolveValues(tx, tenantId, user, source.variables, catalogue, sample, input.sampleValues);
  const subjectText = source.subject ? (source.allowSnippets ? await expandSnippets(tx, tenantId, source.subject) : source.subject) : null;
  const bodyText = source.allowSnippets ? await expandSnippets(tx, tenantId, source.textBody) : source.textBody;
  try {
    const subject = subjectText === null ? null : renderTemplateVariables(subjectText, { variables: source.variables, values, mode: "preview", context: "header" });
    const text = renderTemplateVariables(bodyText, { variables: source.variables, values, mode: "preview", context: "text", allowSystem: true });
    // WP-3C: the sandboxed HTML preview (link policy for the purpose, preview values, inert links).
    let htmlPreview: ReturnType<typeof buildTemplatePreview> | null = null;
    if (source.templateHtml) {
      try {
        htmlPreview = buildTemplatePreview({
          templateHtml: source.templateHtml,
          purpose: source.purpose ?? null,
          variables: source.variables,
          values,
          loadImages: input.loadImages === true,
          doc: (source.doc ?? null) as never,
        });
      } catch (error) {
        if (!(error instanceof HtmlScanError)) throw error;
      }
    }
    const merge = (key: "masked" | "defaulted" | "missing") => [...new Set([...(subject?.[key] ?? []), ...text[key], ...(htmlPreview?.[key] ?? [])])];
    return {
      subject: subject?.output ?? null,
      text: text.output,
      html: htmlPreview?.html ?? null,
      htmlAvailable: !!htmlPreview,
      links: htmlPreview?.linkPlan ?? null,
      checks: htmlPreview?.checks ?? null,
      masked: merge("masked"),
      defaulted: merge("defaulted"),
      missing: merge("missing"),
      sample: sample?.opportunity ? { opportunityId: String(sample.opportunity.id) } : sample ? { leadId: String(sample.lead.id) } : null,
      note: htmlPreview ? (source.htmlNote ?? null) : "Text preview. This template has no HTML part.",
    };
  } catch (error) {
    if (error instanceof TemplateVariableError) throw new TemplateCatalogueError("TEMPLATE_VARIABLE_INVALID", [{ code: error.code, location: "preview", ...(error.key ? { key: error.key } : {}) }]);
    throw error;
  }
}

/**
 * The template-mode HTML a stored version previews with. A block or rich-text version saved before
 * WP-3C has no htmlBody: it is rendered on the fly for the preview only (it still can't be sent or
 * approved until a new version stores its HTML).
 */
function storedPreviewHtml(row: VersionRow): { html: string | null; note: string | null } {
  const html = templateHtmlForDelivery({ editorType: row.editorType, htmlBody: row.htmlBody, textBody: row.textBody, locale: row.locale });
  if (html) return { html, note: null };
  const note = "Preview rendered now: this version was saved before HTML rendering existed. Save a new version to store its HTML.";
  if (row.editorType === "blocks") {
    const parsed = parseBlockDocument(row.designJson);
    return parsed.ok ? { html: renderBlockDocument(parsed.value).html, note } : { html: null, note: null };
  }
  if (row.editorType === "rich_text") {
    const parsed = parseRichTextDocument(row.designJson);
    return parsed.ok ? { html: renderRichTextDocument(parsed.value, { purpose: row.purpose ?? null, lang: row.locale }).html, note } : { html: null, note: null };
  }
  return { html: null, note: null };
}

async function previewLimit(user: TemplateUser) {
  const limit = await checkRateLimit({ key: `comm-template-preview:${user.tenantId}:${user.id}`, limit: 60, windowSeconds: 60 });
  if (!limit.allowed) throw new TemplateCatalogueError("RATE_LIMITED");
}

/** The sample record is read through the CRM's scoped, field-masked readers, before the transaction. */
async function sampleRecord(user: TemplateUser, input: Pick<PreviewInput, "sampleLeadId" | "sampleOpportunityId">): Promise<SampleRecord> {
  if (input.sampleOpportunityId) {
    const opportunity = canUseModule(user as never, "opportunities") ? ((await getOpportunityForTenant(user as never, input.sampleOpportunityId)) as Record<string, any> | null) : null;
    if (!opportunity) throw new TemplateCatalogueError("SAMPLE_RECORD_NOT_FOUND");
    // `lead` is there only for someone who can open it.
    const lead = opportunity.lead ? ((await getLeadForTenant(user as never, String(opportunity.leadId))) as Record<string, any> | null) : null;
    if (lead) return { lead, opportunity };
    const { leadName, leadNameHidden, phone, phoneHidden, email, emailHidden } = opportunity;
    return { lead: { name: leadName, nameHidden: leadNameHidden, phone, phoneHidden, email, emailHidden }, opportunity, leadClosed: true };
  }
  if (!input.sampleLeadId) return null;
  const lead = await getLeadForTenant(user as never, input.sampleLeadId);
  if (!lead) throw new TemplateCatalogueError("SAMPLE_RECORD_NOT_FOUND");
  return { lead: lead as Record<string, any> };
}

export async function previewTemplateVersion(user: TemplateUser, id: string, input: PreviewInput) {
  const tenantId = requireManager(user);
  await previewLimit(user);
  const sample = await sampleRecord(user, input);
  return inTenant(user, tenantId, async (tx) => {
    const row = await loadVersion(tx, tenantId, id);
    return previewStoredVersion(tx, tenantId, user, row, await loadCatalogue(tx, tenantId), sample, input);
  });
}

/** A legacy version (no variable schema) renders its declared tokens as empty variables. */
function storedVariables(row: VersionRow): TemplateVariable[] {
  const variables = templateVariableListSchema.safeParse(row.variableSchema ?? []);
  return variables.success && variables.data.length ? variables.data : legacyVariables(row);
}

function previewStoredVersion(tx: TransactionClient, tenantId: string, user: TemplateUser, row: VersionRow, catalogue: readonly TemplateField[], sample: SampleRecord, input: PreviewInput) {
  const editorType = row.editorType ?? "plain";
  const stored = storedPreviewHtml(row);
  return renderPreview(tx, tenantId, user, {
    editorType,
    subject: row.subject ?? null,
    textBody: row.textBody ?? row.body ?? "",
    variables: storedVariables(row),
    allowSnippets: editorType === "plain",
    purpose: row.purpose ?? null,
    templateHtml: stored.html,
    doc: row.designJson ?? null,
    htmlNote: stored.note,
  }, catalogue, sample, input);
}

// ---------------------------------------------------------------------------------------------
// Read-only approved versions (WP-3O follow-up): for the campaign composer's template picker
// ---------------------------------------------------------------------------------------------
// Only APPROVED versions of active EMAIL templates; drafts, pending and rejected versions are never
// returned or readable here (404), so no edit token (a draft's content hash) leaves this path. The
// authored design JSON and stored HTML are not returned either: only the sandboxed preview, with
// fields the viewer may not read masked. Same session workspace and tenant transaction as the rest.
const APPROVED_WHERE = `"tenantId" = $1 and channel = 'EMAIL' and "approvalStatus" = 'APPROVED' and "isActive" = true`;
const APPROVED_LIST_LIMIT = 500;

function toApprovedVersion(row: VersionRow, approvalRequired: boolean, catalogue: readonly TemplateField[], access: FieldAccessMap) {
  return {
    id: row.id as string,
    channel: row.channel as string,
    name: row.name as string,
    locale: row.locale as string,
    version: Number(row.version),
    approvalStatus: "APPROVED" as const,
    approvedAt: iso(row.approvedAt),
    editorType: (row.editorType ?? "plain") as string,
    purpose: (row.purpose ?? null) as string | null,
    subject: (row.subject ?? null) as string | null,
    description: (row.description ?? null) as string | null,
    // Each variable says whether this viewer may read its field; a masked one previews as •••.
    variables: storedVariables(row).map((variable) => {
      const field = variable.fieldId === LEGACY_FIELD_ID ? null : findTemplateField(catalogue, variable.source, variable.fieldId);
      return { ...variable, masked: variable.fieldId !== LEGACY_FIELD_ID && (!field || !templateFieldVisible(field, access)) };
    }),
    contentHash: (row.contentHash ?? null) as string | null,
    sendBlockers: templateVersionSendBlockers(
      { editorType: row.editorType, purpose: row.purpose, approvalStatus: row.approvalStatus, htmlBody: row.htmlBody, sanitizerVersion: row.sanitizerVersion, designJson: row.designJson, isActive: row.isActive, channel: row.channel },
      { approvalRequired },
    ),
  };
}
export type ApprovedTemplateVersionView = ReturnType<typeof toApprovedVersion>;

/** Every approved version of the workspace's active email templates, newest version first per template. */
export async function listApprovedTemplateVersions(user: TemplateUser) {
  const tenantId = requireApprovedReader(user);
  return inTenant(user, tenantId, async (tx) => {
    const required = await approvalRequired(tx, tenantId);
    const catalogue = await loadCatalogue(tx, tenantId);
    const access = fieldAccess(user);
    const { rows } = await tx.query(
      `select ${VERSION_COLUMNS} from "CommunicationTemplate" where ${APPROVED_WHERE} order by lower(name) asc, locale asc, version desc limit ${APPROVED_LIST_LIMIT}`,
      [tenantId],
    );
    return rows.map((row: VersionRow) => toApprovedVersion(row, required, catalogue, access));
  });
}

/** One approved version with its sandboxed preview (optional sample lead or opportunity read through the scoped, masked reader). */
export async function readApprovedTemplateVersion(user: TemplateUser, id: string, input: Pick<PreviewInput, "sampleLeadId" | "sampleOpportunityId" | "loadImages"> = {}) {
  const tenantId = requireApprovedReader(user);
  await previewLimit(user);
  const sample = await sampleRecord(user, input);
  return inTenant(user, tenantId, async (tx) => {
    const { rows } = await tx.query(`select ${VERSION_COLUMNS} from "CommunicationTemplate" where ${APPROVED_WHERE} and id = $2`, [tenantId, id]);
    if (!rows[0]) throw new TemplateCatalogueError("TEMPLATE_NOT_FOUND");
    const catalogue = await loadCatalogue(tx, tenantId);
    const template = toApprovedVersion(rows[0], await approvalRequired(tx, tenantId), catalogue, fieldAccess(user));
    const preview = await previewStoredVersion(tx, tenantId, user, rows[0], catalogue, sample, { loadImages: input.loadImages === true });
    return { template, preview };
  });
}

/** Legacy rows declare token names only; they preview as unbound variables (no record value). */
function legacyVariables(row: VersionRow): TemplateVariable[] {
  const declared: string[] = Array.isArray(row.declaredTokens) ? row.declaredTokens : [];
  const tokens = [...new Set([...declared, ...extractTemplateTokens(`${row.subject ?? ""}\n${row.textBody ?? row.body ?? ""}`).keys])];
  return tokens
    .filter((key) => /^[a-z][a-z0-9_]{0,47}$/.test(key))
    .map((key) => ({ key, source: "lead" as const, fieldId: LEGACY_FIELD_ID, required: false, default: (row.tokenDefaults ?? {})[key] ?? null }));
}

/** Live preview of unsaved content: validated exactly as a save would be, then rendered. */
export async function previewTemplateContent(user: TemplateUser, input: { content: TemplateContentInput; channel: TemplateChannel } & PreviewInput) {
  const tenantId = requireManager(user);
  await previewLimit(user);
  const sample = await sampleRecord(user, input);
  return inTenant(user, tenantId, async (tx) => {
    const { content, catalogue } = await validateForSave(tx, user, tenantId, input.content, input.channel);
    const preview = await renderPreview(tx, tenantId, user, {
      editorType: content.editorType,
      subject: content.subject,
      textBody: content.textBody,
      variables: content.variables,
      allowSnippets: content.editorType === "plain",
      purpose: content.purpose,
      templateHtml: templateHtmlForDelivery({ editorType: content.editorType, htmlBody: content.htmlBody, textBody: content.textBody }),
      doc: content.designJson,
    }, catalogue, sample, input);
    return { ...preview, htmlHash: content.htmlHash, sanitizerVersion: content.sanitizerVersion, warnings: content.warnings };
  });
}

/**
 * WP-3C (WP-3B follow-up): a block, rich-text or custom-HTML version can't be submitted for approval
 * or approved until its HTML is rendered / sanitized and stored. Called by the approval route
 * before the legacy status change (communications.ts, owned elsewhere); WP-3H should move this
 * check into the approval transition itself. Plain-text and legacy versions are unaffected.
 */
export const APPROVAL_RENDER_BLOCKERS = ["TEMPLATE_HTML_NOT_RENDERED", "TEMPLATE_HTML_NOT_SANITIZED"] as const;

export async function assertTemplateVersionApprovable(user: TemplateUser, id: string): Promise<void> {
  const tenantId = requireManager(user);
  const blockers = await inTenant(user, tenantId, async (tx) => {
    const row = await loadVersion(tx, tenantId, id);
    return templateVersionSendBlockers(
      { editorType: row.editorType, purpose: row.purpose, approvalStatus: row.approvalStatus, htmlBody: row.htmlBody, sanitizerVersion: row.sanitizerVersion, designJson: row.designJson, isActive: row.isActive, channel: row.channel },
      { approvalRequired: false },
    ).filter((code) => (APPROVAL_RENDER_BLOCKERS as readonly string[]).includes(code));
  });
  if (blockers.length) throw new TemplateCatalogueError("TEMPLATE_HTML_NOT_READY", blockers.map((code) => ({ code, location: "htmlBody" })));
}

/** Stub: the send pipeline (P2 WP-J) doesn't exist yet. Checks access and the template, sends nothing. */
export async function testSendTemplateVersion(user: TemplateUser, id: string): Promise<never> {
  const tenantId = requireManager(user);
  await inTenant(user, tenantId, async (tx) => loadVersion(tx, tenantId, id));
  throw new TemplateCatalogueError("TEMPLATE_TEST_SEND_UNAVAILABLE");
}
