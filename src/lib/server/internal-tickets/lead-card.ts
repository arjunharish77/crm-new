import { query, queryOne, type Queryable } from "@/lib/db/query";
import { customFieldsByRecord, listCustomFieldDefinitions } from "@/lib/repositories/custom-field-values-postgres";
import { formatTenantDate, getTenantTimeZone } from "@/lib/server/date-format";
import { maskCustomFieldsForUser, maskFieldsForUser } from "@/lib/server/field-permissions";
import type { LeadCardRow } from "@/lib/internal-tickets/types";
import type { TicketUser } from "@/lib/server/internal-tickets/access";

// The few details of the linked lead a ticket shows to someone who can't open the lead (owner decision 4), and
// the lead details a question starts with. Fields the person's role hides stay hidden in both.

export type TicketLeadField = { key: string; label: string };
const STANDARD: readonly TicketLeadField[] = [
  { key: "name", label: "Name" }, { key: "status", label: "Status" }, { key: "phone", label: "Phone" }, { key: "email", label: "Email" },
  { key: "company", label: "Company" }, { key: "source", label: "Source" }, { key: "ownerId", label: "Owner" },
];

/** The lead details an admin can choose from. */
export async function ticketLeadFields(tenantId: string, client?: Queryable): Promise<TicketLeadField[]> {
  const own = await listCustomFieldDefinitions(tenantId, "LEAD", null, client);
  return [...STANDARD, ...own.map((field) => ({ key: field.key, label: field.label }))];
}

/** The lead as this person may read it, whatever their record access: only for a ticket they can open, or a lead they can. */
async function maskedLead(user: TicketUser, tenantId: string, leadId: string) {
  // A merged lead's tickets are about the lead that was kept.
  const lead = await queryOne<any>(
    `with recursive chain(id, "nextId", step) as (
       select l.id, l."mergedIntoId", 0 from "Lead" l where l."tenantId" = $1 and l.id = $2
       union select l.id, l."mergedIntoId", chain.step + 1 from "Lead" l join chain on l.id = chain."nextId" where l."tenantId" = $1 and chain.step < 20
     ) select l.id, l.name, l.status, l.phone, l.email, l.company, l.source, l."ownerId",
              (select coalesce(nullif(trim(u.name), ''), u.email) from "User" u where u.id = l."ownerId") as "ownerName",
              (select s.label from "LeadStatusDefinition" s where s."tenantId" = l."tenantId" and s.key = public.crm_lead_status_key(l.status) limit 1) as "statusLabel"
         from "Lead" l where l."tenantId" = $1 and l.id = (select id from chain order by step desc limit 1) and l."deletedAt" is null`, [tenantId, leadId]);
  if (!lead) return null;
  const custom = (await customFieldsByRecord(tenantId, "LEAD", [lead.id])).get(lead.id);
  return maskCustomFieldsForUser(user as any, "leads", maskFieldsForUser(user as any, "leads", { ...lead, customFields: custom?.customFields ?? {}, customFieldLabels: custom?.customFieldLabels ?? {} }));
}

function shown(value: unknown, timeZone: string): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (Array.isArray(value)) return value.map((entry) => shown(entry, timeZone)).filter(Boolean).join(", ") || null;
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (value instanceof Date) return formatTenantDate(value, timeZone);
  if (typeof value === "object") return null;
  return String(value);
}
const valueOf = (lead: any, key: string): unknown =>
  key === "ownerId" ? (lead.ownerIdHidden ? null : lead.ownerName) : key === "status" ? (lead.statusHidden ? null : lead.statusLabel ?? lead.status) : STANDARD.some((field) => field.key === key) ? lead[key] : lead.customFields?.[key];

export async function leadCard(user: TicketUser, tenantId: string, leadId: string, keys: readonly string[]): Promise<LeadCardRow[]> {
  if (!keys.length) return [];
  const [lead, fields, timeZone] = await Promise.all([maskedLead(user, tenantId, leadId), ticketLeadFields(tenantId), getTenantTimeZone(tenantId)]);
  if (!lead) return [];
  const labels = new Map(fields.map((field) => [field.key, field.label]));
  return keys.flatMap((key) => {
    const text = labels.has(key) ? shown(valueOf(lead, key), timeZone) : null;
    return text ? [{ label: labels.get(key)!, value: text }] : [];
  });
}

/** What questions start with, from a lead the raiser can open (checked by the caller): { questionId: text }. */
export async function prefilledAnswers(user: TicketUser, tenantId: string, leadId: string, questions: ReadonlyArray<{ id: string; type: string; leadField: string | null }>): Promise<Record<string, unknown>> {
  const wanted = questions.filter((question) => question.leadField && question.type !== "FILE");
  if (!wanted.length) return {};
  const [lead, timeZone] = await Promise.all([maskedLead(user, tenantId, leadId), getTenantTimeZone(tenantId)]);
  if (!lead) return {};
  const out: Record<string, unknown> = {};
  for (const question of wanted) {
    const value = valueOf(lead, question.leadField!);
    if (value === null || value === undefined || value === "") continue;
    if (question.type === "YES_NO") { if (typeof value === "boolean") out[question.id] = value; }
    else if (question.type === "NUMBER") { const number = Number(value); if (Number.isFinite(number)) out[question.id] = number; }
    else if (question.type === "DATE") { const day = /^\d{4}-\d{2}-\d{2}/.exec(value instanceof Date ? value.toISOString() : String(value)); if (day) out[question.id] = day[0]; }
    else { const text = shown(value, timeZone); if (text) out[question.id] = text; }
  }
  return out;
}

/** Of these leads' names, for the raiser's own list and the ticket's link. Hidden names stay hidden. */
export async function leadNames(user: TicketUser, tenantId: string, ids: string[]): Promise<Map<string, string | null>> {
  const rows = ids.length ? await query<any>(`select id, name, "deletedAt" from "Lead" where "tenantId" = $1 and id = any($2::text[])`, [tenantId, ids]) : [];
  return new Map(rows.map((row) => { const masked = maskFieldsForUser(user as any, "leads", { name: row.name }); return [row.id, masked.name ?? null]; }));
}
