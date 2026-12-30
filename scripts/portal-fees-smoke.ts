/**
 * Local-only real-database check of portal fees and the records they belong to (docs/crm/modules/portals.md): a fee that
 * has to be paid first holds a stage for a person, a bulk change and an automation; the fees of a stage are made with the
 * move, also for the stage a record starts in; a merge takes the portal's rows along; what is withdrawn, closed or erased
 * isn't asked for any more; and a change that comes while the record is being written isn't lost.
 * One temporary workspace, removed afterwards. Run: npx tsx scripts/portal-fees-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { withTransaction } from "../src/lib/db/transaction";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { defaultPortalSettings } from "../src/lib/portals/settings";
import { createTenantWithAdmin, getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { transitionApplication } from "../src/lib/repositories/applications-postgres";
import { createManualDedupeMatchForTenant, mergeRecordsForTenant } from "../src/lib/repositories/dedupe-postgres";
import { runAutomationsForEvent } from "../src/lib/repositories/automations-postgres";
import { updateOpportunityForTenant } from "../src/lib/repositories/opportunities-postgres";
import { createStageForType, listStagesForType } from "../src/lib/repositories/stages-postgres";
import { createOpportunityTypeConfigForTenant } from "../src/lib/server/admin-modules";
import { applyBulkFieldUpdate, undoBulkChange } from "../src/lib/server/bulk-field-update";
import { erasePortalPerson } from "../src/lib/server/portals/erase";
import { chargesForAccount, chargesForSubmission, ensureCharges, unpaidNeeded } from "../src/lib/server/portals/payments/charges";
import * as catalog from "../src/lib/server/portals/payments/catalog";
import * as desk from "../src/lib/server/portals/payments/desk";
import * as lists from "../src/lib/server/portals/payments/lists";
import * as visitor from "../src/lib/server/portals/payments/visitor";
import { siteForPortal } from "../src/lib/server/portals/site";
import { closeSubmission } from "../src/lib/server/portals/staff";
import { withdraw } from "../src/lib/server/portals/submissions";
import { markForSync, syncSubmission } from "../src/lib/server/portals/sync";
import { packServer } from "../src/lib/server/portals/packs";
import { onPaymentChanged } from "../src/lib/server/portals/payments";
import "../src/lib/server/portals/watch";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Client } = require("pg"), direct = new Client({ connectionString: d.directDatabaseUrl() });
  await direct.connect();
  const q = async (sql: string, args: unknown[] = []) => (await direct.query(sql, args)).rows as any[];
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const refused = async (work: Promise<unknown>, pattern: RegExp, label: string) => { await assert.rejects(work, (error: any) => { assert.match(`${error?.message} ${JSON.stringify(error?.fields ?? error?.fieldErrors ?? {})}`, pattern, label); return true; }, label); checks++; };
  const isolation = process.env.ENFORCE_TENANT_RLS;
  process.env.ENFORCE_TENANT_RLS = "false";
  const { tenantId, userId } = await createTenantWithAdmin({ name: `Portal fees ${randomUUID().slice(0, 8)}`, adminName: "Demo Admin", adminEmail: `pf.${randomUUID().slice(0, 8)}@smoke.invalid`, adminPassword: `Aa1!${randomUUID()}` });
  process.env.ENFORCE_TENANT_RLS = isolation ?? "false";
  try {
    for (const key of ["PORTALS", "PRODUCT_CATALOG"]) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = excluded.status`, [randomUUID(), tenantId, key]);
    const [{ roleId }] = await q(`select "roleId" from "User" where id = $1`, [userId]);
    const inside = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId, userId, roleId }, work), as = <T>(work: (user: any) => Promise<T>) => inside(async () => work(await getCurrentUserById(userId)));
    const type = await as((user) => createOpportunityTypeConfigForTenant(user, { name: "Request" }));
    for (const name of ["Offer made", "Enrolled now"]) await as((user) => createStageForType(user, type.id, { name, kind: "OPEN" }));
    const known = (await as((user) => listStagesForType(user, type.id))) as any[], named = (name: string) => known.find((stage) => stage.name === name).id as string;
    const first = known.find((stage) => !stage.isClosed).id as string, offer = named("Offer made"), enrolled = named("Enrolled now");
    const objects = Object.fromEntries((await q(`select name, id from "ObjectDefinition" where "tenantId" = $1`, [tenantId])).map((row) => [row.name, row.id]));

    // ---- A portal for requests, with a site that isn't opened here
    const portalId = randomUUID(), settings = defaultPortalSettings();
    settings.pack.opportunityTypeId = type.id; settings.pack.stageId = first; settings.pack.submittedStageId = enrolled;
    await q(`insert into "Portal" (id, "tenantId", name, draft, settings) values ($1, $2, 'Example portal', '{}', $3)`, [portalId, tenantId, JSON.stringify(settings)]);
    const site = { tenantId, portalId, isTest: false, origin: "https://apply.example.test", settings, portal: { id: portalId, name: "Example portal" }, document: { site: { title: "Example portal" } } } as any;
    const form = { id: "form", name: "New request", purpose: "SUBMISSION", steps: [{ id: "step", title: "About", fields: [] }], submitLabel: "Send", successTitle: "Thanks", successText: "Thanks" };
    let number = 0;
    const lead = async (name: string) => { const id = randomUUID(); await q(`insert into "Lead" (id, "tenantId", "objectId", name, source, "createdBy", "ownerId", "updatedAt", tags) values ($1, $2, $3, $4, 'Portal', $5, $5, now(), '{}')`, [id, tenantId, objects.lead, name, userId]); return id; };
    const person = async (name: string, leadId: string | null) => { const id = randomUUID(); await q(`insert into "PortalAccount" (id, "tenantId", "portalId", name, email, "emailVerifiedAt", "leadId") values ($1, $2, $3, $4, $5, now(), $6)`, [id, tenantId, portalId, name, `${id.slice(0, 8)}@smoke.invalid`, leadId]); return { id, name, kind: "PERSON", tenantId, portalId } as any; };
    const submission = async (account: any, record: { leadId?: string | null; opportunityId?: string; applicationId?: string; status?: string } = {}) => {
      const id = randomUUID();
      await q(`insert into "PortalSubmission" (id, "tenantId", "portalId", "accountId", number, "packKey", "formId", form, subject, status, "leadId", "opportunityId", "applicationId", "submittedAt") values ($1, $2, $3, $4, $5, 'request', 'form', $6, '{}', $7, $8, $9, $10, case when $7 = 'IN_PROGRESS' then null else now() end)`,
        [id, tenantId, portalId, account.id, ++number, JSON.stringify(form), record.status ?? "SUBMITTED", record.leadId ?? null, record.opportunityId ?? null, record.applicationId ?? null]);
      return id;
    };
    const opportunity = async (leadId: string) => { const id = randomUUID(); await q(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, "ownerId", "createdBy", "updatedAt", tags) values ($1, $2, $3, $4, $5, $6, 'Request', $7, $7, now(), '{}')`, [id, tenantId, objects.opportunity, leadId, type.id, first, userId]); return id; };
    const stageOf = async (id: string) => (await q(`select "stageId" from "Opportunity" where id = $1`, [id]))[0].stageId as string;
    const owed = async (id: string) => (await inside(() => chargesForSubmission(null, tenantId, id))).map((charge) => [charge.name, charge.state]);
    const start = (id: string, account: any, trigger: "START" | "STAGE" = "START", stage?: string) => inside(() => withTransaction({ id: "", tenantId, roleId: null } as any, (tx) => ensureCharges(tx, { id, tenantId, portalId, accountId: account.id, isTest: false, subject: {} }, trigger, stage)));
    const pay = async (id: string, name: string) => { const charge = (await inside(() => chargesForSubmission(null, tenantId, id))).find((entry) => entry.name === name)!; await as((user) => desk.recordOffline(user, charge.id, { amountMinor: charge.payableMinor - charge.paidMinor, method: "CASH", requestKey: randomUUID() })); };
    const move = (id: string, stageId: string, options: object = { stageRules: true }) => as((user) => updateOpportunityForTenant(user, id, { stageId }, options));

    const fee = (values: object) => as((user) => catalog.createFee(user, { portalId, kind: "APPLICATION", amountMinor: 10_000, neededToSubmit: false, ...values }));
    await fee({ name: "Entry fee", dueWhen: "AT_STAGE", dueStageId: first });
    const { id: seatFee } = await fee({ name: "Seat fee", dueWhen: "AT_STAGE", dueStageId: offer, holdStageId: enrolled });

    // ---- The stage a record starts in, and one that a fee holds when it is sent in
    const asha = await person("Asha Demo", null), hers = await submission(asha);
    await q(`update "PortalSubmission" set "syncStatus" = 'PENDING' where id = $1`, [hers]);
    equal(await inside(() => syncSubmission(tenantId, hers)), true, "the record is made");
    const [made] = await q(`select "opportunityId", "leadId", "syncStatus", "stageId" from "PortalSubmission" where id = $1`, [hers]), deal = made.opportunityId as string;
    equal([made.syncStatus, await owed(hers)], ["DONE", [["Entry fee", "DUE"]]], "the fee of the stage it starts in is asked for");
    equal(await stageOf(deal), enrolled, "sent in: it goes to the stage of the settings, which no fee holds yet");
    equal((await q(`select count(*)::int as n from "AuditLog" where "tenantId" = $1 and action = 'PORTAL_REQUEST' and "entityId" = $2`, [tenantId, deal]))[0].n, 1, "the opportunity and its mark are there together");
    await q(`update "PortalSubmission" set "opportunityId" = null, "syncStatus" = 'PENDING' where id = $1`, [hers]);
    await inside(() => syncSubmission(tenantId, hers));
    equal([(await q(`select count(*)::int as n from "Opportunity" where "tenantId" = $1`, [tenantId]))[0].n, (await q(`select "opportunityId" from "PortalSubmission" where id = $1`, [hers]))[0].opportunityId], [1, deal], "a second try finds the first one's opportunity");

    // ---- A fee holds the stage, whoever moves it
    const ravi = await person("Ravi Demo", await lead("Ravi Demo")), raviLead = (await q(`select "leadId" from "PortalAccount" where id = $1`, [ravi.id]))[0].leadId as string;
    const raviDeal = await opportunity(raviLead), his = await submission(ravi, { leadId: raviLead, opportunityId: raviDeal });
    await move(raviDeal, offer);
    equal([await stageOf(raviDeal), await owed(his)], [offer, [["Seat fee", "DUE"]]], "a move makes the fees of the stage at once");
    await refused(move(raviDeal, enrolled), /paid first on the portal: Seat fee/, "a person can't move it past the fee");
    equal([await stageOf(raviDeal), (await q(`select count(*)::int as n from "OpportunityStageHistory" where "opportunityId" = $1 and "toStageId" = $2`, [raviDeal, enrolled]))[0].n], [offer, 0], "and nothing of the move stays");
    const bulk = await as((user) => applyBulkFieldUpdate(user, { module: "OPPORTUNITY", typeId: type.id, field: "stageId", value: enrolled, ids: [raviDeal] } as any)).catch((error) => error);
    equal(await stageOf(raviDeal), offer, `nor does a bulk change: ${JSON.stringify(bulk?.message ?? bulk).slice(0, 300)}`);
    const automation = async (data: object) => {
      const id = randomUUID();
      await q(`insert into "AutomationV2" (id, "tenantId", name, trigger, workflow, "isActive", "publishedVersion", "createdBy", "updatedAt") values ($1, $2, 'Move it', $3, $4, true, 1, $5, now())`, [id, tenantId, { type: "OPPORTUNITY_CREATED" }, { nodes: [{ id: "trigger", data: { type: "trigger" } }, { id: "s0", data }], edges: [{ source: "trigger", target: "s0" }] }, userId]);
      await as((user) => runAutomationsForEvent(user, "OPPORTUNITY_CREATED", "OPPORTUNITY", raviDeal, { id: raviDeal }));
      const [run] = await q(`select status, "executionLog" from "AutomationExecution" where "automationId" = $1`, [id]);
      await q(`delete from "AutomationV2" where id = $1`, [id]);
      return run.executionLog.steps.at(-1) as { status: string; result?: string };
    };
    const step = await automation({ type: "change_stage", stageId: enrolled });
    equal([await stageOf(raviDeal), step.status, /paid first/.test(step.result ?? "")], [offer, "SKIPPED", true], "an automation doesn't either, and its history says why");
    await automation({ type: "update_opportunity", field: "stageId", value: enrolled, updates: [{ field: "stageId", value: enrolled }] });
    equal(await stageOf(raviDeal), offer, "nor its step that updates fields");
    await pay(his, "Seat fee");
    const moved = await as((user) => applyBulkFieldUpdate(user, { module: "OPPORTUNITY", typeId: type.id, field: "stageId", value: enrolled, ids: [raviDeal] } as any));
    equal(await stageOf(raviDeal), enrolled, "once it is paid it moves");

    // ---- Putting something back is never held
    const other = await opportunity(raviLead), another = await submission(ravi, { leadId: raviLead, opportunityId: other });
    await q(`update "Opportunity" set "stageId" = $2 where id = $1`, [other, enrolled]);
    const backRun = await as((user) => applyBulkFieldUpdate(user, { module: "OPPORTUNITY", typeId: type.id, field: "stageId", value: offer, ids: [other] } as any));
    equal([await stageOf(other), (await owed(another)).length], [offer, 1], "a bulk change makes the fees of the stage as well");
    await as((user) => undoBulkChange(user, "OPPORTUNITY", backRun.runId));
    equal(await stageOf(other), enrolled, "an undo goes back past an unpaid fee");
    assert.ok(moved.runId);

    // ---- Applications the same way
    const university = randomUUID(), program = randomUUID(), group = randomUUID(), steps = [randomUUID(), randomUUID()], application = randomUUID();
    await q(`insert into "ProductCatalog" (id, "tenantId", name) values ($1, $2, 'Catalogue')`, [group, tenantId]);
    await q(`insert into "University" (id, "tenantId", "catalogId", name) values ($1, $2, $3, 'City University')`, [university, tenantId, group]);
    await q(`insert into "Program" (id, "tenantId", "universityId", name, "durationMonths") values ($1, $2, $3, 'BBA', 36)`, [program, tenantId, university]);
    for (const [index, id] of steps.entries()) await q(`insert into "ApplicationStage" (id, "tenantId", "programId", name, "order") values ($1, $2, $3, $4, $5)`, [id, tenantId, program, index ? "Seat given" : "New", index + 1]);
    await q(`insert into "Application" (id, "tenantId", "leadId", "programId", "stageId", "applicationNumber") values ($1, $2, $3, $4, $5, 'APP-1')`, [application, tenantId, raviLead, program, steps[0]]);
    const applied = await submission(ravi, { leadId: raviLead, applicationId: application });
    await fee({ name: "Admission fee", dueWhen: "BEFORE_SUBMIT", holdStageId: steps[1] });
    await start(applied, ravi);
    const transit = () => as((user) => transitionApplication(user, application, { expectedStageId: steps[0], stageId: steps[1], reason: "Ready" }));
    await refused(transit(), /paid first on the portal: Admission fee/, "an application is held too");
    await pay(applied, "Admission fee"); await transit();
    equal((await q(`select "stageId" from "Application" where id = $1`, [application]))[0].stageId, steps[1], "and goes on once it is paid");

    // ---- Merged leads and opportunities
    const twin = await lead("Ravi Demo again"), twinDeal = await opportunity(twin), twinAccount = await person("Ravi Again", twin), twinSubmission = await submission(twinAccount, { leadId: twin, opportunityId: twinDeal });
    const merge = async (kind: "LEAD" | "OPPORTUNITY", survivorId: string, loserId: string) => { const match = await as((user) => createManualDedupeMatchForTenant(user, kind, [survivorId, loserId])); await as((user) => mergeRecordsForTenant(user, { matchId: match.id, survivorId, loserId })); };
    await merge("LEAD", raviLead, twin); await merge("OPPORTUNITY", other, twinDeal);
    equal([(await q(`select "leadId" from "PortalAccount" where id = $1`, [twinAccount.id]))[0].leadId, await q(`select "leadId", "opportunityId" from "PortalSubmission" where id = $1`, [twinSubmission])], [raviLead, [{ leadId: raviLead, opportunityId: other }]], "a merge takes the account and what it sent in along");

    // ---- Withdrawn, closed, opened again
    const mina = await person("Mina Demo", await lead("Mina Demo")), minaSub = await submission(mina);
    await start(minaSub, mina, "STAGE", offer);
    const total = async () => (await as((user) => lists.collectionReport(user, new URLSearchParams({ by: "fee" })))).totals.map((entry) => entry.openMinor), before = await total(), minaCharge = (await inside(() => chargesForSubmission(null, tenantId, minaSub)))[0];
    await as((user) => closeSubmission(user, minaSub, { closed: true }));
    const after = await total();
    equal(Number(before[0]) - Number(after[0]), minaCharge.payableMinor, "a closed one isn't among what is still to come");
    await refused(inside(() => visitor.payCharge({ site, account: mina } as any, minaCharge.id, {})), /withdrawn|closed|nothing|isn't open/i, "nobody pays for it");
    await refused(as((user) => desk.createPaymentLink(user, minaCharge.id, {})), /withdrawn or closed/, "nor gets a link to");
    await as((user) => closeSubmission(user, minaSub, { closed: false }));
    equal(await total(), before, "opened again, it is asked for again");
    const paused = await submission(mina, { status: "IN_PROGRESS" });
    await start(paused, mina, "STAGE", offer);
    await inside(() => withdraw(site, mina, paused));
    equal((await inside(() => chargesForAccount(tenantId, mina.id))).filter((charge) => charge.submissionId === paused && charge.canPay).length, 0, "nothing to pay for what was withdrawn");
    await start(paused, mina, "STAGE", first);

    // ---- Somebody's data is erased
    const minaLead = (await q(`select "leadId" from "PortalAccount" where id = $1`, [mina.id]))[0].leadId as string;
    await as((user) => erasePortalPerson(user, tenantId, minaLead));
    equal((await q(`select distinct status from "PortalCharge" where "tenantId" = $1 and "accountId" = $2`, [tenantId, mina.id])).map((row) => row.status), ["CANCELLED"], "nobody is asked for the money any more");
    equal((await q(`select coalesce(sum(l."amountMinor"), 0)::int as n from "PortalPaymentLedger" l join "PortalCharge" c on c.id = l."chargeId" where c."accountId" = $1`, [mina.id]))[0].n, 0, "and the books say so");

    // ---- News that is told again after something failed half-way
    const tell = (change: object) => inside(async () => { for (const listener of onPaymentChanged) await listener({ tenantId, submissionId: his, portalId, accountId: ravi.id, isTest: false, chargeId: null, paymentId: null, refundId: null, feeId: null, name: "Seat fee", currency: "INR", amountMinor: 10_000, dueOn: null, text: null, ...change } as any); });
    const news = async () => { await new Promise((done) => setTimeout(done, 300)); return [(await q(`select count(*)::int as n from "Notification" where "tenantId" = $1 and title = 'Payment received: ₹100'`, [tenantId]))[0].n, (await q(`select count(*)::int as n from "Activity" where "tenantId" = $1 and "leadId" = $2 and coalesce(notes, '') like '%Paid ₹100 for "Seat fee"%'`, [tenantId, raviLead]))[0].n]; };
    const paid = { event: "PAID", key: `PAID:${randomUUID()}` }, had = await news();
    await tell(paid);
    const said = await news();
    await tell(paid);
    // As if the server had died before it could note that it was told.
    await q(`delete from "PortalSubmissionEvent" where "tenantId" = $1 and "submissionId" = $2 and kind = 'PAID' and details->>'key' = $3`, [tenantId, his, paid.key]);
    await tell(paid);
    equal([said.map((count, index) => count - had[index]), await news()], [[1, 1], said], "the owner and the timeline get it once, however often it is told");

    // ---- A change while the record is being written
    const slow = await submission(ravi, { leadId: raviLead }), pack = packServer("request"), real = pack.requirements;
    await q(`update "PortalSubmission" set "syncStatus" = 'PENDING' where id = $1`, [slow]);
    const sentIn = pack.sentIn; let once = true;
    pack.sentIn = async (...args) => { await sentIn.apply(pack, args); if (once) { once = false; await markForSync(undefined, tenantId, slow); } };
    await inside(() => syncSubmission(tenantId, slow));
    equal((await q(`select "syncStatus" from "PortalSubmission" where id = $1`, [slow]))[0].syncStatus, "PENDING", "a file that came in the meantime is waited for");
    await inside(() => syncSubmission(tenantId, slow));
    equal((await q(`select "syncStatus" from "PortalSubmission" where id = $1`, [slow]))[0].syncStatus, "DONE", "and the next round takes it");
    pack.sentIn = sentIn; assert.equal(pack.requirements, real);

    // ---- The module off: no fee holds anything, and no message leads to a page that is gone
    await start(another, ravi, "STAGE", offer);
    await q(`update "Opportunity" set "stageId" = $2 where id = $1`, [other, first]);
    equal((await inside(() => unpaidNeeded(tenantId, another, "STAGE", enrolled))).length > 0, true, "it would be held");
    await q(`insert into "PortalDomain" (id, "tenantId", "portalId", environment, hostname, token, status, "isMain") values ($1, $2, $3, 'LIVE', $4, $5, 'CONNECTED', true)`, [randomUUID(), tenantId, portalId, `fees-${portalId.slice(0, 8)}.example.test`, randomUUID()]);
    await q(`update "TenantModuleEntitlement" set status = 'DISABLED' where "tenantId" = $1 and "moduleKey" = 'PORTALS'`, [tenantId]);
    equal(await inside(() => siteForPortal(tenantId, portalId, false)), null, "no message points there");
    await move(other, enrolled);
    equal(await stageOf(other), enrolled, "and staff can move it");
    assert.ok(seatFee);
    console.log(`portal-fees-smoke: ${checks} checks passed`);
  } finally {
    process.env.ENFORCE_TENANT_RLS = "false";
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).map((entry) => entry.table_name as string).filter((table) => !table.startsWith("Portal"));
    for (const table of ["UserSession", "PasswordHistory"]) await q(`delete from "${table}" where "userId" in (select id from "User" where "tenantId" = $1)`, [tenantId]).catch(() => undefined);
    for (let pass = 0; pass < 8; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
    await direct.end();
  }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
