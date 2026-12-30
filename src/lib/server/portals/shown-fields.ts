import { queryOne } from "@/lib/db/query";
import { factOf, shownFieldOf } from "@/lib/portals/shown-fields";
import type { PortalSettings } from "@/lib/portals/settings";
import type { SiteFact } from "@/lib/portals/site-types";
import { listCustomFieldDefinitions, loadCustomFieldValues, type CustomFieldObject } from "@/lib/repositories/custom-field-values-postgres";
import { hideContactsInValue, isFieldHidden } from "@/lib/server/record-privacy";
import type { PortalUser } from "./access";
import { PortalError } from "./errors";
import { ownLeadId } from "./people";
import type { AccountRow, SiteContext } from "./site";
import type { SubmissionRow } from "./submission-row";
import { recordFieldsFor } from "./team";

// The fields of the CRM a workspace chose to show people. They are read as they are now; one that was switched off or
// deleted is left out. Nothing of a lead that isn't proven to be the person's own, and nothing for partners.

const OBJECTS = { lead: ["LEAD", "leads"], application: ["APPLICATION", "applications"], opportunity: ["OPPORTUNITY", "opportunities"] } as const;
type Kind = keyof typeof OBJECTS;

export async function shownFacts(site: Pick<SiteContext, "tenantId" | "portal" | "settings">, account: AccountRow, row: SubmissionRow): Promise<SiteFact[]> {
  const { tenantId, settings } = site, wanted = settings.shownFields.flatMap((entry) => { const place = shownFieldOf(site.portal.packKey, entry.field); return place ? [{ ...place, label: entry.label }] : []; });
  if (!wanted.length || account.kind !== "PERSON" || row.isTest) return [];
  const load = async (kind: Kind) => {
    if (!wanted.some((entry) => entry.record === kind)) return null;
    const found = await recordOf(kind, tenantId, account, row);
    if (!found) return null;
    const object: CustomFieldObject = OBJECTS[kind][0], [fields, values] = await Promise.all([listCustomFieldDefinitions(tenantId, object, found.typeId), loadCustomFieldValues(tenantId, object, [found.id])]);
    return { typeId: found.typeId, fields: new Map(fields.map((field) => [field.key, field])), values: values.get(found.id) ?? {} };
  };
  const [lead, application, opportunity] = await Promise.all([load("lead"), load("application"), load("opportunity")]), of = { lead, application, opportunity }, user = account.staff?.user as never;
  return wanted.flatMap(({ record, key, label }) => {
    const from = of[record], field = from?.fields.get(key);
    // Staff who look at this or fill it in see no more here than in the CRM.
    if (!from || !field || (user && isFieldHidden(user, OBJECTS[record][1], key, record === "opportunity" ? from.typeId : undefined))) return [];
    const fact = factOf(label || field.label, field.type, user ? hideContactsInValue(user, from.values[key]) : from.values[key]);
    return fact ? [fact] : [];
  });
}
async function recordOf(kind: Kind, tenantId: string, account: AccountRow, row: SubmissionRow): Promise<{ id: string; typeId: string | null } | null> {
  if (kind === "lead") { const id = await ownLeadId(tenantId, account, row.leadId); return id ? { id, typeId: null } : null; }
  if (kind === "application") return row.applicationId ? queryOne(`select id, "programId" as "typeId" from "Application" where "tenantId" = $1 and id = $2`, [tenantId, row.applicationId]) : null;
  return row.opportunityId ? queryOne(`select id, "opportunityTypeId" as "typeId" from "Opportunity" where "tenantId" = $1 and id = $2 and "deletedAt" is null`, [tenantId, row.opportunityId]) : null;
}

/** A field that is chosen now has to be there, and whoever chooses it has to be allowed to see it. */
export async function assertShownFields(user: PortalUser, tenantId: string, packKey: string, before: PortalSettings["shownFields"], after: PortalSettings["shownFields"]): Promise<void> {
  const old = new Set(before.map((entry) => entry.field)), added = after.filter((entry) => !old.has(entry.field));
  if (!added.length) return;
  const [leadFields, records] = await Promise.all([listCustomFieldDefinitions(tenantId, "LEAD"), recordFieldsFor(user, tenantId)]);
  const known = { lead: new Set(leadFields.map((field) => field.key).filter((key) => !isFieldHidden(user as never, "leads", key))), application: new Set(records.application.map((field) => field.key)), opportunity: new Set(records.opportunity.map((field) => field.key)) };
  for (const { field } of added) {
    const place = shownFieldOf(packKey, field);
    if (!place || !known[place.record].has(place.key)) throw new PortalError("One of the fields can't be shown: it isn't there any more, or it is hidden from you.", 400, { fields: { shownFields: "Choose again" } });
  }
}
