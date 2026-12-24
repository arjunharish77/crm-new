import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Queryable } from "@/lib/db/query";
import { createAuditLog, getLeadForTenant } from "@/lib/server/crm";
import { getTenantPhoneSettings } from "@/lib/server/phone";
import { displayPhone } from "@/lib/phone-client";
import { inTenant, requireWhatsApp, WhatsAppError, type WhatsAppUser } from "@/lib/server/whatsapp/access";
import { loadConnection, metaSetupError, openConnectionSecrets, parseInput, setHealth } from "@/lib/server/whatsapp/connections";
import { metaCreateTemplate, metaTemplates } from "@/lib/server/whatsapp/meta-client";
import { VARIABLE_SOURCE, type StepVariable } from "@/lib/whatsapp/automation-step";
import { cleanTemplateValue, draftComponents, draftProblems, metaTemplateRequest, templateBlockedReason, templateFields, type TemplateComponent, type TemplateDraft } from "@/lib/whatsapp/templates";

export type TemplateVariable = StepVariable;

// Templates are approved by Meta. They can be written in Meta and synced, or written in the CRM and
// sent to Meta from here (owner, 23 Dec 2026). The CRM keeps a copy, and an admin says which lead
// field fills each blank; the person sending sees the filled text and can change any value.

export type TemplateRow = {
  id: string; connectionId: string; name: string; language: string; category: "MARKETING" | "UTILITY" | "AUTHENTICATION"; status: string;
  components: TemplateComponent[]; variables: Record<string, TemplateVariable>; isHidden: boolean; syncedAt: Date | null;
};
export const TEMPLATE_COLUMNS = `t.id, t."connectionId", t.name, t.language, t.category, t.status, t.components, t.variables, t."isHidden", t."syncedAt"`;

const CATEGORIES = new Set(["MARKETING", "UTILITY", "AUTHENTICATION"]);
const variableSchema = z.object({ source: z.string().regex(VARIABLE_SOURCE), value: z.string().max(1024).optional() }).strict();
const templateChange = z.object({ variables: z.record(z.string().max(120), variableSchema).optional(), isHidden: z.boolean().optional() }).strict();

export async function syncTemplates(user: WhatsAppUser, connectionId: string) {
  const row = await inTenant(user, async (tx) => loadConnection(tx, await requireWhatsApp(tx, user, "admin"), connectionId));
  if (row.status !== "ACTIVE" || row.provider !== "META") throw new WhatsAppError("CONNECTION_OFF");
  let found: Array<Record<string, unknown>>;
  try {
    found = await metaTemplates(openConnectionSecrets(row), row.accountId);
  } catch (error) {
    const refusal = metaSetupError(error);
    if (refusal.code !== "META_UNAVAILABLE") await inTenant(user, (tx) => setHealth(tx, row.tenantId, connectionId, refusal.code));
    throw refusal;
  }
  const rows = found.map((item) => ({
    externalId: String(item.id ?? ""), name: String(item.name ?? ""), language: String(item.language ?? ""), category: String(item.category ?? "").toUpperCase(),
    status: String(item.status ?? "").toUpperCase(), components: Array.isArray(item.components) ? item.components : [],
  })).filter((item) => /^[A-Za-z0-9_]{1,512}$/.test(item.name) && /^[A-Za-z]{2,3}([_-][A-Za-z0-9]{2,8})?$/.test(item.language) && CATEGORIES.has(item.category) && /^[A-Z][A-Z_]{1,39}$/.test(item.status));
  await inTenant(user, async (tx) => {
    for (const item of rows) {
      await tx.query(
        `insert into public."WhatsAppTemplate" (id, "tenantId", "connectionId", source, "externalId", name, language, category, status, components, "syncedAt")
         values ($1, $2, $3, 'SYNCED', $4, $5, $6, $7, $8, $9, now())
         on conflict ("connectionId", name, language) do update set "externalId" = excluded."externalId", category = excluded.category, status = excluded.status,
           components = excluded.components, "syncedAt" = now(), "updatedAt" = now()`,
        [randomUUID(), row.tenantId, connectionId, item.externalId, item.name, item.language, item.category, item.status, JSON.stringify(item.components)]);
    }
    await tx.query(
      `update public."WhatsAppTemplate" set status = 'REMOVED', "updatedAt" = now()
        where "tenantId" = $1 and "connectionId" = $2 and source = 'SYNCED' and status <> 'REMOVED' and not ((name || '|' || language) = any($3::text[]))`,
      [row.tenantId, connectionId, rows.map((item) => `${item.name}|${item.language}`)]);
    await tx.query(`update public."WhatsAppConnection" set "templatesSyncedAt" = now(), "updatedAt" = now() where "tenantId" = $1 and id = $2`, [row.tenantId, connectionId]);
    await setHealth(tx, row.tenantId, connectionId, null);
  });
  return { synced: rows.length, skipped: found.length - rows.length };
}

