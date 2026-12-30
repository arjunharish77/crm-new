/**
 * Local-only real-database check of automations that a portal starts (docs/crm/modules/automations.md): every trigger
 * once for its event, however often and by how many servers the round runs; the filters; a form somebody left; a person
 * whose lead isn't in the CRM yet; a server that stopped half-way; nothing from the test version, nothing for a module
 * that is off, nothing for what happened before an automation was on; two workspaces apart. And "Application changed"
 * with "Update application": the fields chosen, a program without the field, and no circles.
 * What people do goes through the portal's own functions. No gateway is called and nothing is sent.
 * Two temporary workspaces, removed afterwards. Run: npx tsx scripts/portal-automations-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { newId } from "../src/lib/portals/blocks";
import { saveApplicationFields } from "../src/lib/repositories/applications-postgres";
import { createTenantWithAdmin, getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { createAutomationForTenant, processAutomationEventBacklog, processDueAutomationJobsForTenant, testAutomationForTenant, updateAutomationForTenant } from "../src/lib/repositories/automations-postgres";
import { processDueAutomationFallbacks } from "../src/lib/server/automation-engagement";
import { scanWaiting, uploadFile } from "../src/lib/server/portals/files";
import { forgetPortalHosts } from "../src/lib/server/portals/hosts";
import { startPortalAutomations } from "../src/lib/server/portals/automation-events";
import { portalChoices } from "../src/lib/server/portals/automation-options";
import { askQuestion } from "../src/lib/server/portals/messages";
import { submissionDetail } from "../src/lib/server/portals/page";
import { chargesForSubmission } from "../src/lib/server/portals/payments";
import * as catalog from "../src/lib/server/portals/payments/catalog";
import { changeOf, noteChange } from "../src/lib/server/portals/payments/common";
import * as desk from "../src/lib/server/portals/payments/desk";
import { askRefund } from "../src/lib/server/portals/payments/refunds";
import { sweepPortalPayments } from "../src/lib/server/portals/payments/sweep";
import { siteForPortal, type AccountRow, type SiteContext } from "../src/lib/server/portals/site";
import * as staff from "../src/lib/server/portals/staff";
import * as store from "../src/lib/server/portals/store";
import { saveAnswers, sendIn, startSubmission, withdraw } from "../src/lib/server/portals/submissions";
import { accountById, syncSubmission } from "../src/lib/server/portals/sync";
import { deletePrivateFile } from "../src/lib/storage/file-storage";

process.env.FILE_SCANNER = "test";
process.env.TENANT_CUSTOM_DOMAINS_ENABLED = "true";
const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const secret = () => randomUUID().replace(/-/g, "");
const PDF = () => Buffer.from(`%PDF-1.4\n% ${randomUUID()}\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF`);
type Who = { tenantId: string; userId: string };
type Person = { site: SiteContext; account: AccountRow };

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Client } = require("pg"), direct = new Client({ connectionString: d.directDatabaseUrl() });
  await direct.connect();
  // One connection: its questions wait for each other.
  let queue: Promise<unknown> = Promise.resolve();
  const q = (sql: string, args: unknown[] = []) => { const asked = queue.then(async () => (await direct.query(sql, args)).rows as any[]); queue = asked.catch(() => undefined); return asked; };
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const isolation = process.env.ENFORCE_TENANT_RLS;
  process.env.ENFORCE_TENANT_RLS = "false";
  const workspace = (name: string) => createTenantWithAdmin({ name: `${name} ${randomUUID().slice(0, 8)}`, adminName: "Demo Admin", adminEmail: `pa.${randomUUID().slice(0, 8)}@smoke.invalid`, adminPassword: `Aa1!${secret()}` });
  const one = await workspace("Portal automations"), two = await workspace("Portal automations other"), { tenantId } = one, both = [one, two];
  process.env.ENFORCE_TENANT_RLS = isolation ?? "false";
  const setModule = (id: string, key: string, status: string) => q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, $4) on conflict ("tenantId", "moduleKey") do update set status = excluded.status`, [randomUUID(), id, key, status]);
  try {
    for (const { tenantId: id } of both) for (const key of ["PORTALS", "PRODUCT_CATALOG"]) await setModule(id, key, "ENABLED");
    const as = async <T>(who: Who, work: (user: any) => Promise<T>): Promise<T> => { const [{ roleId }] = await q(`select "roleId" from "User" where id = $1`, [who.userId]); return runWithTenantContext({ tenantId: who.tenantId, userId: who.userId, roleId }, async () => work(await getCurrentUserById(who.userId))); };
    const inside = <T>(work: () => Promise<T>, tenant = tenantId) => runWithTenantContext({ tenantId: tenant, userId: null, roleId: null }, work);

    // ---- A portal for each workspace, with two programs, a file and two fees
    const field = (key: string, type: string, label: string, rest: object = {}) => ({ id: newId(), key, type, label, required: true, width: "full", ...rest });
    const portal = async (who: Who) => {
      const group = randomUUID(), university = randomUUID(), programs: Record<string, string> = {};
      await q('insert into "ProductCatalog" (id,"tenantId",name) values ($1,$2,$3)', [group, who.tenantId, "Catalogue"]);
      await q('insert into "University" (id,"tenantId","catalogId",name) values ($1,$2,$3,$4)', [university, who.tenantId, group, "City University"]);
      for (const name of ["BBA", "MCA"]) {
        programs[name] = randomUUID();
        await q('insert into "Program" (id,"tenantId","universityId",name,"durationMonths") values ($1,$2,$3,$4,36)', [programs[name], who.tenantId, university, name]);
        for (const [index, stage] of ["New", "Papers checked"].entries()) await q('insert into "ApplicationStage" (id,"tenantId","programId",name,"order") values ($1,$2,$3,$4,$5)', [randomUUID(), who.tenantId, programs[name], stage, index + 1]);
      }
      const { id } = await as(who, (user) => store.createPortal(user, { name: "Admissions", packKey: "education" }));
      await as(who, async (user) => {
        const now = await store.getPortal(user, id), document = structuredClone(now.portal.draft) as any;
        document.pages.find((page: any) => page.path === "privacy").sections = [{ id: newId(), type: "section", props: { width: "narrow" }, children: [{ id: newId(), type: "text", props: { html: "<p>We keep what you send for two years.</p>" } }] }];
        const main = document.forms.find((form: any) => form.purpose === "SUBMISSION");
        main.name = "Application form";
        main.steps = [
          { id: "choice", title: "Program", fields: [field("programme", "programme", "Program", { mapTo: "application.programId" })] },
          { id: "about", title: "About you", fields: [field("firstName", "text", "First name", { mapTo: "lead.firstName" }), field("reason", "text", "Why this program?")] },
          { id: "papers", title: "Documents", fields: [field("marks", "file", "Mark sheet", { accept: ["pdf"] })] },
        ];
        await store.saveDraft(user, id, { document, baseRevision: now.portal.draftRevision });
      });
      for (const to of ["LIVE", "STAGING"] as const) {
        await as(who, (user) => store.publishPortal(user, id, { to }));
        await q(`insert into "PortalDomain" (id, "tenantId", "portalId", environment, hostname, token, status, "isMain") values ($1, $2, $3, $4, $5, $6, 'CONNECTED', true)`, [randomUUID(), who.tenantId, id, to, `${to.toLowerCase()}-${id.slice(0, 8)}.example.test`, secret()]);
      }
      const fee = (name: string, values: object) => as(who, (user) => catalog.createFee(user, { portalId: id, kind: "APPLICATION", name, amountMinor: 150_000, subjects: {}, ...values }));
      const fees = { form: (await fee("Application fee", { dueWhen: "BEFORE_SUBMIT", neededToSubmit: true })).id, seat: (await fee("Seat fee", { dueWhen: "AFTER_SUBMIT", neededToSubmit: false })).id };
      forgetPortalHosts();
      const site = async (isTest: boolean) => (await inside(() => siteForPortal(who.tenantId, id, isTest), who.tenantId))!;
      return { id, programs, fees, live: await site(false), staging: await site(true) };
    };
    const here = await portal(one), there = await portal(two), formId = here.live.document.forms.find((form) => form.purpose === "SUBMISSION")!.id;

    const person = async (name: string, site = here.live): Promise<Person> => {
      const id = randomUUID();
      await q(`insert into "PortalAccount" (id, "tenantId", "portalId", "isTest", name, email, phone, "emailVerifiedAt") values ($1, $2, $3, $4, $5, $6, $7, now())`, [id, site.tenantId, site.portalId, site.isTest, name, `${id.slice(0, 8)}@smoke.invalid`, `+9190${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`]);
      return { site, account: (await inside(() => accountById(site.tenantId, id), site.tenantId))! };
    };
    const begin = async (who: Person, programId = here.programs.BBA) => (await inside(() => startSubmission(who.site, who.account, { programId, intakeId: null, requestKey: randomUUID() }), who.site.tenantId)).id;
    const see = (who: Person, id: string) => inside(() => submissionDetail(who.site, who.account, id), who.site.tenantId);
    const upload = async (who: Person, id: string) => { const file = await inside(() => uploadFile(who.site, who.account, id, { fieldKey: "marks", requestKey: randomUUID(), fileName: "marks.pdf", bytes: PDF() }), who.site.tenantId); await inside(() => scanWaiting(), who.site.tenantId); return file.id; };
    const save = async (who: Person, id: string, reason: string) => { const now = await see(who, id); return inside(() => saveAnswers(who.site, who.account, id, { answers: { ...now.answers, firstName: "Asha", reason }, revision: now.revision }), who.site.tenantId); };
    const send = async (who: Person, id: string) => { const now = await see(who, id); return inside(() => sendIn(who.site, who.account, id, { revision: now.revision, declaration: true }, "10.0.0.1"), who.site.tenantId); };
    const charge = async (id: string, name: string, tenant = tenantId) => (await inside(() => chargesForSubmission(null, tenant, id), tenant)).find((entry) => entry.name === name)!;
    const cash = async (id: string, name: string, who: Who = one, amountMinor?: number) => { const owed = await charge(id, name, who.tenantId); return as(who, (user) => desk.recordOffline(user, owed.id, { amountMinor: amountMinor ?? owed.payableMinor - owed.paidMinor, method: "CASH", requestKey: randomUUID() })); };

    // ---- Automations, and how often each ran
    type Step = Record<string, unknown>;
    const automation = async (who: Who, trigger: Record<string, unknown>, steps: Step[] = [{ type: "stop" }]) => (await as(who, (user) => createAutomationForTenant(user, {
      name: `On ${trigger.type}`, trigger, workflow: {
        config: {}, nodes: [{ id: "trigger", data: { type: "trigger" } }, ...steps.map((data, index) => ({ id: `s${index}`, data }))],
        edges: steps.map((_, index) => ({ source: index ? `s${index - 1}` : "trigger", target: `s${index}`, label: steps[index - 1]?.type === "condition" ? "Yes" : undefined })),
      },
    }))).id as string;
    const runsOf = async (id: string) => q(`select id, status, "entityType", "entityId", "executionLog" from "AutomationExecution" where "automationId" = $1 order by "startedAt", id`, [id]);
    const work = async (who: Who) => { await processAutomationEventBacklog({ tenantId: who.tenantId }); for (let pass = 0; pass < 3; pass += 1) await as(who, (user) => processDueAutomationJobsForTenant(user, 100)); };
    /** Two servers at once, and once more after that. */
    const round = async (who: Who = one) => { const started = await Promise.all([startPortalAutomations(who.tenantId), startPortalAutomations(who.tenantId)]); await work(who); assert.equal(await startPortalAutomations(who.tenantId), 0, "a second round finds nothing new"); await work(who); return started[0] + started[1]; };
    const mail = (mark: string) => ({ type: "send_email", label: "Mail", subject: mark, message: `${mark}|{{portal.name}}|{{portal.formName}}|{{portal.number}}|{{portal.link}}|{{portal.feeName}}|{{portal.amountDue}}|{{portal.dueDate}}|{{portal.documentName}}|{{application.stage}}|{{lead.name}}` });
    const TYPES = ["PORTAL_FORM_STARTED", "PORTAL_FORM_SUBMITTED", "PORTAL_FORM_WITHDRAWN", "PORTAL_FORM_REOPENED", "PORTAL_FEE_DUE", "PORTAL_FEE_PAID", "PORTAL_PAYMENT_FAILED", "PORTAL_FEE_LATE", "PORTAL_FEE_REFUNDED", "PORTAL_DOCUMENT_UPLOADED", "PORTAL_DOCUMENT_ACCEPTED", "PORTAL_DOCUMENT_REFUSED", "PORTAL_QUESTION_ASKED"];
    // What happened before an automation was there starts nothing.
    const early = await person("Early Demo"); await begin(early);
    const mine: Record<string, string> = {}, theirs: Record<string, string> = {};
    for (const type of TYPES) { mine[type] = await automation(one, { type }, [mail(`mark-${type}`)]); theirs[type] = await automation(two, { type }); }
    const counts = async (which = mine) => Object.fromEntries((await Promise.all(TYPES.map(async (type) => [type.replace("PORTAL_", ""), (await runsOf(which[type])).length] as const))).filter(([, n]) => n));
    const words = async (type: string) => ((await q(`select body from "CommunicationOutbox" where "tenantId" = $1 and body like $2 order by "createdAt"`, [tenantId, `mark-${type}|%`])) as Array<{ body: string }>).map((row) => row.body.split("|").slice(1));
    equal(await round(), 0, "what happened before the automations were there");

    // ---- One person, all the way: every trigger once for its event
    const asha = await person("Asha Demo"), form = await begin(asha);
    equal([await round(), await counts()], [2, { FORM_STARTED: 1, FEE_DUE: 1 }], "started, and its fee is to pay");
    const [started] = await runsOf(mine.PORTAL_FORM_STARTED), [submission] = await q(`select number, "leadId", "applicationId" from "PortalSubmission" where id = $1`, [form]);
    equal([started.entityType, started.entityId, started.status], ["LEAD", submission.leadId, "COMPLETED"], "a run about the person's lead");
    const [told] = await words("PORTAL_FEE_DUE");
    equal([told[0], told[1], told[2], told[4], told[7], told[8]], ["Admissions", "Application form", String(submission.number), "Application fee", "", "New"], "with the portal, the form, its number, the fee and the application's stage");
    equal([/^https?:\/\/live-.*my-application\//.test(told[3]), /1,500/.test(told[5]), told[9]], [true, true, "Asha Demo"], `the link, the amount in rupees and the person: ${told}`);
    const file = await upload(asha, form); await save(asha, form, "It fits"); await cash(form, "Application fee");
    equal([await round(), await counts()], [2, { FORM_STARTED: 1, FEE_DUE: 1, FEE_PAID: 1, DOCUMENT_UPLOADED: 1 }], "a document and a payment; saving answers starts nothing");
    equal([(await words("PORTAL_DOCUMENT_UPLOADED"))[0][7], /^₹?0/.test((await words("PORTAL_FEE_PAID"))[0][5])], ["Mark sheet", true], "the document by its name, and nothing left to pay");
    await send(asha, form);
    equal([await round(), await counts()], [2, { FORM_STARTED: 1, FORM_SUBMITTED: 1, FEE_DUE: 2, FEE_PAID: 1, DOCUMENT_UPLOADED: 1 }], "sent in, with the fee that comes after it");
    await as(one, (user) => staff.reviewFile(user, form, file, { accept: false, reason: "Hidden words" })); await round();
    await as(one, (user) => staff.reviewFile(user, form, file, { accept: true })); await round();
    await as(one, (user) => staff.reopenSubmission(user, form, { sections: ["about"], note: "Say more" })); await save(asha, form, "More words"); await send(asha, form);
    await inside(() => askQuestion(here.live, asha.account, { body: "Private words?", submissionId: form, requestKey: randomUUID() }));
    await round();
    equal(await counts(), { FORM_STARTED: 1, FORM_SUBMITTED: 2, FORM_REOPENED: 1, FEE_DUE: 2, FEE_PAID: 1, DOCUMENT_UPLOADED: 1, DOCUMENT_ACCEPTED: 1, DOCUMENT_REFUSED: 1, QUESTION_ASKED: 1 }, "reviews, opened again, sent in again, a question");
    equal((await q(`select count(*)::int as n from "CommunicationOutbox" where "tenantId" = $1 and body like 'mark-%' and (body like '%Hidden words%' or body like '%Private words%' or body like '%More words%')`, [tenantId]))[0].n, 0, "no answer, reason or question in a message");
    equal((await q(`select count(*)::int as n from "AutomationExecution" where "tenantId" = $1 and (context::text like '%Hidden words%' or context::text like '%Private words%')`, [tenantId]))[0].n, 0, "nor in the history of the runs");
    const seat = await charge(form, "Seat fee");
    await q(`update "PortalCharge" set "dueOn" = current_date - 3 where id = $1`, [seat.id]);
    await sweepPortalPayments(); await round();
    const [full] = await q(`select id, "tenantId", "portalId", "submissionId", "accountId", "isTest", "feeId", name, currency, "dueOn"::text as "dueOn" from "PortalCharge" where id = $1`, [seat.id]);
    await inside(() => noteChange(undefined, changeOf("PAYMENT_FAILED", randomUUID(), full, { amountMinor: 150_000, text: "Bank said no" }))); await round();
    const [payment] = await q(`select p.id from "PortalPayment" p join "PortalCharge" c on c.id = p."chargeId" where c."submissionId" = $1 and c.name = 'Application fee'`, [form]);
    await q(`insert into "PortalPaymentSettings" ("tenantId", "refundRule") values ($1, 'ADMINS') on conflict ("tenantId") do update set "refundRule" = excluded."refundRule"`, [tenantId]);
    await as(one, (user) => askRefund(user, payment.id, { amountMinor: 50_000, reason: "Asked for it", method: "OFFLINE", requestKey: randomUUID() }));
    await round();
    const seen = await counts();
    equal([seen.FEE_LATE, seen.PAYMENT_FAILED, seen.FEE_REFUNDED], [1, 1, 1], "late, a payment that failed, and money given back");
    equal(/500/.test(String((await runsOf(mine.PORTAL_FEE_REFUNDED)).length && (await q(`select record -> 'portal' ->> 'amount' as amount from "AutomationEventBacklog" where "tenantId" = $1 and "eventType" = 'PORTAL_FEE_REFUNDED' and record -> 'portal' is not null`, [tenantId]))[0]?.amount)), true, "with the amount that was given back");
    await inside(() => withdraw(here.live, asha.account, form)); await round();
    equal((await counts()).FORM_WITHDRAWN, 1, "withdrawn");
    equal(await counts(theirs), {}, "the other workspace's automations heard of none of it");

    // ---- A fee that was paid before anybody told about it starts no "to pay"
    const quick = await person("Quick Demo"), paidAtOnce = await begin(quick), dueBefore = (await runsOf(mine.PORTAL_FEE_DUE)).length;
    await cash(paidAtOnce, "Application fee"); await round();
    equal((await runsOf(mine.PORTAL_FEE_DUE)).length, dueBefore, "nobody is reminded of a fee that is paid");

    // ---- Filters
    const fits = { portalId: here.id, formId, programId: here.programs.BBA };
    const chosen = {
      all: await automation(one, { type: "PORTAL_FORM_SUBMITTED", ...fits }), otherPortal: await automation(one, { type: "PORTAL_FORM_SUBMITTED", portalId: there.id }), otherForm: await automation(one, { type: "PORTAL_FORM_SUBMITTED", formId: "gone" }), otherProgram: await automation(one, { type: "PORTAL_FORM_SUBMITTED", programId: here.programs.MCA }),
      first: await automation(one, { type: "PORTAL_FORM_SUBMITTED", sentIn: "FIRST" }), again: await automation(one, { type: "PORTAL_FORM_SUBMITTED", sentIn: "AGAIN" }),
      seatDue: await automation(one, { type: "PORTAL_FEE_DUE", feeId: here.fees.seat }), whole: await automation(one, { type: "PORTAL_FEE_PAID", feeId: here.fees.form }), part: await automation(one, { type: "PORTAL_FEE_PAID", includePart: true }),
      byCondition: await automation(one, { type: "PORTAL_FEE_PAID", conditions: [{ field: "portal.feeName", operator: "equals", value: "Seat fee" }] }),
    };
    const often = async () => Object.fromEntries(await Promise.all(Object.entries(chosen).map(async ([key, id]) => [key, (await runsOf(id)).length])));
    const ravi = await person("Ravi Demo"), second = await begin(ravi);
    await upload(ravi, second); await save(ravi, second, "Yes"); await cash(second, "Application fee", one, 50_000); await round();
    equal([(await often()).whole, (await often()).part], [0, 1], "a part of a fee only where it was asked for");
    await cash(second, "Application fee"); await send(ravi, second); await round();
    await as(one, (user) => staff.reopenSubmission(user, second, { sections: ["about"], note: "Say more" })); await save(ravi, second, "Again"); await send(ravi, second); await round();
    equal(await often(), { all: 2, otherPortal: 0, otherForm: 0, otherProgram: 0, first: 1, again: 1, seatDue: 1, whole: 1, part: 2, byCondition: 0 }, "each filter lets through only its own");
    const choices = await as(one, (user) => portalChoices(user)), elsewhere = await as(two, (user) => portalChoices(user));
    equal([choices.portals.map((entry) => entry.id), choices.portals[0].forms.some((entry) => entry.id === formId && entry.name === "Application form"), choices.fees.map((entry) => entry.name), elsewhere.portals.map((entry) => entry.id)], [[here.id], true, ["Application fee", "Seat fee"], [there.id]], "the builder offers this workspace's portals, forms and fees");

    // ---- A form somebody left: once, for the time chosen
    const left = await automation(one, { type: "PORTAL_FORM_ABANDONED", after: 2, afterUnit: "days" }), soon = await automation(one, { type: "PORTAL_FORM_ABANDONED", after: 5, afterUnit: "hours", portalId: there.id });
    const lena = await person("Lena Demo"), open = await begin(lena), touched = (hours: number, id = open) => q(`update "PortalSubmission" set "updatedAt" = now() - make_interval(hours => $2) where id = $1`, [id, hours]);
    await touched(47); await round();
    equal((await runsOf(left)).length, 0, "not yet after 47 hours");
    await touched(48); await round();
    equal([(await runsOf(left)).length, (await runsOf(soon)).length], [1, 0], "after two days, once, and only for the portal chosen");
    await save(lena, open, "Back again"); await touched(48); await round();
    equal((await runsOf(left)).length, 1, "left a second time: this automation already told them");
    const waiting = await person("Waiting Demo"), paused = await begin(waiting); await q(`update "PortalSubmission" set status = 'WAITING_PAYMENT', "updatedAt" = now() - interval '48 hours' where id = $1`, [paused]); await round();
    equal((await runsOf(left)).length, 1, "a form that waits for a payment is finished");

    // ---- A person who isn't in the CRM yet, and a server that stopped half-way
    const late = await person("Late Demo"), unsynced = await begin(late), startedBefore = (await runsOf(mine.PORTAL_FORM_STARTED)).length;
    const lateLead = (await q(`select "leadId", "applicationId" from "PortalSubmission" where id = $1`, [unsynced]))[0];
    await q(`update "PortalSubmission" set "leadId" = null, "applicationId" = null, "syncStatus" = 'PENDING' where id = $1`, [unsynced]); await q(`update "PortalAccount" set "leadId" = null where id = $1`, [late.account.id]);
    equal([await round(), (await runsOf(mine.PORTAL_FORM_STARTED)).length], [0, startedBefore], "no lead yet: the event waits");
    await q(`update "PortalSubmission" set "leadId" = $2, "applicationId" = $3 where id = $1`, [unsynced, lateLead.leadId, lateLead.applicationId]); await inside(() => syncSubmission(tenantId, unsynced));
    await round();
    equal((await runsOf(mine.PORTAL_FORM_STARTED)).length, startedBefore + 1, "once the lead is there it starts, once");
    // Nothing is written when the runs can't be queued: the next round does all of it.
    const halfway = await person("Halfway Demo"); await begin(halfway);
    await q(`create or replace function pa_stop() returns trigger language plpgsql as $$ begin if new."eventType" = 'PORTAL_FORM_STARTED' and new.status = 'PENDING' and new."tenantId" = '${tenantId}' then raise exception 'stopped'; end if; return new; end $$`);
    await q(`create trigger pa_stop before insert on "AutomationEventBacklog" for each row execute function pa_stop()`);
    try { await startPortalAutomations(tenantId); } finally { await q(`drop trigger pa_stop on "AutomationEventBacklog"`); await q(`drop function pa_stop()`); }
    await work(one); equal((await runsOf(mine.PORTAL_FORM_STARTED)).length, startedBefore + 1, "the server stopped: nothing half-done");
    await round(); equal((await runsOf(mine.PORTAL_FORM_STARTED)).length, startedBefore + 2, "and the next round starts it");

    // ---- The test version, a module that is off, an automation that is off, another workspace
    const before = await counts(), tester = await person("Test Demo", here.staging), trial = await begin(tester);
    await upload(tester, trial); await save(tester, trial, "Trying"); await cash(trial, "Application fee"); await send(tester, trial); await touched(48, trial);
    equal([await round(), await counts(), (await runsOf(left)).length], [0, before, 1], "the test version starts nothing");
    await setModule(tenantId, "PORTALS", "DISABLED");
    const unseen = randomUUID(); await q(`insert into "PortalSubmissionEvent" (id, "tenantId", "submissionId", kind, "isShown", "actorKind") values ($1, $2, $3, 'STARTED', true, 'PERSON')`, [unseen, tenantId, second]);
    equal(await round(), 0, "module off: nothing starts");
    await setModule(tenantId, "PORTALS", "ENABLED"); equal(await round(), 0, "nor later, when it is on again");
    const switched = await automation(one, { type: "PORTAL_QUESTION_ASKED" });
    await as(one, (user) => updateAutomationForTenant(user, switched, { isActive: false }));
    const ask = (body: string) => inside(() => askQuestion(here.live, ravi.account, { body, requestKey: randomUUID() }));
    await ask("While it was off"); await new Promise((done) => setTimeout(done, 20)); await as(one, (user) => updateAutomationForTenant(user, switched, { isActive: true })); await round();
    equal((await runsOf(switched)).length, 0, "what happened while it was off stays in the past");
    await ask("Now it is on"); await round();
    equal((await runsOf(switched)).length, 1, "a question without a form starts it, once it is on");
    const other = await person("Other Demo", there.live), mineBefore = await counts(); await begin(other, there.programs.BBA);
    equal([await round(one), await round(two), await counts(), await counts(theirs)], [0, 2, mineBefore, { FORM_STARTED: 1, FEE_DUE: 1 }], "each workspace starts only its own");

    // ---- "Application changed" and "Update application"
    const object = async (name: string) => (await q(`select id from "ObjectDefinition" where "tenantId" = $1 and name = $2`, [tenantId, name]))[0]?.id ?? (await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now()) returning id`, [randomUUID(), tenantId, name]))[0].id;
    const applications = await object("application");
    for (const [key, type, program] of [["abc_id", "TEXT", null], ["checked", "BOOLEAN", null], ["mca_only", "TEXT", here.programs.MCA]] as const) await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "entityTypeId", "isCustom", "isActive", "updatedAt") values ($1, $2, $3, $4, $4, $5, $6, true, true, now())`, [randomUUID(), tenantId, applications, key, type, program]);
    const step = async (id: string, node: string) => ((await runsOf(id)).at(-1)?.executionLog?.steps ?? []).find((entry: any) => entry.node === node) as { status: string; result?: string } | undefined;
    await assert.rejects(automation(one, { type: "APPLICATION_UPDATED" }, [{ type: "update_application", updates: [{ field: "customFields.nothing", value: "x" }] }]), /AUTOMATION_FIELD_NOT_WRITABLE/, "a field that isn't there can't be published"); checks++;
    const set = await automation(one, { type: "PORTAL_FORM_REOPENED" }, [
      { type: "update_application", updates: [{ field: "customFields.abc_id", value: "77" }, { field: "customFields.checked", value: "true" }] }, { type: "update_application", updates: [{ field: "customFields.mca_only", value: "x" }] },
      { type: "condition", field: "application.customFields.abc_id", operator: "equals", value: "77" }, { type: "change_application_stage", stageName: "Papers checked" }, { type: "clear_field", field: "application.customFields.checked" },
      { type: "send_email", label: "Mail", subject: "x", message: "after|{{application.customFields.abc_id}}|{{application.customFields.checked}}|{{application.stage}}" },
    ]);
    const any = await automation(one, { type: "APPLICATION_UPDATED" }), onId = await automation(one, { type: "APPLICATION_UPDATED", changedFields: ["customFields.abc_id"] }), onOwner = await automation(one, { type: "APPLICATION_UPDATED", changedFields: ["ownerId"] }), onStage = await automation(one, { type: "APPLICATION_UPDATED", changedFields: ["stageId"] });
    const circle = await automation(one, { type: "APPLICATION_UPDATED", changedFields: ["customFields.abc_id"] }, [{ type: "update_application", updates: [{ field: "customFields.abc_id", value: "78" }] }]);
    await as(one, (user) => staff.reopenSubmission(user, second, { sections: ["about"], note: "Once more" })); await round(); await work(one);
    const applicationId = (await q(`select "applicationId" as id from "PortalSubmission" where id = $1`, [second]))[0].id;
    equal([(await step(set, "s0"))?.status, (await step(set, "s1"))?.status, /program doesn't have this field/.test((await step(set, "s1"))?.result ?? ""), (await step(set, "s3"))?.status], ["COMPLETED", "SKIPPED", true, "COMPLETED"], `a portal run sets the application's fields, and a program without the field is only skipped: ${JSON.stringify((await runsOf(set)).at(-1)?.executionLog).slice(0, 900)}`);
    equal((await q(`select s.name from "Application" a join "ApplicationStage" s on s.id = a."stageId" where a.id = $1`, [applicationId]))[0].name, "Papers checked", "and moves it");
    equal((await q(`select body from "CommunicationOutbox" where "tenantId" = $1 and body like 'after|%'`, [tenantId])).map((row) => row.body), ["after|77||Papers checked"], "a message after that says what is there now");
    equal(await Promise.all([any, onId, onOwner, onStage, circle].map(async (id) => (await runsOf(id)).length)), [0, 0, 0, 0, 0], "what an automation writes starts no other one, so there are no circles");
    await as(one, (user) => saveApplicationFields(user, applicationId, { customFields: { abc_id: "80" } })); await work(one);
    equal(await Promise.all([any, onId, onOwner, onStage, circle].map(async (id) => (await runsOf(id)).length)), [1, 1, 0, 0, 1], "a person's change starts it, only for the fields chosen");

    // ---- Nobody puts a step live that changes a field they may not change themselves
    const rule = randomUUID(), writes = [{ type: "update_application", updates: [{ field: "customFields.checked", value: "true" }, { field: "customFields.abc_id", value: "9" }] }];
    await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Closed fields', '{}', now())`, [rule, tenantId]);
    const under = async (level: string | null) => { await q(`update "PermissionTemplate" set permissions = $2 where id = $1`, [rule, JSON.stringify(level ? { fieldPermissions: { application: { abc_id: level } } } : {})]); await q(`update "User" set "permissionTemplateId" = $2 where id = $1`, [one.userId, level ? rule : null]); };
    const waitingDraft = await automation(one, { type: "PORTAL_FORM_REOPENED" }, [{ type: "stop" }]), bodyOf = (steps: Step[]) => ({ workflow: { config: {}, nodes: [{ id: "trigger", data: { type: "trigger" } }, ...steps.map((data, index) => ({ id: `s${index}`, data }))], edges: steps.map((_, index) => ({ source: index ? `s${index - 1}` : "trigger", target: `s${index}` })) } });
    for (const level of ["readonly", "hidden"]) {
      await under(level);
      for (const steps of [writes, [{ type: "clear_field", field: "application.customFields.abc_id" }]]) {
        await assert.rejects(automation(one, { type: "PORTAL_FORM_REOPENED" }, steps), /AUTOMATION_FIELD_CLOSED:abc_id/, `${level}: not created live`); checks++;
        await assert.rejects(as(one, (user) => updateAutomationForTenant(user, waitingDraft, bodyOf(steps) as never)), /AUTOMATION_FIELD_CLOSED:abc_id/, `${level}: not changed to that`); checks++;
      }
      assert.ok(await automation(one, { type: "PORTAL_FORM_REOPENED" }, [{ type: "update_application", updates: [{ field: "customFields.checked", value: "true" }] }]), "another field is fine"); checks++;
    }
    await under(null);
    const theirsLive = await automation(one, { type: "PORTAL_FORM_REOPENED" }, writes), turn = (isActive: boolean) => as(one, (user) => updateAutomationForTenant(user, theirsLive, { isActive } as never));
    await under("readonly"); await turn(false);
    await assert.rejects(turn(true), /AUTOMATION_FIELD_CLOSED:abc_id/, "one that somebody else published can be switched off, not on again"); checks++;
    await under(null); assert.equal((await turn(true)).isActive, true, "somebody without that limit may do both"); checks++;

    // ---- A WhatsApp template with the portal's details
    await setModule(tenantId, "COMMUNICATIONS_WHATSAPP", "ENABLED");
    const connection = randomUUID(), template = randomUUID();
    await q(`insert into "WhatsAppConnection" (id, "tenantId", provider, name, "accountId") values ($1, $2, 'META', 'Chats', $1)`, [connection, tenantId]);
    await q(`insert into "WhatsAppNumber" (id, "tenantId", "connectionId", "externalId", "displayPhone", "isDefault") values ($1, $2, $3, $1, '+91 80000 00000', true)`, [randomUUID(), tenantId, connection]);
    await q(`insert into "WhatsAppTemplate" (id, "tenantId", "connectionId", name, source, language, category, status, components) values ($1, $2, $3, 'fee_due', 'SYNCED', 'en', 'UTILITY', 'APPROVED', $4)`, [template, tenantId, connection, JSON.stringify([{ type: "BODY", text: "Hi {{1}}, {{2}}: {{3}} by {{4}}. Pay here: {{5}}" }])]);
    const from = (sources: Array<[string, string?]>) => ({ type: "send_whatsapp_template", label: "WhatsApp", templateId: template, anyTime: true, variables: Object.fromEntries(sources.map(([source, fallback], index) => [`body.${index + 1}`, { source, ...(fallback ? { fallback } : {}) }])) });
    const details = from([["lead.name"], ["portal.feeName"], ["portal.amountDue"], ["portal.dueDate", "the end of the month"], ["portal.link"]]);
    await assert.rejects(automation(one, { type: "PORTAL_DOCUMENT_REFUSED" }, [details]), /AUTOMATION_WHATSAPP_STEP_INVALID:PORTAL_DETAIL/, "not for a trigger without a fee"); checks++;
    await assert.rejects(automation(one, { type: "LEAD_CREATED" }, [details]), /AUTOMATION_WHATSAPP_STEP_INVALID:PORTAL_DETAIL/, "nor for one that isn't a portal's"); checks++;
    const chats = await automation(one, { type: "PORTAL_FEE_DUE" }, [details]), wanda = await person("Wanda Demo"), wandaForm = await begin(wanda); await round();
    const sentWords = (await q(`select body from "WhatsAppMessage" where "tenantId" = $1`, [tenantId])).map((entry) => String(entry.body));
    equal([sentWords.length, /^Hi Wanda Demo, Application fee: (₹|INR|Rs)\S*\s?1,500(\.00)? by the end of the month\. Pay here: https?:\/\/live-.*my-application\//.test(sentWords[0] ?? "")], [1, true], `the fee, what is left to pay, the blank's own words and the link: ${sentWords[0]} ${JSON.stringify((await runsOf(chats)).at(-1)?.executionLog).slice(0, 600)}`);
    assert.ok(sentWords[0].includes(wandaForm), "the link of this person's form"); checks++;
    await q(`update "AutomationV2" set "isActive" = false where id = $1`, [chats]);

    // ---- A second message, sent when the first one didn't arrive, has the same portal details
    const twice = await automation(one, { type: "PORTAL_FORM_STARTED" }, [{ type: "send_email", label: "Mail", subject: "x", message: "first-try {{lead.name}}", fallbackChannel: "EMAIL", fallbackMessage: "second-try|{{portal.formName}}|{{portal.number}}|{{lead.name}}", fallbackDelayMinutes: 5 }]);
    const bounced = await person("Bounced Demo"), bouncedForm = await begin(bounced); await round();
    const [first] = await q(`select id, "entityId" from "CommunicationOutbox" where "tenantId" = $1 and body = 'first-try Bounced Demo'`, [tenantId]), [{ number }] = await q(`select number from "PortalSubmission" where id = $1`, [bouncedForm]);
    await q(`insert into "AutomationMessageLink" ("tenantId", "outboxId", "automationId", "nodeId", "entityType", "entityId", "fallbackState", "fallbackDueAt", "fallbackReason") values ($1, $2, $3, 's0', 'LEAD', $4, 'DUE', now() - interval '1 minute', 'HARD_BOUNCE')`, [tenantId, first.id, twice, first.entityId]);
    await processDueAutomationFallbacks();
    equal((await q(`select body from "CommunicationOutbox" where "tenantId" = $1 and body like 'second-try|%'`, [tenantId])).map((row) => row.body), [`second-try|Application form|${number}|Bounced Demo`], "the same form and number");

    // ---- "Test" in the builder, about a lead that has a form and one that has none
    const tried = await automation(one, { type: "PORTAL_DOCUMENT_UPLOADED" }, [{ type: "condition", field: "portal.documentName", operator: "equals", value: "Mark sheet" }, { type: "stop", reason: "found" }]);
    const leadOf = async (id: string) => (await q(`select "leadId" as id from "PortalSubmission" where id = $1`, [id]))[0].id as string;
    const nobody = randomUUID(); await q(`insert into "Lead" (id, "tenantId", "objectId", name, source, "createdBy", "ownerId", "updatedAt", tags) values ($1, $2, $3, 'Nobody Demo', 'Web', $4, $4, now(), '{}')`, [nobody, tenantId, await object("lead"), one.userId]);
    const tests = await Promise.all([await leadOf(second), nobody].map((entityId) => as(one, (user) => testAutomationForTenant(user, tried, { entityType: "LEAD", entityId }))));
    equal(tests.map((entry) => (entry.log as any[]).some((item) => item.node === "s1")), [true, false], "a test uses the lead's own form, and nothing when there is none");

    console.log(`portal-automations-smoke: ${checks} checks passed`);
  } finally {
    process.env.ENFORCE_TENANT_RLS = "false";
    const tenants = both.map((entry) => entry.tenantId);
    for (const { storageKey } of await q(`select "storageKey" from "FileObject" where "tenantId" = any($1::text[])`, [tenants])) await deletePrivateFile(storageKey).catch(() => undefined);
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).map((entry) => entry.table_name as string);
    for (const id of tenants) {
      for (const table of ["UserSession", "PasswordHistory"]) await q(`delete from "${table}" where "userId" in (select id from "User" where "tenantId" = $1)`, [id]).catch(() => undefined);
      for (let pass = 0; pass < 8; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [id]).catch(() => undefined);
      await q(`delete from "Tenant" where id = $1`, [id]).catch(() => undefined);
    }
    await direct.end();
  }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
