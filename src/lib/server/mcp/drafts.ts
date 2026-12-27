import { CAMPAIGN_STATUS_GROUPS } from "@/lib/campaign-directory";
import { campaignRightsFor } from "@/lib/communication-campaigns/state-machine";
import { createTemplateSchema, updateDraftSchema, type ContentIssue } from "@/lib/communication-templates/content";
import { extractTemplateTokens, isSystemPlaceholder, type TemplateVariable } from "@/lib/communication-templates/variables";
import { queryOne } from "@/lib/db/query";
import { appBaseUrlString } from "@/lib/app-url";
import { CommGateError } from "@/lib/server/comm-gates";
import { campaignErrorMessage, CampaignServiceError, createCampaign, getCampaign, updateCampaign } from "@/lib/server/communication-campaigns";
import {
  createTemplate, getTemplateVariableCatalogue, getTemplateVersion, listApprovedTemplateVersions, listTemplateCatalogue, readApprovedTemplateVersion, TEMPLATE_ERROR_MESSAGES, TemplateCatalogueError, updateDraftVersion,
} from "@/lib/server/communication-template-catalogue";
import type { McpCaller } from "@/lib/server/mcp/access";
import { countTabs, openViews, viewUrl } from "@/lib/server/mcp/views";
import { ToolError } from "@/mcp/types";

// Email templates and email campaigns for AI apps: reading them, and writing DRAFTS. Nothing in this file
// submits, approves, schedules, sends or tests, and the two functions that change something check first that
// it is still a draft: the CRM's own campaign update would quietly take an approved or scheduled campaign
// back to a draft, which stops a send that people are waiting for.

type User = McpCaller["user"];
type People = { caller: McpCaller; reader: User; writer: User };

export const isAdmin = (user: User) => user.isTenantAdmin === true || user.isPlatformAdmin === true;
/** The CRM's template picker: workspace admins, and people who may make email campaigns. */
export const mayReadTemplates = (user: User) => isAdmin(user) || campaignRightsFor(user as never).manage;
export const mayWriteCampaigns = (user: User) => campaignRightsFor(user as never).manage;
export const mayReadCampaigns = (user: User) => isAdmin(user) || campaignRightsFor(user as never).manage || campaignRightsFor(user as never).approve;

const page = (path: string, id: string) => `${appBaseUrlString()}/dashboard/communications/${path}/${encodeURIComponent(id)}`;
export const templateUrl = (id: string) => page("templates", id);

const nothingSaved = (why: string) => new ToolError(`Nothing was saved: ${why}`);

/** What is wrong with a template's content, in words. The codes are the CRM's (communication-templates, communication-html). */
function issueWords({ code, location, key, message }: ContentIssue): string {
  const where = location.startsWith("subject") ? "the subject" : location.startsWith("htmlBody") ? "the HTML" : location.startsWith("textBody") ? "the text" : "the template";
  if (code === "COMPLIANCE_PLACEHOLDER_REQUIRED") return key === "system.unsubscribe_url" ? 'marketing HTML needs an unsubscribe link: a link whose address is exactly {{system.unsubscribe_url}}' : "marketing HTML needs the postal address: put {{system.postal_address}} in the footer";
  if (code === "SUBJECT_REQUIRED") return "an email needs a subject";
  if (code === "TEXT_REQUIRED") return "an email needs a plain-text version";
  if (code === "SNIPPET_UNKNOWN") return `there is no saved snippet {{${key}}}`;
  if (code === "TEMPLATE_VARIABLE_NOT_ALLOWED") return `${key ? `{{${key}}}` : "a merge field"} can't be used in that place in ${where}`;
  if (code === "TEMPLATE_VARIABLE_URL_POSITION") return "a merge field can't be part of a link's address, except in its query";
  if (code === "TEMPLATE_VARIABLE_FIELD_FORBIDDEN" || code === "TEMPLATE_VARIABLE_FIELD_UNKNOWN") return `the merge field {{${key}}} can't be used by this account`;
  return message && /\s/.test(message) ? message.replace(/\.$/, "") : `${where} has something an email can't hold`;
}

