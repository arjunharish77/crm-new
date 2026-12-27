import type { Queryable } from "@/lib/db/query";
import { displayPhone } from "@/lib/phone-client";
import { canUseModule } from "@/lib/module-access";
import { loadCustomFieldValues } from "@/lib/repositories/custom-field-values-postgres";
import { formatTenantDate, getTenantTimeZone, zonedWallClockToUTC } from "@/lib/server/date-format";
import { isLeadPhoneHiddenFor } from "@/lib/server/field-permissions";
import { getTenantPhoneSettings } from "@/lib/server/phone";
import { isFieldHidden } from "@/lib/server/record-privacy";
import { applyRecordScopeClause } from "@/lib/server/record-scope";
import { leadOpenSql, WhatsAppError, type WhatsAppUser } from "@/lib/server/whatsapp/access";
import {
  blankRules, isMergeSource, isStandardSource, pickOpportunity, sourcePermission, sourcesOfDefaults, STANDARD_MERGE_FIELDS, usesOpportunity, valuesFromDefaults, valuesFromPerson,
  type BlankRule, type BlankTemplate, type MergeField, type MergeValues,
} from "@/lib/whatsapp/blanks";
import { cleanTemplateValue, parseExpiry, type FileValue, type TemplateValue } from "@/lib/whatsapp/templates";

// The values behind a template's blanks (W12, W13): what each field holds for a lead, its opportunity, its
// owner, the sender and the workspace; which of them a person may not see; and which opportunity is meant.
// The rules themselves are in src/lib/whatsapp/blanks.ts. Every function runs in the caller's transaction,
// already inside one workspace.

const KEY = /^[A-Za-z0-9_]{1,100}$/;
/** A stored value as one line of a message: a list joined, anything that isn't text left out. */
export const plainValue = (value: unknown): string => (Array.isArray(value) ? value.map(plainValue).filter(Boolean).join(", ") : value && typeof value === "object" && !(value instanceof Date) ? "" : cleanTemplateValue(value instanceof Date ? value.toISOString() : value));

/** Every field a blank can read: the built-in ones, then the workspace's custom lead and opportunity fields. */
export async function mergeCatalogue(tx: Queryable, tenantId: string): Promise<MergeField[]> {
  const custom = (await tx.query<{ key: string; label: string | null; object: string }>(
    `select fd.key, fd.label, od.name as object from "FieldDefinition" fd join "ObjectDefinition" od on od.id = fd."objectId" and od."tenantId" = fd."tenantId"
      where fd."tenantId" = $1 and od.name in ('lead', 'opportunity') and fd."isCustom" = true and fd."deletedAt" is null and fd."isActive" = true
      order by od.name, fd."order", fd."createdAt"`, [tenantId])).rows;
  const fields: MergeField[] = [...STANDARD_MERGE_FIELDS];
  const seen = new Set(fields.map((field) => field.source));
  for (const row of custom) {
    const source = `${row.object}.${row.key}`;
    // A custom field named like a built-in one (or twice, for two opportunity types) is offered once.
    if (!KEY.test(row.key) || seen.has(source)) continue;
    seen.add(source);
    fields.push({ source, label: row.label?.trim() || row.key, group: row.object === "lead" ? "Lead" : "Opportunity" });
  }
  // Each group together, in the order of the built-in list.
  const order = ["Lead", "Opportunity", "Lead's owner", "Sender", "Workspace"];
  return fields.map((field, index) => ({ field, index })).sort((a, b) => order.indexOf(a.field.group) - order.indexOf(b.field.group) || a.index - b.index).map((item) => item.field);
}

export type OpenOpportunity = { id: string; leadId: string; title: string | null; typeId: string | null; type: string | null; stage: string | null };

const OPPORTUNITY_FROM = `from "Opportunity" o left join "StageDefinition" sd on sd.id = o."stageId" and sd."tenantId" = o."tenantId" left join "OpportunityType" ot on ot.id = o."opportunityTypeId" and ot."tenantId" = o."tenantId"`;
const OPPORTUNITY_LIVE = `o."tenantId" = $1 and o."deletedAt" is null and o."mergedIntoId" is null`;
const OPPORTUNITY_OPEN = `${OPPORTUNITY_LIVE} and not coalesce(sd."isClosed", false)`;

/**
 * The open opportunities of these leads, the one changed most recently first. With `user`, only the
 * ones that person may open (record access and the opportunity types their permissions allow).
 */
