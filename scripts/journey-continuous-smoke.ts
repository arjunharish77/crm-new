/**
 * Local-only real-database check that a continuous journey really starts its steps:
 *   - the background job adds people as the person who switched the journey on and the automation runs
 *     for each of them, once (it used a made-up user, so nothing ran and the error was hidden);
 *   - when that person has left, nobody is added, an admin is told once, and switching the journey on
 *     again puts it right;
 *   - a run whose steps can't start leaves nobody marked as enrolled, so the next run takes them;
 *   - people taken in without steps before the fix are counted, are never started by themselves, and
 *     "Start them" starts those who still match, once, and lets the others go;
 *   - only a view the person can open may be chosen as the audience; switching on also accepts the
 *     author's own view, and the background job isn't stopped by who can open it.
 * Temporary tenant, removed afterwards.
 * Run: tsx scripts/journey-continuous-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { updateJourneyForTenant, createJourneyForTenant, enrollAudienceIntoJourney, getJourneyHealthForTenant, markEnrollmentStatus, processDueJourneyEnrollmentRefresh, startNeverStartedEnrollments, transitionJourneyStatus } from "../src/lib/server/marketing-journeys";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const tenantId = randomUUID();
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Continuous journey smoke', now())`, [tenantId]);
    const roleId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Admin', '{"recordAccess":"ALL","modules":{"admin":"full"}}', now())`, [roleId, tenantId]);
    const person = async (name: string) => {
      const id = randomUUID();
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1, $2, $3, $4, 'x', $5, 'ACTIVE', now())`, [id, tenantId, `journey.${id.slice(0, 8)}@smoke.invalid`, name, roleId]);
      return (await getCurrentUserById(id)) as any;
    };
    const maker = await person("Maker");
    const other = await person("Other admin");
    const objectId = randomUUID();
    await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, 'lead', 'Lead', now())`, [objectId, tenantId]);
    const lead = async (listId: string) => {
      const id = randomUUID();
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, "ownerId", "createdBy", "updatedAt", tags) values ($1, $2, $3, 'Journey lead', $4, $4, now(), '{}')`, [id, tenantId, objectId, maker.id]);
      await q(`insert into "LeadListMember" (id, "tenantId", "listId", "leadId", "addedBy", "createdAt") values (gen_random_uuid(), $1, $2, $3, $4, now())`, [tenantId, listId, id, maker.id]);
      return id;
    };
    // A journey is approved only with published steps: one that does nothing is enough here.
    const giveSteps = (journey: any) => q(`update "AutomationV2" set workflow = $2 where id = $1`, [journey.automationId, JSON.stringify({ config: {}, nodes: [{ id: "t", type: "expressive", data: { type: "trigger" } }, { id: "s", type: "expressive", data: { type: "stop" } }], edges: [{ id: "1", source: "t", target: "s" }] })]);
    const journeyWith = async (name: string, continuousEnrollment: boolean) => {
      const listId = randomUUID();
      await q(`insert into "LeadList" (id, "tenantId", name, type, "isActive", "createdBy", "updatedAt") values ($1, $2, $3, 'STATIC', true, $4, now())`, [listId, tenantId, name, maker.id]);
      const journey: any = await createJourneyForTenant(maker, { name, targetModule: "LEAD", audienceType: "LEAD_LIST", audienceConfig: { leadListId: listId }, continuousEnrollment });
      await giveSteps(journey);
      await transitionJourneyStatus(maker, journey.id, "APPROVED");
      await transitionJourneyStatus(maker, journey.id, "ACTIVE");
      return { ...journey, listId };
    };
    const runs = async (journey: any) => (await q(`select count(*)::int n, count(distinct "entityId")::int people from "AutomationExecution" where "automationId" = $1`, [journey.automationId])).rows[0];
    const enrolled = async (journey: any) => (await q(`select count(*)::int n from "MarketingJourneyEnrollment" where "journeyId" = $1`, [journey.id])).rows[0].n;
    const notices = async (userId: string) => (await q(`select count(*)::int n from "Notification" where "userId" = $1 and data->>'event' = 'JOURNEY_NOT_ADDING'`, [userId])).rows[0].n;

    // 1. The background job.
    const journey = await journeyWith("Welcome", true);
    for (let i = 0; i < 3; i++) await lead(journey.listId);
    await processDueJourneyEnrollmentRefresh();
    check((await enrolled(journey)) === 3 && (await runs(journey)).people === 3, `the background job adds 3 people and starts their steps (${JSON.stringify(await runs(journey))})`);
    await lead(journey.listId);
    await processDueJourneyEnrollmentRefresh();
    await processDueJourneyEnrollmentRefresh();
    check((await runs(journey)).n === 4 && (await runs(journey)).people === 4, "a new match is added on the next run, and nobody gets the steps twice");
    check((await q(`select distinct "createdBy" as by from "AutomationEnrollmentJob" where "automationId" = $1`, [journey.automationId])).rows.every((row) => row.by === maker.id), "it runs as the person who switched the journey on");
    check((await getJourneyHealthForTenant(maker, journey.id))?.neverStarted === 0, "nobody is waiting to be started");

    // 2. That person left.
    await q(`update "User" set status = 'INACTIVE' where id = $1`, [maker.id]);
    await lead(journey.listId);
    await processDueJourneyEnrollmentRefresh();
    await processDueJourneyEnrollmentRefresh();
    check((await enrolled(journey)) === 4 && (await notices(other.id)) === 1, "with that person gone nobody is added, and the admin is told once");
    await transitionJourneyStatus(other, journey.id, "PAUSED");
    await transitionJourneyStatus(other, journey.id, "ACTIVE");
    await processDueJourneyEnrollmentRefresh();
    check((await runs(journey)).people === 5, "switching it on again carries on as the new person");
    await q(`update "User" set status = 'ACTIVE' where id = $1`, [maker.id]);

    // 3. The steps can't start: nobody stays marked as enrolled.
    const failing = await journeyWith("Can't start", true);
    await lead(failing.listId);
    await q(`update "AutomationV2" set "publishedVersion" = 0 where id = $1`, [failing.automationId]);
    await assert.rejects(() => enrollAudienceIntoJourney(maker, failing.id), /AUTOMATION_NOT_FOUND/);
    check((await enrolled(failing)) === 0, "when the steps can't start, nobody is left marked as enrolled");
    await processDueJourneyEnrollmentRefresh();
    check((await enrolled(failing)) === 0 && (await notices(maker.id)) === 1, "the background job tells the journey's maker");
    await q(`update "AutomationV2" set "publishedVersion" = 1 where id = $1`, [failing.automationId]);
    await processDueJourneyEnrollmentRefresh();
    check((await runs(failing)).people === 1, "and takes them once the steps can start");

    // 4. People taken in without steps before the fix.
    const old = await journeyWith("Before the fix", true);
    const done = await lead(old.listId);
    await enrollAudienceIntoJourney(maker, old.id);
    const waiting = [await lead(old.listId), await lead(old.listId)];
    const gone = await lead(old.listId);
    const exited = await lead(old.listId);
    for (const id of [...waiting, gone, exited]) await q(`insert into "MarketingJourneyEnrollment" (id, "tenantId", "journeyId", "recordType", "recordId", status, "enrolledAt") values ($1, $2, $3, 'LEAD', $4, 'ACTIVE', now() - interval '20 days')`, [randomUUID(), tenantId, old.id, id]);
    // Its run was removed, but the line in its history says it got the steps.
    await q(`update "MarketingJourneyEnrollment" set "enrolledAt" = now() - interval '20 days' where "journeyId" = $1`, [old.id]);
    await q(`delete from "AutomationExecution" where "automationId" = $1 and "entityId" = $2`, [old.automationId, done]);
    const exitedRow = (await q(`select id from "MarketingJourneyEnrollment" where "journeyId" = $1 and "recordId" = $2`, [old.id, exited])).rows[0].id;
    await markEnrollmentStatus(maker, exitedRow, "EXITED");
    await q(`delete from "LeadListMember" where "listId"::text = $1 and "leadId" = $2`, [old.listId, gone]);
    check((await getJourneyHealthForTenant(maker, old.id))?.neverStarted === 3, "three people are counted as never started: not the one who got the steps, nor the one who left");
    await processDueJourneyEnrollmentRefresh();
    check((await runs(old)).n === 0, "the background job doesn't start them");
    const [first, second] = await Promise.all([startNeverStartedEnrollments(other, old.id), startNeverStartedEnrollments(other, old.id)]);
    check(first.started + second.started === 2 && first.left + second.left === 1, `"Start them" starts the two who still match and lets one go (${JSON.stringify([first, second])})`);
    const after = (await q(`select "entityId" from "AutomationExecution" where "automationId" = $1`, [old.automationId])).rows.map((row) => row.entityId).sort();
    check(JSON.stringify(after) === JSON.stringify([...waiting].sort()), "pressed twice at the same moment, each still gets the steps once");
    check((await getJourneyHealthForTenant(maker, old.id))?.neverStarted === 0 && (await startNeverStartedEnrollments(other, old.id)).started === 0, "and nobody is waiting any more");

    // 4b. Pressed by somebody who sees only their own records: the others aren't taken for people who no longer match.
    const wide = await journeyWith("Everybody's", true);
    const many: string[] = [];
    for (let i = 0; i < 12; i++) many.push(await lead(wide.listId));
    for (const id of many) await q(`insert into "MarketingJourneyEnrollment" (id, "tenantId", "journeyId", "recordType", "recordId", status, "enrolledAt") values ($1, $2, $3, 'LEAD', $4, 'ACTIVE', now() - interval '20 days')`, [randomUUID(), tenantId, wide.id, id]);
    const ownRole = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Own records', '{"recordAccess":"OWN","modules":{"marketing":"full","leads":"full"}}', now())`, [ownRole, tenantId]);
    const limited = await person("Own records only");
    await q(`update "User" set "roleId" = $2 where id = $1`, [limited.id, ownRole]);
    const presser = (await getCurrentUserById(limited.id)) as any;
    await q(`update "LeadList" set "tenantId" = null where id::text = $1`, [wide.listId]);
    await assert.rejects(() => startNeverStartedEnrollments(presser, wide.id), /MARKETING_JOURNEY_AUDIENCE_GONE/, "a list that is gone is said"); checks++;
    check((await enrolled(wide)) === 12, "and nobody is taken out for it");
    await q(`update "LeadList" set "tenantId" = $2 where id::text = $1`, [wide.listId, tenantId]);
    const pressed = await startNeverStartedEnrollments(presser, wide.id);
    check(pressed.started === 12 && pressed.left === 0 && (await runs(wide)).people === 12 && (await enrolled(wide)) === 12, `everybody who matches is started, whoever presses (${JSON.stringify(pressed)})`);

    // 5. The audience is a view only its owner can open.
    const privateView = async (ownerId: string) => {
      const id = randomUUID();
      await q(`insert into "CustomReport" (id, "tenantId", name, module, config, "chartType", "isPublic", "createdBy", "updatedAt") values ($1, $2, 'Private view', 'LEADS', $3, 'SAVED_VIEW', false, $4, now())`,
        [id, tenantId, { scope: "PRIVATE", tabs: [{ id: "t", name: "Leads", module: "LEADS", filters: { logic: "AND", conditions: [] } }] }, ownerId]);
      return { audienceType: "SAVED_VIEW" as const, audienceConfig: { savedViewId: id } };
    };
    const [mine, theirs] = [await privateView(maker.id), await privateView(other.id)];
    const refused = async (run: () => Promise<unknown>, label: string) => { await assert.rejects(run, /AUDIENCE_VIEW_NOT_OPEN/, label); checks++; };
    const automations = async () => (await q(`select count(*)::int n from "AutomationV2" where "tenantId" = $1`, [tenantId])).rows[0].n;
    const before = await automations();
    await refused(() => createJourneyForTenant(maker, { name: "Not mine", targetModule: "LEAD", ...theirs }), "someone else's private view can't be chosen");
    check((await automations()) === before, "a refused journey leaves nothing behind");
    const viewed: any = await createJourneyForTenant(maker, { name: "My view", targetModule: "LEAD", ...mine, continuousEnrollment: true });
    await refused(() => updateJourneyForTenant(maker, viewed.id, theirs), "nor later");
    check((await updateJourneyForTenant(other, viewed.id, { description: "Changed by a colleague", ...mine }))?.description === "Changed by a colleague", "a colleague can change the rest of it");
    await giveSteps(viewed);
    await transitionJourneyStatus(maker, viewed.id, "APPROVED");
    await transitionJourneyStatus(other, viewed.id, "ACTIVE");
    await processDueJourneyEnrollmentRefresh();
    check((await runs(viewed)).people > 0, "a colleague can switch on a journey to its author's own view, and the background job adds people");
    await transitionJourneyStatus(maker, viewed.id, "PAUSED");
    const outsider = await person("Third admin");
    await q(`update "MarketingJourney" set "audienceConfig" = $2 where id = $1`, [viewed.id, (await privateView(outsider.id)).audienceConfig]);
    await refused(() => transitionJourneyStatus(maker, viewed.id, "ACTIVE"), "a view nobody behind the journey can open stops it at the start");

    console.log(`journey-continuous-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 8; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
