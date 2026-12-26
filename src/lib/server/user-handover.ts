import { query, queryOne } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { writeAuditRow } from "@/lib/server/audit-write";
import { assignCaseToUser } from "@/lib/repositories/cases-postgres";
import { updateTaskForTenant } from "@/lib/repositories/tasks-postgres";
import { reassignRecordOwner } from "@/lib/server/distribution-engine";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { createUserNotification } from "@/lib/server/notifications";
import { getEffectiveSecurityPolicy } from "@/lib/server/security-policy";
import { describeHandover, HANDOVER_BATCH, HANDOVER_KINDS, type HandoverCounts, type HandoverCursor, type HandoverKind, type HandoverStep } from "@/lib/user-handover";

// ADM-3: an admin gives a person's leads and open work to someone else, for a person who left or changed
// teams. Each record goes through the same change as on its own page, so the assignment history, the
// approval rule for owner changes and the automations apply. The two people are told once, not once per record.

const OPEN: Record<HandoverKind, { module?: string; from: string; name: string }> = {
  leads: { from: `"Lead" r where r."tenantId"::text = $1 and r."ownerId"::text = $2 and r."mergedIntoId" is null`, name: `coalesce(r.name, 'Lead')` },
  opportunities: {
    from: `"Opportunity" r left join "StageDefinition" s on s.id = r."stageId"
      where r."tenantId"::text = $1 and r."ownerId"::text = $2 and r."mergedIntoId" is null and not coalesce(s."isClosed", false)`,
    name: `coalesce(r.title, 'Opportunity')`,
  },
  tasks: { from: `"Task" r where r."tenantId"::text = $1 and r."ownerId"::text = $2 and r.status not in ('COMPLETED', 'CANCELLED')`, name: "r.title" },
  cases: {
    module: "SERVICE_DESK",
    from: `"Case" r join "CaseStatus" s on s.id = r."statusId" where r."tenantId"::text = $1 and r."ownerId"::text = $2 and not s."isClosedStatus"`,
    name: `'Case #' || r."caseNumber"`,
  },
  applications: {
    module: "PRODUCT_CATALOG",
    from: `"Application" r join "ApplicationStage" s on s.id = r."stageId" where r."tenantId"::text = $1 and r."ownerId"::text = $2 and not s."isClosed" and not s."isWon"`,
    name: `'Application ' || r."applicationNumber"`,
  },
};

type Person = { id: string; name: string };
type Admin = Parameters<typeof reassignRecordOwner>[0] & Parameters<typeof updateTaskForTenant>[0];

async function person(tenantId: string, id: string, active: boolean): Promise<Person | null> {
  return queryOne<Person>(
    `select id::text as id, coalesce(nullif(name, ''), email) as name from "User"
     where "tenantId"::text = $1 and id::text = $2 and ($3 = false or ("deletedAt" is null and coalesce(status, 'ACTIVE') = 'ACTIVE'))`, [tenantId, id, active]);
}

/** What this person has that can be handed over. Parts of the CRM that are switched off are left out. */
export async function handoverCounts(admin: Admin, personId: string): Promise<HandoverCounts> {
  const tenantId = String(admin.tenantId);
  if (!(await person(tenantId, personId, false))) throw new Error("USER_NOT_FOUND");
  const counts: HandoverCounts = {};
  for (const kind of HANDOVER_KINDS) {
    const { module, from } = OPEN[kind];
    if (module && !(await isModuleEnabledForTenant(tenantId, module))) continue;
    counts[kind] = (await queryOne<{ count: number }>(`select count(*)::int as count from ${from}`, [tenantId, personId]))?.count ?? 0;
  }
  return counts;
}

async function moveApplication(admin: Admin, id: string, fromId: string, toId: string): Promise<boolean> {
  return withTransaction({ id: admin.id, tenantId: admin.tenantId }, async (tx) => {
    const { rowCount } = await tx.query(`update "Application" set "ownerId" = $4, "updatedAt" = now() where "tenantId"::text = $1 and id::text = $2 and "ownerId"::text = $3`, [admin.tenantId, id, fromId, toId]);
    if (!rowCount) return false;
    await writeAuditRow(admin, { action: "UPDATE", entityType: "APPLICATION", entityId: id, before: { ownerId: fromId }, after: { ownerId: toId } }, tx);
    return true;
  });
}

function reasonFor(error: unknown): string {
  const code = error instanceof Error ? error.message : "";
  if (code === "REASSIGNMENT_LIMIT_EXCEEDED") return "it has reached the limit for owner changes in your security settings";
  if (code.startsWith("MODULE_DISABLED")) return "this part of the CRM is switched off";
  return "it couldn't be changed";
}

