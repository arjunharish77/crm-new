/**
 * Local-only real-database check of online interviews (docs/crm/modules/portals.md): hours of the interviewers, booking,
 * moving and cancelling by the person and by staff, two people after the same time, the stage after booking, news,
 * reminders, who may do what, the test version, another workspace, and a privacy request.
 * Two temporary workspaces, removed afterwards.
 * Run: npx tsx scripts/portal-interviews-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { atMinute as minuteIn, dayOf as dayFor, nextDay, weekdayOf } from "../src/lib/portals/interviews";
import { newId } from "../src/lib/portals/blocks";
import { createTenantWithAdmin, getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { erasePortalPerson, portalDataAbout } from "../src/lib/server/portals/erase";
import { forgetPortalHosts } from "../src/lib/server/portals/hosts";
import * as visit from "../src/lib/server/portals/interviews";
import * as team from "../src/lib/server/portals/interviews-staff";
import { submissionDetail, submissionList } from "../src/lib/server/portals/page";
import { siteForPortal, type AccountRow, type SiteContext } from "../src/lib/server/portals/site";
import * as store from "../src/lib/server/portals/store";
import { saveAnswers, sendIn, startSubmission, withdraw } from "../src/lib/server/portals/submissions";
import { accountById } from "../src/lib/server/portals/sync";
import { deletePrivateFile } from "../src/lib/storage/file-storage";
import { forgetWorkspaceSetup } from "../src/lib/server/workspace-setup-cache";

const atMinute = (day: string, minute: number) => minuteIn(day, minute, "Asia/Kolkata"), dayOf = (at: number) => dayFor(at, "Asia/Kolkata");

process.env.TENANT_CUSTOM_DOMAINS_ENABLED = "true";
const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const secret = () => randomUUID().replace(/-/g, "");
const HOUR = 3_600_000;

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Client } = require("pg"), direct = new Client({ connectionString: d.directDatabaseUrl() });
  await direct.connect();
  const q = async (sql: string, args: unknown[] = []) => (await direct.query(sql, args)).rows as any[];
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const refused = async (work: Promise<unknown>, pattern: RegExp, label: string) => { await assert.rejects(work, (error: any) => { assert.match(String(error?.message), pattern, label); return true; }, label); checks++; };
  const isolation = process.env.ENFORCE_TENANT_RLS;
  process.env.ENFORCE_TENANT_RLS = "false";
  const workspace = (name: string) => createTenantWithAdmin({ name: `${name} ${randomUUID().slice(0, 8)}`, adminName: "Demo Admin", adminEmail: `pi.${randomUUID().slice(0, 8)}@smoke.invalid`, adminPassword: `Aa1!${secret()}` });
  const one = await workspace("Portal interviews"), two = await workspace("Portal interviews other"), { tenantId } = one, both = [one, two];
  process.env.ENFORCE_TENANT_RLS = isolation ?? "false";
  try {
    for (const { tenantId: id } of both) for (const key of ["PORTALS", "PRODUCT_CATALOG"]) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = excluded.status`, [randomUUID(), id, key]);
    const as = async <T>(who: { tenantId: string; userId: string }, work: (user: any) => Promise<T>): Promise<T> => { const [{ roleId }] = await q(`select "roleId" from "User" where id = $1`, [who.userId]); return runWithTenantContext({ tenantId: who.tenantId, userId: who.userId, roleId }, async () => work(await getCurrentUserById(who.userId))); };
    const inside = <T>(work: () => Promise<T>, tenant = tenantId) => runWithTenantContext({ tenantId: tenant, userId: null, roleId: null }, work);

    // ---- People of the workspace: two interviewers who may only look at portals, one of them with nobody's leads
    const colleague = async (name: string, permissions: object, tenant = tenantId) => {
      const roleId = randomUUID(), userId = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenant, `${name} ${roleId.slice(0, 6)}`, JSON.stringify(permissions)]);
      await q(`insert into "User" (id, "tenantId", "roleId", name, email, password, status, "updatedAt") values ($1, $2, $3, $4, $5, 'x', 'ACTIVE', now())`, [userId, tenant, roleId, name, `${userId.slice(0, 8)}@smoke.invalid`]);
      return { tenantId: tenant, userId };
    };
    const looks = { modules: { portals: "read", leads: "read" }, recordAccess: "OWN" };
    const ira = await colleague("Ira Demo", looks), jay = await colleague("Jay Demo", looks), noor = await colleague("Noor Demo", { modules: { leads: "read" } }), far = await colleague("Far Demo", looks, two.tenantId);

    // ---- A portal for a programme with four stages
    const group = randomUUID(), university = randomUUID(), programme = randomUUID(), second = randomUUID(), stages: Record<string, string> = {};
    await q('insert into "ProductCatalog" (id,"tenantId",name) values ($1,$2,$3)', [group, tenantId, "Catalogue"]);
    await q('insert into "University" (id,"tenantId","catalogId",name) values ($1,$2,$3,$4)', [university, tenantId, group, "City University"]);
    for (const [id, name] of [[programme, "Design"], [second, "Law"]]) {
      await q('insert into "Program" (id,"tenantId","universityId",name,"durationMonths") values ($1,$2,$3,$4,36)', [id, tenantId, university, name]);
      for (const [at, stage] of ["New", "To interview", "Interview booked", "Closed"].entries()) { const key = `${name} ${stage}`; stages[key] = randomUUID(); await q('insert into "ApplicationStage" (id,"tenantId","programId",name,"order","isClosed") values ($1,$2,$3,$4,$5,$6)', [stages[key], tenantId, id, stage, at, stage === "Closed"]); }
    }
    const { id: portalId } = await as(one, (user) => store.createPortal(user, { name: "Apply here", packKey: "education" }));
    const field = (key: string, type: string, label: string, rest: object = {}) => ({ id: newId(), key, type, label, required: true, width: "full", ...rest });
    await as(one, async (user) => {
      const now = await store.getPortal(user, portalId), document = structuredClone(now.portal.draft) as any;
      document.pages.find((page: any) => page.path === "privacy").sections = [{ id: newId(), type: "section", props: { width: "narrow" }, children: [{ id: newId(), type: "text", props: { html: "<p>We keep what you send for two years.</p>" } }] }];
      document.forms.find((form: any) => form.purpose === "SUBMISSION").steps = [{ id: "about", title: "About you", fields: [field("programme", "programme", "Programme", { mapTo: "application.programId" }), field("firstName", "text", "First name", { mapTo: "lead.firstName" })] }];
      await store.saveDraft(user, portalId, { document, baseRevision: now.portal.draftRevision });
      for (const to of ["LIVE", "STAGING"]) await store.publishPortal(user, portalId, { to } as never);
    });
    for (const environment of ["LIVE", "STAGING"]) await q(`insert into "PortalDomain" (id, "tenantId", "portalId", environment, hostname, token, status, "isMain", "checkedAt") values ($1, $2, $3, $4, $5, $6, 'CONNECTED', true, now())`, [randomUUID(), tenantId, portalId, environment, `${environment.toLowerCase()}-${portalId.slice(0, 8)}.example.test`, secret()]);
    forgetPortalHosts();
    const settings = async (interviews: object) => as(one, async (user) => { const now = await store.getPortal(user, portalId); await store.changePortal(user, portalId, { settings: { ...(now.portal.settings as object), interviews: { ...(now.portal.settings as any).interviews, ...interviews } } }); });
    await settings({ on: true, stageIds: [stages["Design To interview"]], bookedStageId: stages["Design Interview booked"], minutes: 30, noticeHours: 1, daysAhead: 14, text: "Have your ID ready." });
    const live = async () => (await inside(() => siteForPortal(tenantId, portalId, false)))!, staging = async () => (await inside(() => siteForPortal(tenantId, portalId, true)))!;

    // ---- Hours
    const day = nextDay(dayOf(Date.now()), 3), later = nextDay(day, 1);
    await refused(as(ira, (user) => team.saveInterviewer(user, portalId, { userId: ira.userId })), /Ask somebody who manages/, "nobody makes themselves an interviewer");
    await refused(as(noor, (user) => team.interviewSetup(user, portalId)), /ACCESS_DENIED/, "without Portals nothing is seen");
    await refused(as(one, (user) => team.saveInterviewer(user, portalId, { userId: far.userId })), /isn't in the workspace/, "nor is somebody of another workspace one");
    await refused(as(one, (user) => team.saveInterviewer(user, portalId, { userId: ira.userId, meetingUrl: "javascript:alert(1)" })), /https/, "a meeting link is a web address");
    for (const who of [ira, jay]) await as(one, (user) => team.saveInterviewer(user, portalId, { userId: who.userId }));
    await as(ira, (user) => team.saveInterviewer(user, portalId, { userId: ira.userId, meetingUrl: "https://meet.example.test/ira" }));
    await refused(as(ira, (user) => team.addTimes(user, portalId, { kind: "ONCE", userId: jay.userId, fromDate: day, startMinute: 600, endMinute: 660 })), /only change your own/, "an interviewer sets their own hours only");
    await refused(as(ira, (user) => team.addTimes(user, portalId, { kind: "ONCE", userId: ira.userId, fromDate: day, startMinute: 660, endMinute: 600 })), /after the start/, "an end before the start is refused");
    await as(ira, (user) => team.addTimes(user, portalId, { kind: "WEEKLY", userId: ira.userId, weekdays: [weekdayOf(day)], startMinute: 600, endMinute: 690 }));
    await as(ira, (user) => team.addTimes(user, portalId, { kind: "OFF", userId: ira.userId, fromDate: nextDay(day, 7), startMinute: 0, endMinute: 1440 }));
    const setup = await as(one, (user) => team.addTimes(user, portalId, { kind: "ONCE", userId: jay.userId, fromDate: day, startMinute: 600, endMinute: 630 }));
    equal(setup.interviewers.map((entry) => [entry.name, entry.times.map((time) => time.kind), entry.meetingUrl]), [["Ira Demo", ["WEEKLY", "OFF"], "https://meet.example.test/ira"], ["Jay Demo", ["ONCE"], null]], "a manager sets anybody's, and sees all");
    equal([(await as(ira, (user) => team.interviewSetup(user, portalId))).interviewers.map((entry) => entry.canChange), (await as(ira, (user) => team.interviewSetup(user, portalId))).people], [[true, false], []], "an interviewer sees who else there is, not the list of everybody");

    // ---- People of the portal
    type Who = { site: SiteContext; account: AccountRow; id: string };
    const applicant = async (name: string, at = "To interview", program = programme, test = false): Promise<Who> => {
      const site = test ? await staging() : await live(), accountId = randomUUID();
      await q(`insert into "PortalAccount" (id, "tenantId", "portalId", "isTest", name, email, phone, "emailVerifiedAt") values ($1, $2, $3, $4, $5, $6, '+919000000001', now())`, [accountId, tenantId, portalId, test, name, `${accountId.slice(0, 8)}@smoke.invalid`]);
      if (test) await q(`insert into "PortalTester" (id, "tenantId", "portalId", name, email) values ($1, $2, $3, $4, $5)`, [randomUUID(), tenantId, portalId, name, `${accountId.slice(0, 8)}@smoke.invalid`]);
      const account = (await inside(() => accountById(tenantId, accountId)))!, { id } = await inside(() => startSubmission(site, account, { programId: program, requestKey: randomUUID() }));
      let now = await inside(() => submissionDetail(site, account, id));
      await inside(() => saveAnswers(site, account, id, { answers: { ...now.answers, firstName: name.split(" ")[0] }, revision: now.revision }));
      now = await inside(() => submissionDetail(site, account, id));
      await inside(() => sendIn(site, account, id, { revision: now.revision, declaration: true }, "10.0.0.1"));
      const who = { site, account, id };
      if (!test && at !== "New") await toStage(who, `${program === second ? "Law" : "Design"} ${at}`);
      return who;
    };
    const toStage = (who: Who, stage: string) => q(`update "Application" set "stageId" = $2 where id = (select "applicationId" from "PortalSubmission" where id = $1)`, [who.id, stages[stage]]);
    const stageOf = async (who: Who) => (await q(`select s.name from "PortalSubmission" p join "Application" a on a.id = p."applicationId" join "ApplicationStage" s on s.id = a."stageId" where p.id = $1`, [who.id]))[0]?.name;
    const see = async (who: Who) => (await inside(async () => submissionDetail((await siteForPortal(tenantId, portalId, who.site.isTest))!, who.account, who.id)));
    const times = async (who: Who) => (await inside(async () => visit.timesForPerson((await siteForPortal(tenantId, portalId, who.site.isTest))!, who.account, who.id))).times.map((entry) => Date.parse(entry));
    const book = async (who: Who, at: number, requestKey = randomUUID()) => inside(async () => visit.bookInterview((await siteForPortal(tenantId, portalId, who.site.isTest))!, who.account, who.id, { startsAt: new Date(at).toISOString(), requestKey }));
    const cancel = (who: Who) => inside(async () => visit.cancelByPerson((await siteForPortal(tenantId, portalId, who.site.isTest))!, who.account, who.id));
    const rows = (who: Who) => q(`select id, status, "interviewerId" as by, "startsAt" as at, "meetingUrl" as link, changes, "stageDue" as due, revision from "PortalInterview" where "submissionId" = $1 order by "createdAt"`, [who.id]);
    const mails = async (who: Who, pattern: string) => (await q(`select subject, body from "CommunicationOutbox" where "tenantId" = $1 and recipient = $2 and subject ilike $3 order by "createdAt"`, [tenantId, who.account.email, pattern])) as Array<{ subject: string; body: string }>;
    const told = async (userId: string, title: string) => (await q(`select count(*)::int as n from "Notification" where "userId" = $1 and title = $2`, [userId, title]))[0].n as number;
    const [ten, half, eleven] = [600, 630, 660].map((minute) => atMinute(day, minute));

    // ---- When it opens
    const early = await applicant("Early Demo", "New");
    equal([(await see(early)).interview, (await see(early)).cards.some((card) => card.kind === "INTERVIEW")], [null, false], "before its stage there is nothing to see");
    await refused(times(early), /can't be booked at the moment/, "nor to book");
    const asha = await applicant("Asha Demo"), law = await applicant("Law Demo", "To interview", second);
    equal([(await see(asha)).interview?.state, (await see(asha)).cards[0], (await see(asha)).todo.map((entry) => entry.kind)], ["OPEN", { kind: "INTERVIEW", state: "TODO", done: 0, of: 0, progress: 0, text: "Choose a time for your interview", href: null }, ["INTERVIEW"]], "at the stage it is the next thing to do");
    equal((await see(law)).interview?.state, "OPEN", "the stage of the same name in another programme opens it as well");
    equal((await inside(async () => submissionList(await live(), asha.account))).map((entry) => entry.todo[0]?.text), ["Choose a time for your interview"], "their list says so");
    equal(await times(asha), [ten, half, eleven], "the hours of both, each time once; a week later is a day off");
    await refused(inside(async () => visit.timesForPerson(await live(), early.account, asha.id)), /belongs to somebody else/, "not for somebody else's application");
    await refused(inside(async () => visit.bookInterview(await live(), { ...asha.account, kind: "PARTNER" } as never, asha.id, { startsAt: new Date(ten).toISOString(), requestKey: randomUUID() })), /Only the person/, "a partner doesn't choose for them");
    await refused(book(asha, ten + 60_000), /just been taken/, "only a time that was offered");

    // ---- A call booked on a booking page takes the interviewer's time as well
    const call = async (userId: string, at: number) => { const callId = randomUUID(); await q(`insert into "Booking" (id, "tenantId", "userId", kind, "startsAt", "endsAt", name, "tokenHash", "bookedBy") values ($1, $2, $3, 'PHONE', $4, $5, 'Caller Demo', $1, 'STAFF')`, [callId, tenantId, userId, new Date(at + 600_000), new Date(at + 900_000)]); return callId; };
    const irasCall = await call(ira.userId, ten);
    equal(await times(asha), [ten, half, eleven], "one of the two has a call then: the time is still offered");
    await call(jay.userId, ten);
    equal(await times(asha), [half, eleven], "both have one: it isn't");
    await refused(book(asha, ten), /just been taken/, "nor can it be booked");
    await refused(as(one, (user) => team.bookByStaff(user, asha.id, { startsAt: new Date(ten).toISOString(), interviewerId: ira.userId })), /just been taken/, "by staff neither");
    await q(`update "Booking" set status = 'CANCELLED' where id = $1`, [irasCall]);
    equal(await times(asha), [ten, half, eleven], "a cancelled call gives the time back");
    await q(`delete from "Booking" where "tenantId" = $1`, [tenantId]);

    // ---- Booking, and two people after the same time
    const key = randomUUID();
    await Promise.all([book(asha, half, key), book(asha, half, key)]);
    const [first] = await rows(asha);
    equal([(await rows(asha)).length, first.status, first.by, first.link, first.due], [1, "BOOKED", ira.userId, "https://meet.example.test/ira", false], "pressed twice it is booked once, with the interviewer's own link");
    equal(await stageOf(asha), "Interview booked", "and the application moved on by itself");
    let seen = (await see(asha)).interview!;
    equal([seen.state, seen.booking?.with, seen.booking?.meetingUrl, seen.booking?.canChange, seen.booking?.changesLeft, (await see(asha)).cards[0].state], ["BOOKED", "Ira Demo", "https://meet.example.test/ira", true, 2, "WAITING"], "the person sees when, with whom and where");
    const booked = await mails(asha, "%interview is booked%");
    equal([booked.length, /meet\.example\.test\/ira/.test(booked[0].body), /Have your ID ready/.test(booked[0].body), await told(ira.userId, "New interview")], [1, true, true, 1], "both hear of it once");
    equal(/BEGIN:VEVENT[\s\S]*DTSTART:/.test(await inside(async () => visit.calendarForPerson(await live(), asha.account, asha.id))), true, "there is a file for the calendar");
    const crowd = await Promise.all(["Bina", "Carl", "Dev", "Esha"].map((name) => applicant(`${name} Demo`)));
    const race = await Promise.allSettled(crowd.map((who) => book(who, ten))), won = crowd.filter((_, at) => race[at].status === "fulfilled"), lost = crowd.filter((_, at) => race[at].status === "rejected");
    equal([won.length, new Set((await Promise.all(won.map(rows))).map(([row]) => row.by)).size, race.filter((entry) => entry.status === "rejected").every((entry) => /just been taken/.test(String((entry as PromiseRejectedResult).reason?.message)))], [2, 2, true], "four at once for a time two can hold: two get it, one each");
    await refused(q(`insert into "PortalInterview" (id, "tenantId", "portalId", "submissionId", "accountId", "interviewerId", "startsAt", "endsAt", "bookedBy") values ('x', $1, $2, $3, $4, $5, $6, $7, 'STAFF')`, [tenantId, portalId, lost[0].id, lost[0].account.id, ira.userId, new Date(half), new Date(half + 1000)]), /PortalInterview_time/, "the database holds it as well");

    // ---- Moving and cancelling, at most twice
    equal(await times(asha), [eleven], "their own time isn't offered again");
    await book(asha, eleven);
    equal([(await rows(asha)).map((row) => [row.status, +row.at, row.changes, row.revision]), (await mails(asha, "%new time%")).length, await told(ira.userId, "An interview was moved")], [[["BOOKED", eleven, 1, 2]], 1, 1], "it is moved, not booked twice");
    equal(await times(lost[0]), [half], "and the old time is free again");
    await cancel(asha);
    seen = (await see(asha)).interview!;
    equal([(await rows(asha)).map((row) => [row.status, row.changes]), seen.state, await told(ira.userId, "Interview cancelled")], [[["CANCELLED", 2]], "OPEN", 1], "cancelled, it can be booked again although the application moved on");
    await book(asha, eleven);
    seen = (await see(asha)).interview!;
    equal([seen.booking?.canChange, seen.booking?.changesLeft], [false, 0], "that was the second change");
    await refused(cancel(asha), /as often as is possible/, "a third is refused");
    await q(`update "PortalInterview" set "startsAt" = now() + interval '20 hours', "endsAt" = now() + interval '21 hours' where "submissionId" = $1`, [won[0].id]);
    await refused(cancel(won[0]), /24 hours before/, "and so is one a day before");
    await refused(times(won[0]), /24 hours before/, "neither can it be moved then");

    // ---- What staff do
    const list = async (who: typeof one, params: Record<string, string> = {}) => (await as(who, (user) => team.listInterviews(user, new URLSearchParams(params)))).interviews;
    const [ashas] = (await rows(asha)).slice(-1);
    equal([(await list(one)).length, (await list(ira)).every((entry) => entry.interviewer.id === ira.userId), (await list(jay)).length, (await as(far, (user) => team.listInterviews(user, new URLSearchParams()))).interviews.length], [3, true, 1, 0], "an interviewer sees their own, an admin all, another workspace none");
    await refused(as(jay, (user) => team.changeInterview(user, ashas.id, { do: "CANCEL" })), /don't have access/, "somebody else's can't be changed");
    await refused(as(far, (user) => team.changeInterview(user, ashas.id, { do: "CANCEL" })), /don't have access/, "nor from another workspace");
    const busy = (await rows(won.find((who) => who !== asha)!))[0];
    await refused(as(one, (user) => team.changeInterview(user, ashas.id, { do: "CHANGE", interviewerId: busy.by, startsAt: new Date(+busy.at).toISOString() })), /just been taken/, "staff can't book somebody twice either");
    await as(ira, (user) => team.changeInterview(user, ashas.id, { do: "CHANGE", meetingUrl: "https://meet.example.test/other" }));
    equal([(await mails(asha, "The link for your interview%")).length, (await see(asha)).interview?.booking?.meetingUrl, (await rows(asha)).at(-1).changes], [1, "https://meet.example.test/other", 0], "a new link is sent, and counts as no change of the person");
    await as(one, (user) => team.changeInterview(user, ashas.id, { do: "CHANGE", interviewerId: jay.userId, startsAt: new Date(atMinute(later, 1000)).toISOString() }));
    equal([(await rows(asha)).at(-1).by, (await rows(asha)).at(-1).link, await told(ira.userId, "An interview isn't yours any more"), (await as(jay, (user) => team.timesForStaff(user, asha.id))).interviewers.length], [jay.userId, null, 1, 2], "given to somebody else, at any free time, with their link");
    await refused(as(one, (user) => team.changeInterview(user, ashas.id, { do: "DONE" })), /hasn't begun/, "it can't be over before it began");
    await refused(as(one, (user) => team.removeInterviewer(user, portalId, jay.userId)), /still have/, "nobody with interviews ahead is taken off");
    await q(`update "PortalInterview" set "startsAt" = now() - interval '1 hour', "endsAt" = now() - interval '30 minutes' where id = $1`, [ashas.id]);
    await as(jay, (user) => team.changeInterview(user, ashas.id, { do: "MISSED", mayRebook: true, note: "No answer" }));
    equal([(await see(asha)).interview?.state, (await see(asha)).timeline[0].title, JSON.stringify(await see(asha)).includes("No answer")], ["OPEN", "Interview missed", false], "one that was missed may be booked again when staff say so; the note stays inside");
    await as(one, (user) => team.bookByStaff(user, asha.id, { startsAt: new Date(atMinute(later, 1000)).toISOString(), interviewerId: ira.userId }));
    await refused(as(one, (user) => team.bookByStaff(user, asha.id, { startsAt: new Date(atMinute(later, 1100)).toISOString(), interviewerId: ira.userId })), /booked already/, "staff book for the person, once");
    await refused(as(ira, (user) => team.bookByStaff(user, law.id, { startsAt: new Date(atMinute(later, 1100)).toISOString(), interviewerId: ira.userId })), /don't have access/, "only for somebody they can open");
    const last = (await rows(asha)).at(-1);
    await q(`update "PortalInterview" set "startsAt" = now() - interval '1 hour', "endsAt" = now() - interval '30 minutes' where id = $1`, [last.id]);
    await as(ira, (user) => team.changeInterview(user, last.id, { do: "DONE", note: "Strong" }));
    equal([(await see(asha)).interview?.state, (await see(asha)).cards.find((card) => card.kind === "INTERVIEW")?.state], ["DONE", "DONE"], "once held it is done");
    await refused(times(asha), /can't be booked/, "and no other is booked");

    // ---- Reminders
    const [soon] = await rows(won[0]), remind = (at: number) => inside(() => visit.remindOne(tenantId, soon.id, at));
    await q(`update "PortalInterview" set "bookedAt" = now() - interval '3 days' where id = $1`, [soon.id]);
    equal([await remind(+soon.at - 25 * HOUR), await remind(+soon.at - 24 * HOUR), await remind(+soon.at - 23 * HOUR), await remind(+soon.at - HOUR), await remind(+soon.at - HOUR / 2), await remind(+soon.at + 1)], [null, 24, null, 1, null, null], "a day before and an hour before, once each");
    equal([(await mails(won[0], "Your interview is on%")).length, await told(soon.by, "Interview soon")], [2, 1], "the interviewer hears of it an hour before");
    await q(`update "PortalInterview" set reminded = '{}', "bookedAt" = now() where id = $1`, [soon.id]);
    equal(await remind(Date.now()), null, "none that was due before the booking");

    // ---- Withdrawn, and a stage that holds
    await inside(async () => withdraw(await live(), won[0].account, won[0].id));
    await visit.interviewRound();
    equal((await rows(won[0])).map((row) => row.status), ["CANCELLED"], "withdrawn: the interviewer's time is free again");
    await q(`update "ApplicationStage" set "requiresVerifiedDocuments" = true where id = $1`, [stages["Design Interview booked"]]);
    await q(`insert into "ApplicationChecklist" (id, "tenantId", "programId", name, "isRequired", "isActive", "order") values ($1, $2, $3, 'Marksheet', true, true, 1)`, [randomUUID(), tenantId, programme]);
    await book(lost[0], half);
    equal([await stageOf(lost[0]), (await rows(lost[0]))[0].due, await told(one.userId, "Interview booked, but the stage stayed")], ["To interview", false, 1], "a stage that asks for more keeps it where it is, and staff hear of it");

    // ---- The test version
    const tester = await applicant("Test Demo", "New", programme, true);
    equal([(await see(tester)).interview?.state, (await times(tester)).includes(half)], ["OPEN", true], "a tester can try it, and real bookings are no obstacle");
    const heard = await told(ira.userId, "New interview") + await told(jay.userId, "New interview");
    await book(tester, half);
    equal([(await rows(tester)).length, await told(ira.userId, "New interview") + await told(jay.userId, "New interview") - heard, (await list(one, { test: "1" })).length, (await mails(tester, "[Test] Your interview is booked")).length], [1, 0, 1, 1], "no interviewer hears of a test");

    // ---- Not sent in yet, and turned down
    {
      const early = await live(), earlyId = randomUUID();
      await q(`insert into "PortalAccount" (id, "tenantId", "portalId", "isTest", name, email, "emailVerifiedAt") values ($1, $2, $3, false, 'Draft Demo', $4, now())`, [earlyId, tenantId, portalId, `${earlyId.slice(0, 8)}@smoke.invalid`]);
      const earlyAccount = (await inside(() => accountById(tenantId, earlyId)))!, draft = await inside(() => startSubmission(early, earlyAccount, { programId: programme, requestKey: randomUUID() }));
      await refused(as(one, (user) => team.bookByStaff(user, draft.id, { startsAt: new Date(atMinute(nextDay(nextDay(day)), 600)).toISOString(), interviewerId: ira.userId })), /once the .* is sent in/, "staff can't book for something that isn't sent in: its page has no place for it");
      const later = Date.now() + 40 * 24 * HOUR, turned = await applicant("Turned Demo");
      await as(one, (user) => team.bookByStaff(user, turned.id, { startsAt: new Date(later).toISOString(), interviewerId: ira.userId }));
      await toStage(turned, "Design Closed");
      const [held] = await rows(turned), before = await mails(turned, "%interview%");
      equal(await inside(() => visit.remindOne(tenantId, held.id, later - 20 * HOUR)), null, "turned down since: no reminder");
      equal([(await mails(turned, "%interview%")).length - before.length, await told(ira.userId, "Interview of a closed one"), (await rows(turned))[0].status], [0, 1, "BOOKED"], "the person isn't asked to come, the interviewer hears why, and staff decide");
      await q(`update "PortalInterview" set "startsAt" = now() - interval '2 hours', "endsAt" = now() - interval '1 hour' where id = $1`, [held.id]);
      await as(one, (user) => team.changeInterview(user, held.id, { do: "MISSED", mayRebook: true }));
      await refused(times(turned), /can't be booked/, "nor can they book again after they missed it");
    }

    // ---- A workspace elsewhere: the same hours by its own clock
    const elsewhere = (zone: string | null) => q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3) on conflict ("tenantId") do update set "featureFlags" = case when $4::text is null then coalesce("TenantConfig"."featureFlags", '{}'::jsonb) - 'generalSettings' else coalesce("TenantConfig"."featureFlags", '{}'::jsonb) || $3 end`, [randomUUID(), tenantId, { generalSettings: { timezone: zone } }, zone]).finally(() => forgetWorkspaceSetup(tenantId));
    await elsewhere("Asia/Dubai");
    const dubaiTen = minuteIn(day, 600, "Asia/Dubai"), there = await times(law);
    equal([dubaiTen - ten, there.includes(dubaiTen), there.includes(ten)], [90 * 60_000, true, false], "ten o'clock of a workspace in Dubai is ten o'clock there");
    await book(law, dubaiTen);
    equal([(await mails(law, "Your interview is booked")).length, (await as(one, (user) => team.listInterviews(user, new URLSearchParams({ submissionId: law.id })))).interviews[0].when.endsWith("at 10:00 am (Gulf Standard Time)")], [1, true], "and everybody reads it with the name of that clock");
    await as(one, async (user) => team.changeInterview(user, (await rows(law))[0].id, { do: "CANCEL" }));
    await elsewhere(null);

    // ---- Switched off, somebody who left, and a privacy request
    await settings({ on: false });
    await refused(times(law), /can't be booked/, "switched off, nothing can be booked");
    equal((await see(lost[0])).interview?.state, "BOOKED", "and what is booked stays");
    await settings({ on: true });
    await q(`update "User" set status = 'INACTIVE' where id = $1`, [jay.userId]);
    equal(await times(law), [...((await rows(won[1]))[0].by === ira.userId ? [] : [ten]), eleven], "somebody who left has no times any more");
    const [{ leadId }] = await q(`select "leadId" from "PortalSubmission" where id = $1`, [asha.id]);
    equal((await as(one, () => portalDataAbout(tenantId, leadId)))?.interviews.length, 3, "a person's file has their interviews");
    await as(one, (user) => erasePortalPerson(user, tenantId, leadId));
    equal(await rows(asha), [], "and a privacy delete takes them away");
    console.log(`portal-interviews-smoke: ${checks} checks passed`);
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
