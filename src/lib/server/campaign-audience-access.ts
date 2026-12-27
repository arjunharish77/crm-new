import { queryOne, type Queryable } from "@/lib/db/query";
import { canUseModule } from "@/lib/module-access";
import { canOpenSavedView } from "@/lib/repositories/views-postgres";

// Who may send a campaign to a saved view or a lead list. A view belongs to the people who can open it, so
// a campaign may go to it only when the person choosing it, or one of the people behind the campaign, can.
// A list has no owner: it is open to everyone who can use leads. A campaign to opportunities needs the
// Opportunities part of the role and never Leads: an opportunity has its own phone and email (owner
// decision, 27 Dec 2026).

type Person = Parameters<typeof canUseModule>[0] & { id: string; tenantId: string };
/** `module`: which tab of a view, "LEADS" (also when it isn't said) or "OPPORTUNITIES". */
type Audience = { type?: string | null; savedViewId?: unknown; leadListId?: unknown; module?: unknown } | null | undefined;
export type AudienceRefusal = "AUDIENCE_OPPORTUNITIES_NOT_OPEN" | "AUDIENCE_VIEW_NOT_FOUND" | "AUDIENCE_VIEW_NOT_OPEN" | "AUDIENCE_LIST_NOT_FOUND" | "AUDIENCE_LIST_NOT_OPEN";

const goesToOpportunities = (audience: Audience) => audience?.type === "OPPORTUNITY" || audience?.module === "OPPORTUNITIES";

/** Whether two audiences name the same records of the same view or list (a campaign saved again with the audience it already has). */
export const sameAudience = (a: Audience, b: Audience) =>
  (a?.type ?? null) === (b?.type ?? null) && String(a?.savedViewId ?? "") === String(b?.savedViewId ?? "") && String(a?.leadListId ?? "") === String(b?.leadListId ?? "")
  && goesToOpportunities(a) === goesToOpportunities(b);

/**
 * Why this person can't send a campaign to this audience; null when they can. `madeBy`: the campaign's author
 * and the people who last changed or submitted it. Give them at launch: their own private view stays usable
 * when a colleague presses the button. Leave them out when the audience is being chosen.
 */
export async function audienceRefusal(user: Person, audience: Audience, madeBy: Array<string | null | undefined> = [], client?: Queryable): Promise<AudienceRefusal | null> {
  // This person's own access decides which opportunities it goes to, so nobody else's role stands in for it.
  if (goesToOpportunities(audience) && !canUseModule(user, "opportunities")) return "AUDIENCE_OPPORTUNITIES_NOT_OPEN";
  if (audience?.type === "SAVED_VIEW" && audience.savedViewId) {
    const id = String(audience.savedViewId);
    const view = await queryOne(`select id from "CustomReport" where "tenantId" = $1 and id = $2 and "chartType" = 'SAVED_VIEW' and "deletedAt" is null limit 1`, [user.tenantId, id], client);
    if (!view) return "AUDIENCE_VIEW_NOT_FOUND";
    if (canUseModule(user, "views") && (await canOpenSavedView(user, id, client))) return null;
    for (const person of new Set(madeBy)) {
      if (person && person !== user.id && (await canOpenSavedView({ id: person, tenantId: user.tenantId }, id, client))) return null;
    }
    return "AUDIENCE_VIEW_NOT_OPEN";
  }
  if (audience?.type === "LEAD_LIST" && audience.leadListId) {
    if (!(await queryOne('select id from "LeadList" where "tenantId" = $1 and id::text = $2 limit 1', [user.tenantId, String(audience.leadListId)], client))) return "AUDIENCE_LIST_NOT_FOUND";
    if (!canUseModule(user, "leads")) return "AUDIENCE_LIST_NOT_OPEN";
  }
  return null;
}

/** The same check as an error; http.ts has the words for each refusal. */
export async function assertAudienceOpen(...check: Parameters<typeof audienceRefusal>) {
  const refused = await audienceRefusal(...check);
  if (refused) throw new Error(refused);
}
