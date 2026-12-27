import { query, queryOne } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { bestEffort } from "@/lib/db/transaction-safety";
import { managesPeople } from "@/lib/navigation-access";
import { evaluateBadgesForEvent } from "@/lib/server/badges";
import { createAuditLog } from "@/lib/server/crm";
import { assertFeatureEnabled, isFeatureEnabledForTenant } from "@/lib/server/entitlements";
import { writeGamificationPointsLedgerEntry } from "@/lib/server/gamification";
import { createUserNotification } from "@/lib/server/notifications";
import { reportingLineSql } from "@/lib/server/record-scope";
import { reportsTo } from "@/lib/server/reporting-line";
import { POINTS_REVIEW_NOTE_MAX } from "@/lib/approval-inbox-ui";

// Points above the workspace's "Manager review above" limit (gamification.ts puts them here). A
// workspace admin decides, or anyone above the person in the reporting line; nobody on their own.

type Approver = {
  id: string;
  tenantId: string | null;
  isTenantAdmin?: boolean;
  isPlatformAdmin?: boolean;
  isPartner?: boolean;
  hasReports?: boolean | null;
  role?: { permissions?: unknown } | string | null;
};

export type PointsReview = {
  id: string;
  userId: string;
  gamificationRuleId: string | null;
  ruleName: string;
  points: number;
  sourceEntityType: string | null;
  sourceEntityId: string | null;
  triggerEvent: string | null;
  status: "PENDING" | "APPROVED" | "REJECTED";
  note: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  createdAt: string;
};

const COLUMNS = `id, "userId", "gamificationRuleId", "ruleName", points, "sourceEntityType", "sourceEntityId", "triggerEvent", status, note, "reviewedBy", "reviewedAt", "createdAt"`;
const isAdmin = (user: Approver) => !!user.isTenantAdmin || !!user.isPlatformAdmin;

/** What this person may decide on now, oldest first. Empty while Gamification is off. */
export async function listPointsReviewsForApprover(user: Approver): Promise<Array<PointsReview & { personName: string }>> {
  if (!user.tenantId || !(isAdmin(user) || managesPeople(user))) return [];
  if (!(await isFeatureEnabledForTenant(user.tenantId, "gamificationEnabled"))) return [];
  return query<PointsReview & { personName: string }>(
    `select ${COLUMNS.split(", ").map((column) => `w.${column}`).join(", ")}, coalesce(nullif(u.name, ''), u.email) as "personName"
     from "GamificationPointsReview" w
     join "User" u on u.id = w."userId" and u."tenantId" = w."tenantId"
     where w."tenantId" = $1 and w.status = 'PENDING' and w."userId" <> $2
       ${isAdmin(user) ? "" : `and w."userId" in ${reportingLineSql(2, 1)}`}
     order by w."createdAt"`,
    [user.tenantId, user.id],
  );
}

/** For My points: what waits, and what was turned down in the last 30 days with the reason. */
export async function listPointsReviewsForPerson(user: Approver): Promise<Array<Pick<PointsReview, "id" | "ruleName" | "points" | "status" | "note" | "createdAt">>> {
  if (!user.tenantId) return [];
  await assertFeatureEnabled(user.tenantId, "gamificationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  return query(
    `select id, "ruleName", points, status, note, "createdAt"
     from "GamificationPointsReview"
     where "tenantId" = $1 and "userId" = $2
       and (status = 'PENDING' or (status = 'REJECTED' and "reviewedAt" > now() - interval '30 days'))
     order by "createdAt" desc
     limit 100`,
    [user.tenantId, user.id],
  );
}

export async function decidePointsReview(user: Approver, id: string, decision: "APPROVE" | "REJECT", comment: string | null | undefined): Promise<PointsReview> {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  // Switched off means nothing can be approved, for a platform admin either.
  await assertFeatureEnabled(user.tenantId, "gamificationEnabled");
  const note = comment?.trim() || null;
  if (note && note.length > POINTS_REVIEW_NOTE_MAX) throw new Error("POINTS_REVIEW_NOTE_TOO_LONG");

  const waiting = await queryOne<PointsReview>(`select ${COLUMNS} from "GamificationPointsReview" where "tenantId" = $1 and id = $2`, [user.tenantId, id]);
  if (!waiting) throw new Error("POINTS_REVIEW_NOT_FOUND");
  if (waiting.userId === user.id) throw new Error("POINTS_REVIEW_OWN");
  if (!isAdmin(user) && !(await reportsTo(user as Parameters<typeof reportsTo>[0], waiting.userId))) throw new Error("FORBIDDEN");

  const decided = await withTransaction(user as any, async (tx) => {
    // Two people pressing at once: the second finds it no longer waiting.
    const row = await queryOne<PointsReview>(
      `update "GamificationPointsReview" set status = $1, note = $2, "reviewedBy" = $3, "reviewedAt" = now()
       where "tenantId" = $4 and id = $5 and status = 'PENDING'
       returning ${COLUMNS}`,
      [decision === "APPROVE" ? "APPROVED" : "REJECTED", note, user.id, user.tenantId, id],
      tx,
    );
    if (!row) throw new Error("POINTS_REVIEW_ALREADY_DECIDED");
    if (decision === "APPROVE") {
      await writeGamificationPointsLedgerEntry(user as Parameters<typeof writeGamificationPointsLedgerEntry>[0], {
        id: row.id, userId: row.userId, gamificationRuleId: row.gamificationRuleId, points: row.points, entryType: "EARNED",
        sourceEntityType: row.sourceEntityType, sourceEntityId: row.sourceEntityId, triggerEvent: row.triggerEvent,
      }, tx);
      // A badge counts the points written for an event. These weren't there yet when the event itself was
      // worked out, so a badge they complete is given now. A fault here never stops the approval.
      const event = row.triggerEvent;
      if (event) await bestEffort(tx, "gamification_points_review_badges", async (db) => {
        const partner = await queryOne('select id from "PartnerProfile" where "tenantId" = $1 and "userId" = $2 limit 1', [user.tenantId, row.userId], db);
        return evaluateBadgesForEvent(user as Parameters<typeof evaluateBadgesForEvent>[0], row.userId, !!partner, event, new Date(), { client: db });
      });
    }
    await createAuditLog(user as any, "UPDATE", "GAMIFICATION_POINTS_REVIEW", row.id, waiting, row, { status: { before: "PENDING", after: row.status } }, tx);
    return row;
  });

  const points = `${Number(decided.points).toLocaleString("en-IN")} points for "${decided.ruleName}"`;
  await createUserNotification({
    tenantId: user.tenantId, userId: decided.userId,
    title: decision === "APPROVE" ? "Your points were approved" : "Your points weren't approved",
    message: decision === "APPROVE" ? `${points} are now in your balance.` : `${points} were turned down.${note ? ` Reason: ${note}` : ""}`,
    data: { event: "POINTS_REVIEW_DECIDED", reviewId: decided.id },
  }).catch(() => undefined);
  return decided;
}