/** Runs one of the CRM's functions; its own refusals come back in words, everything else as it is. */
async function inWords<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof TemplateCatalogueError) {
      if (error.code === "TEMPLATE_NOT_FOUND" || error.code === "FORBIDDEN") throw new Error(error.code);
      if (error.code === "TEMPLATE_READ_FORBIDDEN") throw new Error("FORBIDDEN");
      if (error.issues.length) throw nothingSaved(`${[...new Set(error.issues.slice(0, 8).map(issueWords))].join("; ")}.`);
      throw new ToolError(TEMPLATE_ERROR_MESSAGES[error.code]);
    }
    if (error instanceof CampaignServiceError) {
      if (["CAMPAIGN_NOT_FOUND", "FORBIDDEN"].includes(error.code)) throw new Error(error.code);
      throw new ToolError(campaignErrorMessage(error));
    }
    if (error instanceof CommGateError) throw error.code === "FORBIDDEN" ? new Error("FORBIDDEN") : new ToolError("Email campaigns can't be used in this workspace just now: they are switched off, or paused.");
    throw error;
  }
}

// --- Email templates ---

const TEMPLATE_STATUS: Record<string, string> = { DRAFT: "Draft", PENDING_APPROVAL: "Waiting for approval", APPROVED: "Approved", REJECTED: "Rejected" };
const templateStatus = (status: string) => TEMPLATE_STATUS[status] ?? "Not a draft";
const LONGEST_SHOWN = 40_000;

/** The fields a merge field can take now. Custom fields are in the CRM's list too, but a send doesn't fill them in yet. */
async function mergeFields(reader: User) {
  return (await getTemplateVariableCatalogue(reader as never)).filter((field) => !field.custom);
}

export async function listTemplates(reader: User, search: string | undefined) {
  const admin = isAdmin(reader);
  const rows = await inWords<Array<Record<string, any>>>(() => (admin ? listTemplateCatalogue(reader as never, { channel: "EMAIL" }) : listApprovedTemplateVersions(reader as never)));
  const word = search?.toLowerCase();
  return {
    templates: rows.filter((row) => !word || `${row.name} ${row.subject ?? ""}`.toLowerCase().includes(word))
      .map((row) => ({ id: row.id, name: row.name, version: row.version, status: templateStatus(row.approvalStatus ?? "APPROVED"), subject: row.subject, purpose: row.purpose, updatedAt: row.updatedAt })),
    mergeFields: admin ? (await inWords(() => mergeFields(reader))).map((field) => ({ write: `{{${field.fieldId}}}`, means: field.label })) : [],
  };
}

/** One email template as this person may read it: an admin any version, others an approved one as a preview. */
export async function openTemplate(reader: User, id: string): Promise<Record<string, any>> {
  if (!isAdmin(reader)) {
    const { template, preview } = await inWords(() => readApprovedTemplateVersion(reader as never, id)) as { template: Record<string, any>; preview: Record<string, any> };
    return { ...template, channel: "EMAIL", isActive: true, approvalStatus: "APPROVED", subject: preview.subject ?? template.subject, textBody: preview.text ?? "", htmlBody: null, variables: [], canChange: false };
  }
  const template = await inWords(() => getTemplateVersion(reader as never, id));
  if (template.channel !== "EMAIL") throw new Error("TEMPLATE_NOT_FOUND");
  return { ...template, canChange: !(await whyFixed(reader, template)) };
}

export function templateShape(row: Record<string, any>) {
  const long = [row.textBody, row.htmlBody].some((text) => typeof text === "string" && text.length > LONGEST_SHOWN);
  const shown = (text: unknown) => (typeof text === "string" && text && text.length <= LONGEST_SHOWN ? text : null);
  return {
    id: row.id, name: row.name, version: row.version, status: templateStatus(row.approvalStatus), purpose: row.purpose, subject: row.subject, text: shown(row.textBody),
    html: row.editorType === "custom_html" ? shown(row.htmlBody) : null, madeInBuilder: row.editorType === "blocks" || row.editorType === "rich_text" || null,
    mergeFields: (row.variables as TemplateVariable[]).map((variable) => ({ write: `{{${variable.key}}}`, fallback: variable.default ?? null })),
    archived: row.isActive === false || null, canChange: row.canChange === true, updatedAt: row.updatedAt, url: templateUrl(row.id),
    // Cut text sent back would replace the whole email.
    note: long ? "Part of this email is too long to give here. Open it in the CRM." : null,
  };
}