const view = (row: TemplateRow) => ({
  id: row.id, connectionId: row.connectionId, name: row.name, language: row.language, category: row.category, status: row.status,
  components: row.components, variables: row.variables, isHidden: row.isHidden, syncedAt: row.syncedAt,
  fields: templateFields(row.components), blockedReason: templateBlockedReason(row),
});

const text = (max: number) => z.string().max(max);
const draftSchema = z.object({
  name: z.string().regex(/^[a-z0-9_]{1,512}$/), language: z.string().regex(/^[a-z]{2,3}(_[A-Z]{2})?$/), category: z.enum(["MARKETING", "UTILITY"]),
  header: text(200).optional(), body: text(4000), footer: text(200).optional(),
  buttons: z.array(z.union([
    z.object({ type: z.literal("QUICK_REPLY"), text: text(100) }).strict(),
    z.object({ type: z.literal("URL"), text: text(100), url: text(2000) }).strict(),
    z.object({ type: z.literal("PHONE_NUMBER"), text: text(100), phone: text(40) }).strict(),
  ])).max(10).optional(),
  examples: z.record(z.string().max(120), text(400)).optional(),
  variables: z.record(z.string().max(120), variableSchema).optional(),
}).strict();

/** Writes a template in the CRM and sends it to Meta for review. Meta's refusal comes back in its own words. */
export async function createTemplate(user: WhatsAppUser, connectionId: string, input: unknown) {
  const { variables, ...draft } = parseInput(draftSchema, input);
  if (draftProblems(draft as TemplateDraft).length) throw new WhatsAppError("TEMPLATE_DRAFT_INVALID");
  const components = draftComponents(draft as TemplateDraft);
  const known = new Set(templateFields(components).map((field) => field.key));
  if (variables && Object.keys(variables).some((key) => !known.has(key))) throw new WhatsAppError("TEMPLATE_VARIABLES_INVALID");
  const row = await inTenant(user, async (tx) => loadConnection(tx, await requireWhatsApp(tx, user, "admin"), connectionId));
  if (row.status !== "ACTIVE" || row.provider !== "META") throw new WhatsAppError("CONNECTION_OFF");
  const outcome = await metaCreateTemplate(openConnectionSecrets(row), row.accountId, metaTemplateRequest(draft as TemplateDraft));
  if (!outcome.ok) {
    if (outcome.unavailable) throw new WhatsAppError("META_UNAVAILABLE");
    return { created: false as const, reason: outcome.message ?? "Meta didn't accept this template." };
  }
  return inTenant(user, async (tx) => {
    const category = CATEGORIES.has(outcome.category) ? outcome.category : draft.category;
    const saved = (await tx.query<{ id: string }>(
      `insert into public."WhatsAppTemplate" (id, "tenantId", "connectionId", source, "externalId", name, language, category, status, components, variables, "updatedBy", "syncedAt")
       values ($1, $2, $3, 'SYNCED', $4, $5, $6, $7, $8, $9, $10, $11, now())
       on conflict ("connectionId", name, language) do update set "externalId" = excluded."externalId", category = excluded.category, status = excluded.status,
         components = excluded.components, variables = excluded.variables, "updatedBy" = excluded."updatedBy", "syncedAt" = now(), "updatedAt" = now()
       returning id`,
      [randomUUID(), row.tenantId, connectionId, outcome.id || null, draft.name, draft.language, category, outcome.status, JSON.stringify(components), JSON.stringify(variables ?? {}), user.id])).rows[0];
    await createAuditLog(user as never, "CREATE", "WHATSAPP_TEMPLATE", saved.id, null, null, { name: draft.name, language: draft.language, category, status: outcome.status }, tx as never);
    return { created: true as const, template: view(await loadTemplate(tx, row.tenantId, saved.id)) };
  });
}