export async function openOpportunities(tx: Queryable, tenantId: string, leadIds: string[], user: WhatsAppUser | null): Promise<OpenOpportunity[]> {
  if (!leadIds.length) return [];
  const values: unknown[] = [tenantId, leadIds];
  const where = [OPPORTUNITY_OPEN, `o."leadId" = any($2::text[])`];
  if (user) applyRecordScopeClause(where, values, user as never, "OPPORTUNITY", 1, "o");
  return (await tx.query<OpenOpportunity>(
    `select o.id, o."leadId", o.title, o."opportunityTypeId" as "typeId", ot.name as type, sd.name as stage ${OPPORTUNITY_FROM} where ${where.join(" and ")} order by o."updatedAt" desc, o.id limit 2000`, values)).rows;
}

/** One opportunity of this lead that the person may open, open or closed; null when there is none. */
async function opportunityOfLead(tx: Queryable, tenantId: string, leadId: string, id: string, user: WhatsAppUser | null): Promise<OpenOpportunity | null> {
  const values: unknown[] = [tenantId, leadId, id];
  const where = [OPPORTUNITY_LIVE, `o."leadId" = $2`, `o.id = $3`];
  if (user) applyRecordScopeClause(where, values, user as never, "OPPORTUNITY", 1, "o");
  return (await tx.query<OpenOpportunity>(`select o.id, o."leadId", o.title, o."opportunityTypeId" as "typeId", ot.name as type, sd.name as stage ${OPPORTUNITY_FROM} where ${where.join(" and ")}`, values)).rows[0] ?? null;
}

type LeadLike = Record<string, unknown> & { id: unknown };
type Person = { id: string; name: string | null; email: string | null; phone: string | null };
type OpportunityRow = { id: string; leadId: string; title: string | null; amount: string | number | null; expectedCloseDate: Date | null; priority: string | null; stage: string | null; type: string | null };

/**
 * What every asked-for source holds, for each of these leads (by lead id). These are the real values,
 * as the customer gets them: what a person may see of them is decided by `hiddenSources`.
 * `opportunities`: the opportunity of each lead (by lead id; none: its opportunity blanks are empty), or
 * "LATEST_OPEN" for the open opportunity changed most recently (campaigns, automations on a lead).
 * `senderId`: the person sending; without one (a campaign, an automation) the lead's owner stands in.
 */