/** Why a template can't be changed here, or null. */
async function whyFixed(user: User, template: { id: string; approvalStatus: string; isActive: boolean; usedAt: string | null; editorType: string }): Promise<string | null> {
  if (template.isActive === false) return "this template is archived.";
  if (template.approvalStatus !== "DRAFT" || template.usedAt) return "this template isn't a draft any more, or it has been used. A person makes a new version of it in the CRM.";
  if (template.editorType !== "plain" && template.editorType !== "custom_html") return "this template was made in the email builder and is changed there.";
  // A workspace that doesn't ask for approval can send a draft, and the older ways to send don't mark it as used.
  const used = await queryOne(
    `select 1 as used where exists (select 1 from "CommunicationOutbox" where "tenantId" = $1 and "templateId" = $2)
       or exists (select 1 from "MarketingCampaign" where "tenantId" = $1 and "templateId" = $2 and status <> 'DRAFT')
       or exists (select 1 from "MarketingCampaignStep" s join "MarketingCampaign" c on c.id = s."campaignId" and c."tenantId" = s."tenantId" where s."tenantId" = $1 and s."templateId" = $2 and c.status <> 'DRAFT')`,
    [user.tenantId, template.id]);
  return used ? "this template is already used by a message or a campaign. A person makes a new version of it in the CRM." : null;
}

export type TemplateInput = { templateId?: string; name?: string; purpose?: string; subject?: string; text?: string; html?: string; fallbacks?: Array<{ field: string; text: string }> };

/** Every merge field in the email, tied to the CRM's field of that name. One the CRM doesn't know is named. */
async function variablesOf(reader: User, parts: Array<string | null | undefined>, own: readonly TemplateVariable[], fallbacks: NonNullable<TemplateInput["fallbacks"]>): Promise<TemplateVariable[]> {
  const found = parts.map((part) => extractTemplateTokens(part ?? ""));
  if (found.some((part) => part.syntaxError)) throw nothingSaved("a merge field isn't written properly. It looks like {{lead_name}}, in small letters.");
  const keys = [...new Set(found.flatMap((part) => part.keys))].filter((key) => !isSystemPlaceholder(key));
  const fields = await inWords(() => mergeFields(reader));
  const known = new Map<string, TemplateVariable>([
    ...fields.map((field) => [field.fieldId, { key: field.fieldId, source: field.source, fieldId: field.fieldId, label: field.label, required: false }] as const),
    ...own.map((variable) => [variable.key, variable] as const),
  ]);
  const unknown = keys.filter((key) => !known.has(key));
  if (unknown.length) throw nothingSaved(`the CRM has no merge field ${unknown.slice(0, 10).map((key) => `{{${key.slice(0, 60)}}}`).join(", ")}. It has ${fields.map((field) => `{{${field.fieldId}}}`).join(", ")}.`);
  const instead = new Map(fallbacks.map((entry) => [entry.field, entry.text]));
  const unused = [...instead.keys()].filter((key) => !keys.includes(key));
  if (unused.length) throw nothingSaved(`there is a fallback for ${unused.map((key) => `{{${key}}}`).join(", ")}, which the email doesn't use.`);
  return keys.map((key) => ({ ...known.get(key)!, ...(instead.has(key) ? { default: instead.get(key) } : {}) }));
}