/**
 * Hands over the next records, at most HANDOVER_BATCH, and says where to go on. Without a cursor it is
 * the start: the choice is recorded and both people are told. A record that fails is passed over, so
 * the rest still moves and running it again tries only what is left.
 */
export async function handOverRecords(admin: Admin, personId: string, input: { newOwnerId: string; kinds: HandoverKind[]; cursor?: HandoverCursor | null }): Promise<HandoverStep> {
  const tenantId = String(admin.tenantId);
  if (personId === input.newOwnerId) throw new Error("HANDOVER_SAME_PERSON");
  const from = await person(tenantId, personId, false);
  if (!from) throw new Error("USER_NOT_FOUND");
  const to = await person(tenantId, input.newOwnerId, true);
  if (!to) throw new Error("HANDOVER_TARGET_INACTIVE");

  const counts = await handoverCounts(admin, personId);
  const kinds = HANDOVER_KINDS.filter((kind) => input.kinds.includes(kind) && counts[kind] !== undefined);
  if (!input.cursor) {
    const chosen: HandoverCounts = Object.fromEntries(kinds.map((kind) => [kind, counts[kind]]));
    const what = describeHandover(chosen);
    if (!what) return { moved: 0, pendingApproval: 0, failures: [], next: null };
    await writeAuditRow(admin, { action: "HANDOVER", entityType: "USER", entityId: personId, after: { newOwnerId: to.id, ...chosen } });
    const tell = (userId: string, title: string, message: string) => userId === admin.id ? undefined
      : createUserNotification({ tenantId, userId, title, message, data: { event: "RECORDS_HANDED_OVER" }, category: "REASSIGNMENT" }).catch(() => undefined);
    const waits = !!(chosen.leads || chosen.opportunities) && !!(await getEffectiveSecurityPolicy(tenantId)).reassignmentApprovalRequired;
    const later = waits ? " Leads and opportunities move once the change is approved." : "";
    await tell(to.id, waits ? `${from.name}'s records are being handed over to you` : `${from.name}'s records are now yours`, `An admin is handing over to you: ${what}.${later}`);
    await tell(from.id, waits ? "Your records are being handed over" : "Your records were handed over", `An admin is handing over to ${to.name}: ${what}.${later}`);
  }

  const step: HandoverStep = { moved: 0, pendingApproval: 0, failures: [], next: null };
  const kind = input.cursor ? input.cursor.kind : kinds[0];
  if (!kind || !kinds.includes(kind)) return step;
  const rows = await query<{ id: string; name: string }>(
    `select r.id::text as id, ${OPEN[kind].name} as name from ${OPEN[kind].from} and r.id::text > $3 order by r.id::text limit ${HANDOVER_BATCH}`,
    [tenantId, personId, input.cursor?.after ?? ""]);

  // One that already waits for approval isn't asked for again: approving the second request later would
  // take the record back from whoever has it by then.
  const waiting = kind === "leads" || kind === "opportunities" ? new Set((await query<{ id: string }>(
    `select "targetId" as id from "PrivilegedActionRequest" where "tenantId"::text = $1 and "actionType" = 'DISTRIBUTION_REASSIGNMENT' and status = 'PENDING' and "targetType" = $2 and "targetId" = any($3::text[])`,
    [tenantId, kind === "leads" ? "LEAD" : "OPPORTUNITY", rows.map((row) => row.id)])).map((row) => row.id)) : new Set<string>();

  const reason = `Handed over from ${from.name}`;
  for (const row of rows) {
    if (waiting.has(row.id)) { step.pendingApproval++; continue; }
    try {
      let done: unknown;
      if (kind === "leads" || kind === "opportunities") {
        done = await reassignRecordOwner(admin, kind === "leads" ? "LEAD" : "OPPORTUNITY", row.id, { newOwnerId: to.id, reason, tellPreviousOwner: false });
        if (done && (done as { pendingApproval?: boolean }).pendingApproval) { step.pendingApproval++; continue; }
      } else if (kind === "tasks") done = await updateTaskForTenant(admin, row.id, { ownerId: to.id });
      else if (kind === "cases") done = await assignCaseToUser(admin, row.id, { newOwnerId: to.id, reason, tellPreviousOwner: false });
      else done = await moveApplication(admin, row.id, personId, to.id);
      if (done) step.moved++;
      else step.failures.push({ label: row.name, reason: "you don't have access to it" });
    } catch (error) {
      step.failures.push({ label: row.name, reason: reasonFor(error) });
    }
  }
  const following = kinds[kinds.indexOf(kind) + 1];
  step.next = rows.length === HANDOVER_BATCH ? { kind, after: rows[rows.length - 1].id } : following ? { kind: following, after: "" } : null;
  return step;
}