export async function loadMergeValues(tx: Queryable, tenantId: string, input: {
  leads: LeadLike[]; sources: Iterable<string>; senderId?: string | null; opportunities: ReadonlyMap<string, string | null> | "LATEST_OPEN";
}): Promise<Map<string, MergeValues>> {
  const need = [...new Set([...input.sources].filter(isMergeSource))];
  const any = (prefix: string) => need.some((source) => source.startsWith(prefix));
  const custom = (prefix: string) => need.filter((source) => source.startsWith(prefix) && !isStandardSource(source)).map((source) => source.slice(prefix.length));
  const out = new Map<string, MergeValues>();
  if (!need.length) { for (const lead of input.leads) out.set(String(lead.id), {}); return out; }
  const ids = input.leads.map((lead) => String(lead.id)).filter(Boolean);
  const format = need.some((source) => source.endsWith(".phone")) ? (await getTenantPhoneSettings(tenantId, tx)).phoneDisplayFormat : undefined;
  const phone = (value: unknown) => (value ? displayPhone(String(value), format) : "");
  const leadCustom = custom("lead.").length && ids.length ? await loadCustomFieldValues(tenantId, "LEAD", ids, tx) : new Map<string, Record<string, unknown>>();

  const wantOwner = any("owner.") || (any("sender.") && !input.senderId);
  const personIds = [...new Set([...(wantOwner ? input.leads.map((lead) => lead.ownerId) : []), any("sender.") ? input.senderId : null].filter((id): id is string => typeof id === "string" && !!id))];
  const people = new Map(personIds.length ? (await tx.query<Person>(`select id, name, email, phone from "User" where "tenantId" = $1 and id = any($2::text[])`, [tenantId, personIds])).rows.map((row) => [row.id, row]) : []);
  const workspace = need.includes("workspace.name") ? plainValue((await tx.query<{ name: string | null }>(`select name from "Tenant" where id = $1`, [tenantId])).rows[0]?.name) : "";

  const opportunities = new Map<string, OpportunityRow>();
  let opportunityCustom = new Map<string, Record<string, unknown>>();
  let timeZone: string | undefined;
  if (any("opportunity.") && ids.length) {
    const columns = `o.id, o."leadId", o.title, o.amount, o."expectedCloseDate", o.priority, sd.name as stage, ot.name as type`;
    const rows = input.opportunities === "LATEST_OPEN"
      ? (await tx.query<OpportunityRow>(`select distinct on (o."leadId") ${columns} ${OPPORTUNITY_FROM} where ${OPPORTUNITY_OPEN} and o."leadId" = any($2::text[]) order by o."leadId", o."updatedAt" desc, o.id`, [tenantId, ids])).rows
      : (await tx.query<OpportunityRow>(`select ${columns} ${OPPORTUNITY_FROM} where ${OPPORTUNITY_LIVE} and o."leadId" = any($2::text[]) and o.id = any($3::text[])`,
          [tenantId, ids, [...input.opportunities.values()].filter((id): id is string => !!id)])).rows;
    for (const row of rows) if (input.opportunities === "LATEST_OPEN" || input.opportunities.get(row.leadId) === row.id) opportunities.set(row.leadId, row);
    if (custom("opportunity.").length && opportunities.size) opportunityCustom = await loadCustomFieldValues(tenantId, "OPPORTUNITY", [...opportunities.values()].map((row) => row.id), tx);
    if (need.includes("opportunity.expectedCloseDate")) timeZone = await getTenantTimeZone(tenantId, tx);
  }

  const personValues = (prefix: string, person: Person | undefined): MergeValues => {
    const name = plainValue(person?.name);
    return { [`${prefix}.name`]: name, [`${prefix}.firstName`]: name.split(" ")[0] ?? "", [`${prefix}.email`]: plainValue(person?.email), [`${prefix}.phone`]: phone(person?.phone) };
  };
  for (const lead of input.leads) {
    const id = String(lead.id);
    const name = plainValue(lead.name);
    const owner = typeof lead.ownerId === "string" ? people.get(lead.ownerId) : undefined;
    const opportunity = opportunities.get(id);
    const amount = opportunity?.amount === null || opportunity?.amount === undefined || opportunity.amount === "" ? "" : Number(opportunity.amount);
    const all: MergeValues = {
      "lead.name": name, "lead.firstName": name.split(" ")[0] ?? "", "lead.phone": phone(lead.phone), "lead.email": plainValue(lead.email), "lead.company": plainValue(lead.company),
      "lead.source": plainValue(lead.source), "lead.status": plainValue(lead.status),
      ...personValues("owner", owner), ...personValues("sender", input.senderId ? people.get(input.senderId) : owner),
      "workspace.name": workspace,
      "opportunity.title": plainValue(opportunity?.title), "opportunity.type": plainValue(opportunity?.type), "opportunity.stage": plainValue(opportunity?.stage),
      "opportunity.amount": typeof amount === "number" && Number.isFinite(amount) ? amount.toLocaleString("en-IN", { maximumFractionDigits: 2 }) : "",
      "opportunity.expectedCloseDate": opportunity?.expectedCloseDate ? plainValue(formatTenantDate(opportunity.expectedCloseDate, timeZone)) : "",
      "opportunity.priority": plainValue(opportunity?.priority),
    };
    for (const key of custom("lead.")) all[`lead.${key}`] = plainValue(leadCustom.get(id)?.[key]);
    for (const key of custom("opportunity.")) all[`opportunity.${key}`] = plainValue(opportunity ? opportunityCustom.get(opportunity.id)?.[key] : null);
    out.set(id, Object.fromEntries(need.map((source) => [source, all[source] ?? ""])));
  }
  return out;
}

/** The sources this person may not see (field permissions). `opportunityTypeId`: the opportunity's type, when one is meant. */
export function hiddenSources(user: WhatsAppUser, sources: Iterable<string>, opportunityTypeId?: string | null): Set<string> {
  const hidden = new Set<string>();
  for (const source of sources) {
    const needs = sourcePermission(source);
    if (!needs) continue;
    const secret = needs.module === "leads"
      ? isFieldHidden(user as never, "leads", needs.field) || (needs.field === "phone" && isLeadPhoneHiddenFor(user as never))
      // Without a known type, a field hidden for any type counts as hidden.
      : isFieldHidden(user as never, "opportunities", needs.field, opportunityTypeId ?? undefined);
    if (secret) hidden.add(source);
  }
  return hidden;
}