/** Makes a draft template, or changes one that is still a draft. Answers with its id and what the CRM took out of the HTML. */
export async function saveTemplateDraft({ reader, writer }: People, input: TemplateInput): Promise<{ id: string; removed: string[] }> {
  const current = input.templateId ? await inWords(() => getTemplateVersion(writer as never, input.templateId!)) : null;
  if (current && current.channel !== "EMAIL") throw new Error("TEMPLATE_NOT_FOUND");
  if (current && input.name && input.name !== current.name) throw nothingSaved("a template is renamed in the CRM, because all its versions change with it.");
  if (!current && !(input.name && input.subject && input.text)) throw nothingSaved("a new template needs a name, a subject and a text.");
  const fixed = current && await whyFixed(writer, current);
  if (fixed) throw nothingSaved(fixed);

  const own = (current?.variables ?? []) as TemplateVariable[];
  const [subject, textBody, htmlBody] = [input.subject ?? current?.subject, input.text ?? current?.textBody, input.html ?? (current?.editorType === "custom_html" ? current.htmlBody : null)];
  const content = {
    editorType: htmlBody ? "custom_html" : "plain", purpose: input.purpose ?? current?.purpose ?? "MARKETING", subject, textBody, ...(htmlBody ? { htmlBody } : {}),
    variables: await variablesOf(reader, [subject, textBody, htmlBody], own, input.fallbacks ?? []), description: current?.description ?? null,
  };
  const parsed = current ? updateDraftSchema.safeParse({ ...content, expectedContentHash: current.contentHash }) : createTemplateSchema.safeParse({ ...content, channel: "EMAIL", name: input.name });
  if (!parsed.success) throw nothingSaved(`check the ${[...new Set(parsed.error.issues.map((issue) => (issue.path[0] === "variables" ? "fallbacks" : String(issue.path[0] ?? "input"))))].join(", ")}. The name and subject are one line, and a fallback is plain text.`);
  const saved = await inWords(() => (current ? updateDraftVersion(writer as never, current.id, parsed.data as never) : createTemplate(writer as never, parsed.data as never)));
  return { id: saved!.template.id, removed: saved!.warnings.filter((warning) => warning.code === "HTML_SANITIZED").map((warning) => warning.message ?? "Some HTML was removed or rewritten.") };
}

// --- Email campaigns ---

export const campaignStatus = (status: string) => CAMPAIGN_STATUS_GROUPS.find((group) => group.statuses.includes(status))?.label ?? "Draft";

/** One email campaign. A message campaign made on the older page is only named to the people who can open it there. */
async function readCampaign(user: User, id: string) {
  try {
    return (await getCampaign(user as never, id)).campaign;
  } catch (error) {
    if (error instanceof CampaignServiceError && error.code === "CAMPAIGN_ENGINE_MISMATCH" && !isAdmin(user)) throw new Error("CAMPAIGN_NOT_FOUND");
    return inWords(() => Promise.reject(error));
  }
}

/** Who a campaign goes to. A view this account can't open is not named. */
async function audienceOf({ caller, reader }: Omit<People, "writer">, audience: any) {
  if (!audience) return null;
  if (audience.type === "LEAD_LIST") return { from: "A lead list" };
  if (audience.type !== "SAVED_VIEW") return { from: "Filters set in the campaign" };
  const view = (await openViews(reader)).find((item) => item.id === audience.savedViewId);
  if (!view) return { from: "A view this account can't open" };
  const tab = audienceTab(view, audience.module ?? "LEADS");
  const [count] = tab ? await countTabs(caller, reader, [tab]) : [null];
  return { from: "A view", view: { id: view.id, name: view.name, tab: tab?.name ?? null, url: viewUrl(view.id, tab?.id) }, recordsThisPersonSees: count && "total" in count ? count.total : null, note: count && "note" in count ? count.note : null };
}

/** The tab the CRM takes: the view's first one of these records (communication-audience-records.ts). */
const audienceTab = (view: Record<string, any>, records: string) => (view.tabs as Array<Record<string, any>>).find((tab) => tab.module === records) ?? null;

async function campaignTemplate(reader: User, id: string) {
  return openTemplate(reader, id).catch((error) => {
    if (error instanceof Error && ["TEMPLATE_NOT_FOUND", "FORBIDDEN"].includes(error.message)) return null;
    throw error;
  });
}

