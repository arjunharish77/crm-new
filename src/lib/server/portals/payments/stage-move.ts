import { query, type Queryable } from "@/lib/db/query";
import { PORTALS_MODULE_KEY } from "@/lib/module-availability";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { ensureCharges, unpaidNeeded, type ChargedSubmission } from "./charges";

// An application or an opportunity that came in on a portal is moved to another stage, by whom or whatever: a person, a
// bulk change, an automation, an AI app. Called by the one place that writes the stage, in its own transaction, so that
// a fee which has to be paid first holds every way there, and the fees that begin at the stage are made with the move.

export type MovedRecord = { applicationId: string } | { opportunityId: string };
/** Why it may not move there yet, in words; null when it may (and its fees are made). `hold: false`: something is only put back where it was. */
export async function portalStageMove(tx: Queryable, tenantId: string, record: MovedRecord, stageId: string, { hold = true }: { hold?: boolean } = {}): Promise<string | null> {
  const [column, id] = "applicationId" in record ? ["applicationId", record.applicationId] : ["opportunityId", record.opportunityId];
  const submissions = await query<ChargedSubmission>(`select id, "tenantId", "portalId", "accountId", "isTest", subject from "PortalSubmission" where "tenantId" = $1 and "${column}" = $2 and not "isTest" and status not in ('WITHDRAWN', 'CLOSED') order by "createdAt" limit 20`, [tenantId, id], tx);
  if (!submissions.length || !(await isModuleEnabledForTenant(tenantId, PORTALS_MODULE_KEY, tx))) return null;
  if (hold) {
    const owed = [...new Set((await Promise.all(submissions.map((entry) => unpaidNeeded(tenantId, entry.id, "STAGE", stageId, tx)))).flat().map((charge) => charge.name))];
    if (owed.length) return `This can't move there yet. It has to be paid first on the portal: ${owed.join(", ")}.`;
  }
  for (const submission of submissions) await ensureCharges(tx, submission, "STAGE", stageId);
  return null;
}