/** The lead's fields an opportunity has as its own (owner decision, 27 Dec 2026): the student's name, phone and email. */
const ALSO_THE_OPPORTUNITYS = new Set(["lead.name", "lead.firstName", "lead.phone", "lead.email"]);
/**
 * Of these sources, the ones closed to someone who can't open the lead: its other fields and its owner's.
 * `opportunityOpen`: the opportunity the values are read from is one they can open.
 */
export const closedLeadSources = (sources: Iterable<string>, opportunityOpen: boolean): string[] =>
  [...sources].filter((source) => (source.startsWith("lead.") && !ALSO_THE_OPPORTUNITYS.has(source)) || source.startsWith("owner.") || (!opportunityOpen && source.startsWith("opportunity.")));

export type ChatBlankContext = {
  values: MergeValues; hidden: Set<string>;
  /** The lead's open opportunities this person may open, newest change first, and the one the values were read from. */
  opportunities: Array<{ id: string; name: string }>; opportunityId: string | null;
  /** Several open opportunities and none chosen yet: opportunity blanks are empty until the sender chooses. */
  mustChoose: boolean;
};

/**
 * Everything a person's template form needs for one lead: the values, which of them are hidden from this
 * person, and the opportunity (W13). The caller has already checked that the person may write to the lead;
 * who does so from an opportunity, with the lead itself closed, gets its fields (not the student's name, phone and email) as hidden ones.
 * `opportunityId`: the opportunity the chat was opened from, or the one the sender chose.
 */
export async function chatBlankContext(tx: Queryable, user: WhatsAppUser, tenantId: string, input: { leadId: string | null; opportunityId?: string | null; sources: Iterable<string> }): Promise<ChatBlankContext> {
  const sources = [...new Set([...input.sources].filter(isMergeSource))];
  const asked: unknown[] = [tenantId, input.leadId];
  const lead = input.leadId ? (await tx.query<LeadLike & { leadOpen?: boolean }>(`select ld.*, ${leadOpenSql(user, asked, "ld.id")} as "leadOpen" from "Lead" ld where ld."tenantId" = $1 and ld.id = $2 and ld."deletedAt" is null`, asked)).rows[0] ?? null : null;
  // Someone whose role doesn't reach opportunities has none to send about: their opportunity blanks take the fallback.
  const reaches = canUseModule(user as never, "opportunities", "read");
  const open = reaches && lead && input.leadId ? await openOpportunities(tx, tenantId, [input.leadId], user) : [];
  let given: OpenOpportunity | null = null;
  if (input.opportunityId) {
    given = reaches && lead && input.leadId ? open.find((row) => row.id === input.opportunityId) ?? (await opportunityOfLead(tx, tenantId, input.leadId, input.opportunityId, user)) : null;
    if (!given) throw new WhatsAppError("OPPORTUNITY_NOT_FOUND");
  }
  const picked = pickOpportunity({ open: open.map((row) => row.id), given: given?.id ?? null, who: "person" });
  const chosen = given ?? open.find((row) => row.id === picked.id) ?? null;
  const id = lead ? String(lead.id) : "";
  const values = (await loadMergeValues(tx, tenantId, { leads: [lead ?? { id }], sources, senderId: user.id, opportunities: new Map([[id, chosen?.id ?? null]]) })).get(id) ?? {};
  // The list to choose from: the open ones, and the one the chat was opened from when that one is closed.
  const listed = given && !open.some((row) => row.id === given!.id) ? [given, ...open] : open;
  const hides = (row: OpenOpportunity, field: string) => isFieldHidden(user as never, "opportunities", field, row.typeId ?? undefined);
  const hidden = hiddenSources(user, sources, chosen?.typeId ?? null);
  if (lead?.leadOpen === false) for (const source of closedLeadSources(sources, true)) hidden.add(source);
  return {
    values, hidden,
    opportunities: listed.map((row) => ({ id: row.id, name: (hides(row, "title") ? "" : row.title?.trim()) || [hides(row, "opportunityTypeId") ? null : row.type, hides(row, "stageId") ? null : row.stage].filter(Boolean).join(" · ") || "Opportunity" })),
    opportunityId: chosen?.id ?? null, mustChoose: picked.mustChoose,
  };
}

/**
 * The values a person's template message goes out with (W12): locked blanks from their defaults, open
 * ones from what the person typed. Refuses a changed locked blank, a blank with no value, a template
 * that isn't set up, and a template with an opportunity blank while the sender still has to choose.
 */