export async function openCampaign(people: Omit<People, "writer">, id: string) {
  const campaign = await readCampaign(people.reader, id);
  const template = campaign.templateId ? await campaignTemplate(people.reader, campaign.templateId) : null;
  const draft = campaign.status === "DRAFT";
  const toDo = !draft ? [] : [
    !campaign.subject && "a subject", !campaign.templateId && !campaign.body.trim() && "a text or a template", !campaign.audience && "who it goes to", !campaign.senderIdentityId && "the sender, chosen in the CRM",
    template && template.approvalStatus !== "APPROVED" && "approval of its template",
  ].filter(Boolean);
  return {
    id: campaign.id, name: campaign.name, status: campaignStatus(campaign.status), notes: campaign.description, subject: campaign.subject,
    template: campaign.templateId ? (template ? { id: template.id, name: template.name, status: templateStatus(template.approvalStatus) } : { name: "A template this account can't open" }) : null,
    text: campaign.templateId ? null : campaign.body, audience: await audienceOf(people, campaign.audience), sendAt: campaign.scheduledAt, repeats: campaign.recurrence ? true : null,
    canChange: draft && mayWriteCampaigns(people.reader), stillToDo: toDo, updatedAt: campaign.updatedAt, url: page("campaigns", campaign.id),
  };
}

export type CampaignInput = { campaignId?: string; name?: string; notes?: string; templateId?: string; subject?: string; text?: string; audienceView?: string; audienceRecords?: "LEADS" | "OPPORTUNITIES" };

/** Makes a draft email campaign, or changes one that is still a draft. Dates, sender and sending stay with people. */
export async function saveCampaignDraft({ reader, writer }: People, input: CampaignInput): Promise<string> {
  const current = input.campaignId ? await readCampaign(writer, input.campaignId) : null;
  if (current && current.status !== "DRAFT") throw nothingSaved("this campaign isn't a draft any more. A person changes it in the CRM.");
  if (!current && !input.name) throw nothingSaved("a new campaign needs a name.");
  if (input.templateId && (input.text !== undefined || input.subject !== undefined)) throw nothingSaved("a campaign with a template takes its subject and text from the template. Give one or the other.");

  const change: Record<string, unknown> = { ...(input.name ? { name: input.name } : {}), ...(input.notes !== undefined ? { description: input.notes || null } : {}) };
  if (input.templateId) {
    const template = await openTemplate(reader, input.templateId);
    if (template.isActive === false || template.approvalStatus === "REJECTED") throw nothingSaved("that template is archived or was rejected.");
    if (template.purpose !== "MARKETING") throw nothingSaved("a campaign needs a marketing template, and that one has another purpose.");
    Object.assign(change, { templateId: template.id, subject: template.subject, body: "" });
  } else if (input.subject !== undefined || input.text !== undefined) {
    if (current?.templateId && !(input.subject && input.text)) throw nothingSaved("this campaign uses a template. To write the email here instead, give both a subject and a text.");
    // The send fills in merge fields only for a template; here they would stop it.
    if (/\{\{|\}\}/.test(`${input.subject ?? ""}${input.text ?? ""}`)) throw nothingSaved("merge fields work only in a template. Save the email with save_email_template_draft and use that template.");
    Object.assign(change, { templateId: null, ...(input.subject !== undefined ? { subject: input.subject } : {}), ...(input.text !== undefined ? { body: input.text } : {}) });
  }
  if (input.audienceView) {
    const records = input.audienceRecords ?? "LEADS";
    const view = (await openViews(reader)).find((item) => item.id === input.audienceView);
    if (!view) throw new Error("VIEW_NOT_FOUND");
    if (!audienceTab(view, records)) throw nothingSaved(`that view has no tab of ${records.toLowerCase()}.`);
    change.audience = { type: "SAVED_VIEW", savedViewId: view.id, module: records };
  } else if (input.audienceRecords) throw nothingSaved("say which view the campaign goes to.");
  if (!Object.keys(change).length) throw new ToolError("Say what to change.");

  // The lock number is the one read above, so a campaign somebody submitted in between is refused, not reopened.
  const saved = await inWords(() => (current ? updateCampaign(writer as never, current.id, { ...change, expectedLockVersion: current.lockVersion }, { anyTemplate: true }) : createCampaign(writer as never, change, { anyTemplate: true })));
  return saved.campaign.id;
}
