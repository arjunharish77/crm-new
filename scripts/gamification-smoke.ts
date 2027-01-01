/**
 * Local-only real-database check of the rewards (docs/crm/modules/rewards.md; owner, 27 Dec 2026):
 *   - points above "Manager review above" wait, once for one event, and the save they came with goes through;
 *   - the person's manager is told, or the admins when there is none, and never the person;
 *   - an admin or somebody above the person decides, nobody on their own points, another workspace on none;
 *   - two people pressing at once give the points once; a yes isn't cut by the daily cap and doesn't use it up;
 *     a no keeps the reason and gives nothing;
 *   - a badge with a window is given once in it, also when several events come at the same moment;
 *   - with Gamification off nothing is listed and nothing can be approved;
 *   - the leaderboard obeys who is ranked, the period and hidden partner names; levels count points earned;
 *   - a voucher code reaches the person who redeemed, and no other person's list;
 *   - events at the same moment never pass the daily cap, and the same event counts once; as many at once as the
 *     pool has connections don't stop the process; the day of the cap is the workspace's day;
 *   - a declined reward and its points back are one step, done once, whoever presses and whatever fails.
 * Run it on a DISPOSABLE cluster, once as is and once with ENFORCE_TENANT_RLS=true and a restricted
 * TENANT_DATABASE_URL (scripts/db-setup-tenant-role-local.js). Temporary workspaces, removed afterwards.
 * Run: npx tsx scripts/gamification-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { withTransaction } from "../src/lib/db/transaction";
import { levelFor, pointsEarned } from "../src/lib/gamification";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { canUseApprovalInbox, decideApprovalItem, listPendingApprovalsForTenant } from "../src/lib/server/approval-inbox";
import {
  awardPointsForEvent, createGamificationRuleForTenant, getPointsBalanceForUser, listGamificationPointsLedgerForUser,
  listGamificationRedemptionsForUser, requestGamificationRedemption, updateGamificationRedemptionStatus,
  upsertGamificationSettingsForTenant, writeGamificationPointsLedgerEntry,
} from "../src/lib/server/gamification";
import { createBadgeForTenant, evaluateBadgesForEvent, listUserBadges } from "../src/lib/server/badges";
import { listPointsReviewsForPerson } from "../src/lib/server/gamification-reviews";
import { getLeaderboard } from "../src/lib/server/leaderboard";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

const LEVELS = [{ name: "Starter", minPoints: 0, color: "#64748b" }, { name: "Climber", minPoints: 1000, color: "#2563eb" }, { name: "Top", minPoints: 5000, color: "#f59e0b" }];
const LIMITS = { maxPointsPerUserPerDay: 100, duplicateEventWindowMinutes: 30, requireManagerReviewAbovePoints: 1000 };
const CATALOG = [{ key: "voucher", name: "Gift voucher", pointsCost: 40, rewardType: "THIRD_PARTY_REWARD", thirdPartyProvider: "Demo Shop" }];

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Pool } = require("pg");
  const owner = new Pool({ connectionString: d.directDatabaseUrl(), max: 2 });
  const q = (sql: string, args: unknown[] = []) => owner.query(sql, args);
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const refused = async (work: Promise<unknown>, reason: RegExp, label: string) => { await assert.rejects(work, reason, label); checks++; };
  const tenants = [randomUUID(), randomUUID()];
  const [tenantId, otherTenantId] = tenants;

  try {
    for (const id of tenants) await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Rewards smoke', now())`, [id]);
    const role = async (tenant: string, name: string, permissions: Record<string, unknown>) => {
      const id = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenant, name, permissions]);
      return id;
    };
    const person = async (tenant: string, name: string, roleId: string, managerId: string | null = null) => {
      const id = randomUUID();
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "managerId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, 'ACTIVE', $6, now())`,
        [id, tenant, `person.${id.slice(0, 8)}@smoke.invalid`, name, roleId, managerId]);
      return id;
    };
    const adminRole = await role(tenantId, "Admin", { modules: { admin: "full" }, recordAccess: "ALL" });
    const repRole = await role(tenantId, "Counsellor", { recordAccess: "OWN" });
    const partnerRole = await role(tenantId, "Partner", { isPartnerRole: true, recordAccess: "OWN" });
    const adminId = await person(tenantId, "Admin One", adminRole);
    const headId = await person(tenantId, "Head", repRole);
    const managerId = await person(tenantId, "Manager", repRole, headId);
    const repId = await person(tenantId, "Demo Counsellor 1", repRole, managerId);
    const peerId = await person(tenantId, "Demo Counsellor 2", repRole);
    const partnerId = await person(tenantId, "Demo Partner 1", partnerRole);
    await q(`insert into "PartnerProfile" (id, "tenantId", "userId", "legalBusinessName", "updatedAt") values ($1, $2, $3, 'Demo Partners', now())`, [randomUUID(), tenantId, partnerId]);
    const strangerId = await person(otherTenantId, "Other Admin", await role(otherTenantId, "Admin", { modules: { admin: "full" }, recordAccess: "ALL" }));

    const load = async (id: string) => (await getCurrentUserById(id)) as any;
    const [admin, head, manager, rep, peer, stranger] = [await load(adminId), await load(headId), await load(managerId), await load(repId), await load(peerId), await load(strangerId)];
    // As a request runs: in the person's own workspace.
    const as = <T>(user: any, work: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: user.roleId ?? null }, work);
    const waiting = (user: any) => as(user, async () => (await listPendingApprovalsForTenant(user)).filter((item) => item.entityType === "POINTS_REVIEW"));
    const decide = (user: any, id: string, decision: "APPROVE" | "REJECT", note?: string) => as(user, () => decideApprovalItem(user, "POINTS_REVIEW", id, decision, note));
    const balance = (user: any) => as(user, () => getPointsBalanceForUser(user, user.id));
    const told = async (event: string) => (await q(`select "userId" from "Notification" where "tenantId" = $1 and data ->> 'event' = $2 order by "createdAt"`, [tenantId, event])).rows.map((row: any) => row.userId as string);

    // ---- points wait ---------------------------------------------------------------------------------------------
    await as(admin, () => upsertGamificationSettingsForTenant(admin, { levels: LEVELS, antiGamingRules: LIMITS, redemptionCatalog: CATALOG }));
    await as(admin, () => createGamificationRuleForTenant(admin, { name: "Admission closed", triggerEventType: "OPPORTUNITY_CREATED", pointsAwarded: 2500 }));
    await as(admin, () => createGamificationRuleForTenant(admin, { name: "New lead", triggerEventType: "LEAD_CREATED", pointsAwarded: 60 }));
    // The way an automation gives them: inside the transaction of its run.
    const award = (event: string, ownerId: string, id = randomUUID()) => as(admin, () => withTransaction(admin, (tx) =>
      awardPointsForEvent(admin, event.startsWith("LEAD") ? "LEAD" : "OPPORTUNITY", { id, ownerId }, event, { client: tx })));

    await as(admin, () => createBadgeForTenant(admin, { name: "Closer", criteriaRules: { eventType: "OPPORTUNITY_CREATED", threshold: 1 } }));
    const badges = async () => (await as(rep, () => listUserBadges(rep, repId))).map((row: any) => row.Badge.name);
    const deal = randomUUID();
    equal((await award("OPPORTUNITY_CREATED", repId, deal)).length, 0, "points above the limit aren't given yet");
    await award("OPPORTUNITY_CREATED", repId, deal);
    equal((await waiting(manager)).length, 1, "the same event waits once");
    equal(await balance(rep), 0, "nothing is in the balance while the points wait");
    equal((await as(rep, () => listPointsReviewsForPerson(rep))).map((row) => [row.ruleName, row.points, row.status]), [["Admission closed", 2500, "PENDING"]], "the person sees them waiting");
    // The automation's badge step, straight after the points step.
    await as(admin, () => withTransaction(admin, (tx) => evaluateBadgesForEvent(admin, repId, false, "OPPORTUNITY_CREATED", new Date(), { client: tx })));
    equal(await badges(), [], "points that wait earn no badge");
    equal(await told("POINTS_REVIEW"), [managerId], "the manager is told, once");

    // ---- who may decide ------------------------------------------------------------------------------------------
    const [first] = await waiting(manager);
    equal(first.title, "2,500 points for Demo Counsellor 1", "the row says who and how many");
    equal([(await waiting(admin)).length, (await waiting(head)).length], [1, 1], "an admin and somebody two levels up see it");
    equal([canUseApprovalInbox(manager), canUseApprovalInbox(rep), canUseApprovalInbox(peer)], [true, false, false], "a manager may open Approvals, a counsellor not");
    equal([(await waiting(peer)).length, (await waiting(rep)).length, (await waiting(stranger)).length], [0, 0, 0], "nobody else sees it");
    await refused(decide(peer, first.entityId, "APPROVE"), /FORBIDDEN/, "a colleague is refused");
    await refused(decide(rep, first.entityId, "APPROVE"), /POINTS_REVIEW_OWN/, "the person is refused");
    await refused(decide(stranger, first.entityId, "APPROVE"), /POINTS_REVIEW_NOT_FOUND/, "another workspace's admin finds nothing");

    // ---- a yes, pressed by two people at once --------------------------------------------------------------------
    const pressed = await Promise.allSettled([decide(manager, first.entityId, "APPROVE"), decide(admin, first.entityId, "APPROVE"), decide(head, first.entityId, "APPROVE")]);
    equal(pressed.filter((result) => result.status === "fulfilled").length, 1, "one decision counts");
    equal(pressed.flatMap((result) => (result.status === "rejected" ? [result.reason.message] : [])), ["POINTS_REVIEW_ALREADY_DECIDED", "POINTS_REVIEW_ALREADY_DECIDED"], "the others are told it is decided");
    equal(await badges(), ["Closer"], "with the yes comes the badge, once");
    equal(await balance(rep), 2500, "all the points are given once, above the daily cap");
    equal((await q(`select id, "entryType", "sourceEntityId" from "GamificationPointsLedger" where "tenantId" = $1`, [tenantId])).rows, [{ id: first.entityId, entryType: "EARNED", sourceEntityId: deal }], "one normal ledger row");
    equal((await q(`select action from "AuditLog" where "tenantId" = $1 and "entityType" = 'GAMIFICATION_POINTS_REVIEW' order by "createdAt"`, [tenantId])).rows.map((row: any) => row.action), ["CREATE", "UPDATE"], "the request and one decision are in the audit log");
    equal(await told("POINTS_REVIEW_DECIDED"), [repId], "the person is told");
    equal((await as(rep, () => listPointsReviewsForPerson(rep))).length, 0, "approved points no longer wait");
    equal((await award("OPPORTUNITY_CREATED", repId, deal)).length + (await waiting(manager)).length, 0, "the same event isn't asked about again");

    // ---- the daily cap -------------------------------------------------------------------------------------------
    equal((await award("LEAD_CREATED", repId)).map((row: any) => row.points), [60], "the approved points didn't use up the cap");
    equal((await award("LEAD_CREATED", repId)).map((row: any) => row.points), [40], "the cap still cuts everyday points");

    // ---- a badge with a window: once, whatever happens after it, also at the same moment --------------------------
    await as(admin, () => createBadgeForTenant(admin, { name: "Busy month", criteriaRules: { eventType: "LEAD_CREATED", threshold: 2, windowDays: 30 } }));
    const giveBadges = (at: Date) => as(admin, () => evaluateBadgesForEvent(admin, repId, false, "LEAD_CREATED", at));
    const inDays = (days: number) => new Date(Date.now() + days * 86_400_000);
    const together = await Promise.all([giveBadges(inDays(0)), giveBadges(inDays(0)), giveBadges(inDays(0))]);
    equal(together.flat().length, 1, "two leads in the month give the badge once, also when three events come together");
    equal((await giveBadges(inDays(1))).length + (await giveBadges(inDays(20))).length, 0, "later events in the month don't give it again");
    equal((await badges()).filter((name: string) => name === "Busy month").length, 1, "it is there once");

    // ---- a no ----------------------------------------------------------------------------------------------------
    await award("OPPORTUNITY_CREATED", repId);
    const [second] = await waiting(admin);
    await decide(manager, second.entityId, "REJECT", "This admission was entered twice");
    equal(await balance(rep), 2600, "a no gives nothing");
    equal((await as(rep, () => listPointsReviewsForPerson(rep))).map((row) => [row.status, row.note]), [["REJECTED", "This admission was entered twice"]], "the person reads the reason");

    // ---- nobody above the person: the admins ----------------------------------------------------------------------
    await award("OPPORTUNITY_CREATED", peerId);
    equal((await told("POINTS_REVIEW")).at(-1), adminId, "without a manager an admin is told");
    await award("OPPORTUNITY_CREATED", adminId);
    equal((await told("POINTS_REVIEW")).filter((id: string) => id === adminId).length, 1, "an admin isn't told about their own points");
    equal((await waiting(admin)).map((item) => item.title), ["2,500 points for Demo Counsellor 2"], "an admin's own points aren't on their list");

    // ---- a fault while queueing never stops the save ----------------------------------------------------------------
    const kept = randomUUID();
    await as(admin, () => withTransaction(admin, async (tx) => {
      await tx.query(`insert into "Notification" (id, "tenantId", "userId", title, message) values ($1, $2, $3, 'kept', 'kept')`, [kept, tenantId, adminId]);
      // The table refuses a person who doesn't exist: the points fail, what else is being saved must not.
      await awardPointsForEvent(admin, "OPPORTUNITY", { id: randomUUID(), ownerId: randomUUID() }, "OPPORTUNITY_CREATED", { client: tx });
    }));
    equal((await q(`select count(*)::int as n from "Notification" where id = $1`, [kept])).rows[0].n, 1, "a fault in the points leaves the rest saved");

    // ---- module off ----------------------------------------------------------------------------------------------
    const [third] = await waiting(admin);
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'GAMIFICATION', 'DISABLED')`, [randomUUID(), tenantId]);
    equal((await waiting(admin)).length, 0, "switched off: nothing is listed");
    await refused(decide(admin, third.entityId, "APPROVE"), /FEATURE_DISABLED/, "switched off: nothing can be approved");
    equal((await award("OPPORTUNITY_CREATED", repId)).length, 0, "switched off: nothing is earned");
    await q(`delete from "TenantModuleEntitlement" where "tenantId" = $1`, [tenantId]);
    equal((await waiting(admin)).length, 1, "switched on again: it still waits");

    // ---- leaderboard ---------------------------------------------------------------------------------------------
    await as(admin, () => writeGamificationPointsLedgerEntry(admin, { userId: partnerId, points: 300, entryType: "EARNED" }));
    const oldRow = await as(admin, () => writeGamificationPointsLedgerEntry(admin, { userId: peerId, points: 700, entryType: "EARNED" }));
    // The ledger can't be changed: only the direct connection, with its triggers off, can make a row older.
    const direct = await owner.connect();
    try {
      await direct.query("begin");
      await direct.query("set local session_replication_role = replica");
      await direct.query(`update "GamificationPointsLedger" set "createdAt" = now() - interval '20 days' where id = $1`, [oldRow.id]);
      await direct.query("commit");
    } finally { direct.release(); }
    const board = async (leaderboardConfig: Record<string, unknown>, params = {}) => {
      await as(admin, () => upsertGamificationSettingsForTenant(admin, { levels: LEVELS, antiGamingRules: LIMITS, redemptionCatalog: CATALOG, leaderboardConfig }));
      return as(rep, () => getLeaderboard(rep, params));
    };
    const names = (result: { entries: Array<{ name?: string; points: number }> }) => result.entries.map((row) => [row.name, row.points]);
    const staff = await board({ scope: "INTERNAL", period: "MONTHLY", includePartners: false, anonymizePartners: true });
    equal([staff.range, names(staff)], ["30", [["Demo Counsellor 1", 2600], ["Demo Counsellor 2", 700]]], "staff only");
    equal(staff.entries.map((row) => row.level?.name), ["Climber", "Starter"], "each person's level");
    equal(names(await board({ scope: "INTERNAL", period: "WEEKLY" })), [["Demo Counsellor 1", 2600]], "the saved period is obeyed");
    equal(names(await board({ scope: "INTERNAL", period: "WEEKLY" }, { range: "all" })).length, 2, "a person may ask for another period");
    const hidden = await board({ scope: "ALL", period: "MONTHLY", includePartners: true, anonymizePartners: true });
    equal(names(hidden).at(-1), ["Partner 1", 300], "a hidden partner has a number");
    equal([partnerId, "Demo Partner", "person." + partnerId.slice(0, 8)].some((secret) => JSON.stringify(hidden).includes(secret)), false, "nothing that names the partner leaves the server");
    equal(names(await board({ scope: "PARTNER", period: "MONTHLY", includePartners: true, anonymizePartners: false })), [["Demo Partner 1", 300]], "partners only, with names");

    // ---- voucher code and level ----------------------------------------------------------------------------------
    const redemption: any = await as(rep, () => requestGamificationRedemption(rep, { catalogItemKey: "voucher" }));
    await as(admin, () => updateGamificationRedemptionStatus(admin, redemption.id, { status: "FULFILLED", thirdPartyReference: "DEMO-VOUCHER-1" }));
    equal((await as(rep, () => listGamificationRedemptionsForUser(rep, rep.id))).map((row) => [row.status, row.thirdPartyReference]), [["FULFILLED", "DEMO-VOUCHER-1"]], "the person gets the code");
    equal((await as(peer, () => listGamificationRedemptionsForUser(peer, peer.id))).length, 0, "nobody else does");
    const ledger = await as(rep, () => listGamificationPointsLedgerForUser(rep, rep.id));
    const level = levelFor(LEVELS, pointsEarned(ledger));
    equal([await balance(rep), pointsEarned(ledger), level?.current?.name, level?.next?.name, level?.toNext], [2560, 2600, "Climber", "Top", 2400], "spending lowers the balance, not the level");

    // ---- events at the same moment -------------------------------------------------------------------------------
    const counsellor = (name: string) => person(tenantId, name, repRole);
    const pointsOf = async (id: string) => (await q(`select coalesce(sum(points), 0)::int as n from "GamificationPointsLedger" where "tenantId" = $1 and "userId" = $2`, [tenantId, id])).rows[0].n as number;
    const busyId = await counsellor("Demo Counsellor 3");
    const poolSize = Number(process.env.DATABASE_POOL_MAX) || 10;
    const startedAt = Date.now();
    const burst = await Promise.allSettled(Array.from({ length: poolSize }, () => award("LEAD_CREATED", busyId)));
    equal(burst.flatMap((result) => (result.status === "rejected" ? [String(result.reason?.message)] : [])), [], "as many events at once as the pool has connections: none fails");
    assert.ok(Date.now() - startedAt < 8_000, "and nothing waits for a connection that can't come"); checks++;
    equal(await pointsOf(busyId), 100, "they give the daily cap and not more");
    const twiceId = await counsellor("Demo Counsellor 4");
    const sameLead = randomUUID();
    await Promise.all([1, 2, 3].map(() => award("LEAD_CREATED", twiceId, sameLead)));
    equal(await pointsOf(twiceId), 60, "the same event three times at the same moment counts once");

    // ---- the day of the cap is the workspace's --------------------------------------------------------------------
    const makeOlder = async (id: string, at: Date) => {
      const connection = await owner.connect();
      try {
        await connection.query("begin");
        await connection.query("set local session_replication_role = replica");
        await connection.query(`update "GamificationPointsLedger" set "createdAt" = $2 where "tenantId" = $3 and "userId" = $1`, [id, at.toISOString(), tenantId]);
        await connection.query("commit");
      } finally { connection.release(); }
    };
    // A zone in which the day began one to two hours ago, or (just after midnight UTC) one in which it ends soon:
    // in both, points from a few hours ago are on another side of midnight than in UTC.
    const utcHour = new Date().getUTCHours();
    const ownDay = utcHour >= 4 ? { shift: utcHour <= 12 ? 1 - utcHour : 25 - utcHour, today: false } : { shift: -(utcHour + 2), today: true };
    const zone = `Etc/GMT${ownDay.shift > 0 ? "-" : "+"}${Math.abs(ownDay.shift)}`; // POSIX signs: GMT-5 is five hours ahead
    await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), tenantId, { generalSettings: { timezone: zone } }]);
    const nightId = await counsellor("Demo Counsellor 5");
    await award("LEAD_CREATED", nightId);
    await makeOlder(nightId, new Date(Date.now() - 4 * 3_600_000));
    await award("LEAD_CREATED", nightId);
    equal(await pointsOf(nightId), ownDay.today ? 100 : 120, `points of four hours ago count for the day they were earned in (${zone})`);

    // ---- a declined reward ----------------------------------------------------------------------------------------
    const ask = () => as(rep, () => requestGamificationRedemption(rep, { catalogItemKey: "voucher" })) as Promise<any>;
    const decline = (id: string) => as(admin, () => updateGamificationRedemptionStatus(admin, id, { status: "FAILED" }));
    const before = await balance(rep);
    const declined = await ask();
    const presses = await Promise.allSettled([decline(declined.id), decline(declined.id), decline(declined.id)]);
    equal(presses.filter((result) => result.status === "fulfilled").length, 1, "declined once");
    equal(presses.flatMap((result) => (result.status === "rejected" ? [result.reason.message] : [])), ["REDEMPTION_ALREADY_REVIEWED", "REDEMPTION_ALREADY_REVIEWED"], "the others are told it is decided");
    equal(await balance(rep), before, "and the points are back once");
    const halfway = await ask();
    await q(`create or replace function rewards_check_refuse() returns trigger language plpgsql as $f$ begin if new."triggerEvent" = 'REDEMPTION_FAILED_REFUND' and new."tenantId" = '${tenantId}' then raise exception 'refund stopped'; end if; return new; end $f$`);
    await q(`create trigger rewards_check_refuse before insert on "GamificationPointsLedger" for each row execute function rewards_check_refuse()`);
    try { await refused(decline(halfway.id), /refund stopped/, "the points can't be given back"); }
    finally { await q(`drop trigger rewards_check_refuse on "GamificationPointsLedger"`); await q(`drop function rewards_check_refuse()`); }
    equal((await q(`select status from "GamificationRedemption" where id = $1`, [halfway.id])).rows[0].status, "REQUESTED", "then the request is still open");
    await decline(halfway.id);
    equal(await balance(rep), before, "and declining it again gives them back");
    console.log(`Gamification smoke: ${checks} checks passed (${process.env.ENFORCE_TENANT_RLS === "true" ? "restricted role" : "owner pool"}).`);
  } finally {
    // The ledger refuses DELETE; the direct (owner) connection skips its trigger for this cleanup only.
    const direct = await owner.connect();
    try {
      await direct.query("begin");
      await direct.query("set local session_replication_role = replica");
      await direct.query(`delete from "GamificationPointsLedger" where "tenantId" = any($1::text[])`, [tenants]);
      await direct.query("commit");
    } finally { direct.release(); }
    const tables = (await q(`select c.table_name from information_schema.columns c join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name and t.table_type = 'BASE TABLE' where c.table_schema = 'public' and c.column_name = 'tenantId'`)).rows.map((row: any) => row.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = any($1::text[])`, [tenants]).catch(() => undefined);
    await q(`delete from "Tenant" where id = any($1::text[])`, [tenants]);
  }
}
main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