export async function personTemplateValues(tx: Queryable, user: WhatsAppUser, tenantId: string, template: BlankTemplate, input: { leadId: string | null; given: Record<string, unknown>; opportunityId?: string | null; files?: Record<string, FileValue> }): Promise<{ values: Record<string, TemplateValue>; sources: Record<string, string>; opportunityId: string | null }> {
  const rules = blankRules(template);
  if (!rules.length) return { values: {}, sources: {}, opportunityId: null };
  const sources = rules.map((rule) => rule.source).filter(isMergeSource);
  const about = usesOpportunity(sources);
  // An opportunity only matters to a template that reads one.
  const context = await chatBlankContext(tx, user, tenantId, { leadId: input.leadId, opportunityId: about ? input.opportunityId : null, sources });
  if (about && context.mustChoose && rules.every((rule) => rule.ready)) throw new WhatsAppError("OPPORTUNITY_REQUIRED");
  const result = valuesFromPerson(rules, context.values, context.hidden, input.given, input.files ?? {});
  if ("refusal" in result) throw new WhatsAppError(result.refusal);
  const values = await withOfferEnds(tx, tenantId, rules, [result.values]);
  // A date and time that has passed: said now, not when Meta refuses it.
  if (rules.some((rule) => rule.kind === "expiry" && !values[0][rule.key])) throw new WhatsAppError("OFFER_ENDED");
  return { values: values[0], sources: result.sources, opportunityId: about ? context.opportunityId : null };
}

/** A limited-time offer that ends sooner than this after sending isn't sent: nobody could use it. */
const SHORTEST_OFFER_MS = 60_000;

/**
 * An offer's end as a message keeps it: "+<milliseconds>" for "that long after it is sent", or the moment
 * itself (a date and time in the workspace's time zone, as milliseconds). "" when that moment has passed.
 */
export function offerEnd(value: unknown, timeZone: string, now: number = Date.now()): string {
  const found = parseExpiry(value);
  if (!found) return "";
  if ("after" in found) return `+${found.after}`;
  const ms = "ms" in found ? found.ms : zonedWallClockToUTC(found.at.year, found.at.month, found.at.day, found.at.hour, found.at.minute, timeZone).getTime();
  return ms > now + SHORTEST_OFFER_MS ? String(ms) : "";
}

/** The same values with each offer's end worked out in the workspace's time zone. */
async function withOfferEnds<T extends Record<string, TemplateValue>>(tx: Queryable, tenantId: string, rules: BlankRule[], values: T[]): Promise<T[]> {
  const keys = rules.filter((rule) => rule.kind === "expiry").map((rule) => rule.key);
  if (!keys.length) return values;
  const timeZone = await getTenantTimeZone(tenantId, tx), now = Date.now();
  return values.map((item) => ({ ...item, ...Object.fromEntries(keys.map((key) => [key, offerEnd(item[key], timeZone, now)])) }));
}

/** Whether a template's offer ends at a fixed date and time that has passed: nothing can be sent with it any more. */
export async function offerHasEnded(tx: Queryable, tenantId: string, settings: BlankTemplate): Promise<boolean> {
  const fixed = blankRules(settings).filter((rule) => rule.kind === "expiry" && rule.source === "at");
  if (!fixed.length) return false;
  const timeZone = await getTenantTimeZone(tenantId, tx);
  return fixed.some((rule) => !offerEnd(`at:${rule.value}`, timeZone));
}

/** Where each blank of a campaign's or an automation's message gets its value: the blank's own source. */
export const systemTemplateSources = (settings: BlankTemplate): Record<string, string> => sourcesOfDefaults(blankRules(settings));

/**
 * The values a campaign or an automation sends (W12): every blank's default. `settings`: the template
 * itself for a campaign; for an automation, the template with the step's own choices as its settings.
 * A blank that comes out empty leaves that lead out (the caller's check).
 */
export async function systemTemplateValues(tx: Queryable, tenantId: string, settings: BlankTemplate, input: { leads: LeadLike[]; opportunities: ReadonlyMap<string, string | null> | "LATEST_OPEN" }): Promise<Map<string, Record<string, TemplateValue>>> {
  const rules = blankRules(settings);
  const merged = await loadMergeValues(tx, tenantId, { leads: input.leads, sources: rules.map((rule) => rule.source), senderId: null, opportunities: input.opportunities });
  // A heading's file and place are the same for everyone; an offer's end is worked out in the workspace's time zone.
  const filled = await withOfferEnds(tx, tenantId, rules, input.leads.map((lead) => valuesFromDefaults(rules, merged.get(String(lead.id)) ?? {})));
  return new Map(input.leads.map((lead, index) => [String(lead.id), filled[index]]));
}
