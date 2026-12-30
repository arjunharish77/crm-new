import { queryOne, type Queryable } from "@/lib/db/query";
import { loadCustomFieldValues } from "@/lib/repositories/custom-field-values-postgres";

/**
 * What an automation knows about its record.
 *
 * An event hands over the record as it was sent: an opportunity without its lead, a lead without its custom
 * fields in reach, a lead "added to a list" with nothing but its id. So a condition on "Lead: Course" never
 * matched, and "Send email" had no address (found 27 Dec 2026). With `config.currentValues` on, each run (and each
 * part of a run after a wait) also reads the lead and the opportunity as they are now, custom fields included.
 *
 * Existing automations keep working as they did until an admin switches it on: it can make messages go out that
 * never did. Runs of an application, and of something done on a portal, always have it.
 *
 * The values hang on the record under a hidden key, so they are never copied into a webhook, a stored message or a
 * waiting step.
 */
type Values = Record<string, unknown>;
/** `own`: the event's record is itself this lead or opportunity, not something about it. */
export type CurrentValues = { lead: Values | null; opportunity: Values | null; own: "lead" | "opportunity" | null };

/** The record of a portal's event: the lead, with `portal` and the application or opportunity it is about. */
export const isPortalRecord = (record: Record<string, unknown> | null | undefined): boolean => !!record?.portal && typeof record.portal === "object";
const OF_THE_PORTAL = new Set(["portal", "application", "applicationId", "opportunityId"]);

const CURRENT = Symbol("automation current values");

export function usesCurrentValues(entityType: string, workflow: unknown, record?: Record<string, unknown> | null): boolean {
  if (entityType === "APPLICATION" || isPortalRecord(record)) return true;
  return ((workflow as { config?: Record<string, unknown> } | null | undefined)?.config ?? {}).currentValues === true;
}

export function currentValuesOf(record: Record<string, unknown>): CurrentValues | null {
  return (record as { [CURRENT]?: CurrentValues })[CURRENT] ?? null;
}

async function readRecord(table: "Lead" | "Opportunity", tenantId: string, id: string, client?: Queryable): Promise<Values | null> {
  const row = await queryOne<Values>(`select * from "${table}" where "tenantId" = $1 and id = $2 and "deletedAt" is null limit 1`, [tenantId, id], client);
  if (!row) return null;
  const custom = (await loadCustomFieldValues(tenantId, table === "Lead" ? "LEAD" : "OPPORTUNITY", [id], client)).get(id) ?? {};
  // A custom field never stands in for a standard one of the same name.
  return { ...custom, ...row, customFields: custom };
}

/** A lead merged into another is that other one now. */
async function readLeadOf(tenantId: string, id: string, client?: Queryable): Promise<Values | null> {
  let lead = await readRecord("Lead", tenantId, id, client);
  for (let step = 0; step < 5 && lead?.mergedIntoId; step += 1) lead = await readRecord("Lead", tenantId, String(lead.mergedIntoId), client);
  return lead;
}

/** Whose name and phone {{owner.…}} is: the owner of what started the run, else of the opportunity, else of the lead. */
export function automationOwnerId(entityType: string, record: Record<string, unknown>, lead: Values | null, opportunity: Values | null): string | null {
  const id = (entityType === "APPLICATION" ? record.ownerId : null) ?? opportunity?.ownerId ?? lead?.ownerId;
  return id ? String(id) : null;
}

/**
 * The record a message of a run belongs to. Messages know leads and opportunities only (their timeline, limits,
 * "don't contact" and unsubscribe link), so one about an application goes to its lead.
 */
export function messageRecordOf(entityType: string, entityId: string, record: Record<string, unknown>): { entityType: string; entityId: string } {
  return entityType === "APPLICATION" && record.leadId ? { entityType: "LEAD", entityId: String(record.leadId) } : { entityType, entityId };
}

/** The same record, with the lead and the opportunity it belongs to as they are now. */
export async function withCurrentValues(tenantId: string, entityType: string, entityId: string, record: Record<string, unknown>, client?: Queryable): Promise<Record<string, unknown>> {
  const next: Record<string, unknown> = { ...record };
  if (entityType === "APPLICATION") {
    // Dynamic import: that file starts automations.
    const { applicationForAutomation } = await import("@/lib/repositories/applications-postgres");
    Object.assign(next, await applicationForAutomation(tenantId, entityId, client));
  }
  if (isPortalRecord(record)) {
    // The form, the fee and the records as they are now: "still not paid" after a wait has to be true.
    const { portalFactsNow } = await import("@/lib/server/portals/automation-events");
    Object.assign(next, await portalFactsNow(tenantId, record, client));
    const { applicationForAutomation } = await import("@/lib/repositories/applications-postgres");
    next.application = next.applicationId ? await applicationForAutomation(tenantId, String(next.applicationId), client) : null;
  }
  const opportunityId = entityType === "OPPORTUNITY" ? entityId : String(next.opportunityId ?? "");
  const opportunity = opportunityId ? await readRecord("Opportunity", tenantId, opportunityId, client) : null;
  // The opportunity's lead of now comes first: the event's own copy may name a lead merged away since.
  const relatedId = entityType === "LEAD" ? "" : String(opportunity?.leadId ?? next.leadId ?? "");
  const lead = entityType === "LEAD" ? await readRecord("Lead", tenantId, entityId, client) : relatedId ? await readLeadOf(tenantId, relatedId, client) : null;
  const leadId = String(lead?.id ?? relatedId);
  const about = entityType === "LEAD" ? "lead" : entityType === "OPPORTUNITY" ? "opportunity" : null;
  const own = about && record.id === entityId ? (about === "lead" ? lead : opportunity) : null;
  // Steps find the lead of an opportunity by these two; an event about a message has neither.
  if (leadId && entityType !== "LEAD") next.leadId = leadId;
  if (opportunityId && !next.opportunityId && entityType !== "OPPORTUNITY") next.opportunityId = opportunityId;
  // A record that is the lead or the opportunity itself (not a call or a message about it) moves on to now.
  if (own) for (const key of Object.keys(record)) if (Object.hasOwn(own, key) && !(isPortalRecord(record) && OF_THE_PORTAL.has(key))) next[key] = own[key];
  Object.defineProperty(next, CURRENT, { value: { lead, opportunity, own: own ? about : null } satisfies CurrentValues, enumerable: false });
  return next;
}