/** Every template, for the settings page. */
export async function listTemplatesForAdmin(user: WhatsAppUser) {
  return inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "admin");
    const rows = (await tx.query<TemplateRow>(`select ${TEMPLATE_COLUMNS} from public."WhatsAppTemplate" t where t."tenantId" = $1 order by t.name, t.language`, [tenantId])).rows;
    return rows.map(view);
  });
}

export async function updateTemplate(user: WhatsAppUser, id: string, input: unknown) {
  const data = parseInput(templateChange, input);
  return inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "admin");
    const row = await loadTemplate(tx, tenantId, id);
    const known = new Set(templateFields(row.components).map((field) => field.key));
    if (data.variables && Object.keys(data.variables).some((key) => !known.has(key))) throw new WhatsAppError("TEMPLATE_VARIABLES_INVALID");
    await tx.query(
      `update public."WhatsAppTemplate" set variables = coalesce($3::jsonb, variables), "isHidden" = coalesce($4, "isHidden"), "updatedBy" = $5, "updatedAt" = now() where "tenantId" = $1 and id = $2`,
      [tenantId, id, data.variables ? JSON.stringify(data.variables) : null, data.isHidden ?? null, user.id]);
    await createAuditLog(user as never, "UPDATE", "WHATSAPP_TEMPLATE", id, null, null, { name: row.name, language: row.language, ...data }, tx as never);
    return view(await loadTemplate(tx, tenantId, id));
  });
}

export async function loadTemplate(client: Queryable, tenantId: string, id: string): Promise<TemplateRow> {
  const row = (await client.query<TemplateRow>(`select ${TEMPLATE_COLUMNS} from public."WhatsAppTemplate" t where t."tenantId" = $1 and t.id = $2`, [tenantId, id])).rows[0];
  if (!row) throw new WhatsAppError("TEMPLATE_UNAVAILABLE");
  return row;
}

const plain = (value: unknown): string => (Array.isArray(value) ? value.map(plain).filter(Boolean).join(", ") : value && typeof value === "object" ? "" : cleanTemplateValue(value));

/** What each mapped blank is for this lead. A field hidden from the user stays empty for them to fill in. */
export function templateValues(variables: Record<string, TemplateVariable>, lead: Record<string, unknown> | null, phone: string): Record<string, string> {
  const name = plain(lead?.name), owner = plain(lead?.ownerName);
  const standard: Record<string, string> = {
    "lead.name": name, "lead.firstName": name.split(" ")[0], "lead.phone": phone, "lead.email": plain(lead?.email), "lead.company": plain(lead?.company),
    "lead.source": plain(lead?.source), "lead.status": plain(lead?.status), "owner.name": owner, "owner.firstName": owner.split(" ")[0],
  };
  const custom = (lead?.customFields ?? {}) as Record<string, unknown>;
  return Object.fromEntries(Object.entries(variables).map(([key, variable]) => {
    if (variable.source === "text") return [key, plain(variable.value)];
    return [key, variable.source in standard ? standard[variable.source] : variable.source.startsWith("lead.") ? plain(custom[variable.source.slice(5)]) : ""];
  }));
}

/** Templates a person can send from one number, with the blanks filled for the lead they're writing to. */
export async function listTemplatesForChat(user: WhatsAppUser, input: { numberId: string; leadId: string | null }) {
  const { rows, settings } = await inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "write");
    return {
      rows: (await tx.query<TemplateRow>(
        `select ${TEMPLATE_COLUMNS} from public."WhatsAppTemplate" t join public."WhatsAppNumber" n on n."connectionId" = t."connectionId" and n."tenantId" = t."tenantId"
          where t."tenantId" = $1 and n.id = $2 and n."isActive" and not t."isHidden" and t.status = 'APPROVED' order by t.name, t.language`, [tenantId, input.numberId])).rows,
      settings: await getTenantPhoneSettings(tenantId, tx),
    };
  });
  const lead = input.leadId ? ((await getLeadForTenant(user as never, input.leadId)) as Record<string, unknown> | null) : null;
  if (input.leadId && !lead) throw new WhatsAppError("LEAD_NOT_FOUND");
  const phone = lead?.phone ? displayPhone(lead.phone, settings.phoneDisplayFormat) : "";
  return rows.map(view).filter((row) => !row.blockedReason).map((row) => ({
    id: row.id, name: row.name, language: row.language, category: row.category, components: row.components, fields: row.fields, values: templateValues(row.variables, lead, phone),
  }));
}
