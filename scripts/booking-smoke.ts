/**
 * Local-only real-database check of the booking pages (docs/crm/FIRST_CONTACT_PLAN.md, "Booking pages"): free times, a
 * stranger and somebody the CRM knows, codes, links, two at once, moving and cancelling, what staff see, the round of
 * every minute, a privacy delete, and the workspaces kept apart. Temporary tenants, nothing is sent.
 * Run: tsx scripts/booking-smoke.ts
 */
import { createRequire } from "module";
import { randomBytes, randomUUID } from "crypto";
import assert from "node:assert/strict";
import { BOOKING_START } from "../src/lib/booking/settings";
import { runInWorkspace } from "../src/lib/db/tenant-context";
import { deleteLeadsForTenant } from "../src/lib/repositories/leads-postgres";
import { getPrivacyRequestDownload, runPrivacyDeleteForLead, runPrivacyExportForLead } from "../src/lib/repositories/privacy-postgres";
import { makeBookingLink } from "../src/lib/server/booking/links";
import * as pages from "../src/lib/server/booking/pages";
import * as staff from "../src/lib/server/booking/staff";
import { sweepBookings } from "../src/lib/server/booking/sweep";
import * as visitorApi from "../src/lib/server/booking/visitor";
import { maskNotificationsForUser } from "../src/lib/server/notification-privacy";
import { restoreFromRecycleBin } from "../src/lib/server/recycle-bin";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const MINUTE = 60_000, HOUR = 60 * MINUTE;

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  process.env.JWT_SECRET ||= randomBytes(32).toString("hex");
  const { Client } = require("pg"), direct = new Client({ connectionString: d.directDatabaseUrl() });
  await direct.connect();
  const q = async (sql: string, args: unknown[] = []) => (await direct.query(sql, args)).rows as any[];
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const same = (a: unknown, b: unknown, label: string) => { assert.deepEqual(a, b, label); checks++; };
  const refused = async (work: Promise<unknown>, want: { status?: number; code?: string; says?: RegExp }, label: string) => {
    await assert.rejects(work, (error: any) => { if (want.status) assert.equal(error.status, want.status, `${label}: ${error.message}`); if (want.code) assert.equal(error.code, want.code, `${label}: ${error.message}`); if (want.says) assert.match(error.message, want.says, label); return true; }, label); checks++;
  };
  const tenants = [randomUUID(), randomUUID()], [tenantId, otherId] = tenants, ip = () => `198.51.100.${1 + Math.floor(Math.random() * 250)}-${randomUUID().slice(0, 6)}`;
  // Each visitor comes from somewhere else, unless a check is about just that.
  const visitor = { ...visitorApi, bookByVisitor: (slug: string, raw: unknown, held: { ip?: string; link?: string; challenge?: string }) => visitorApi.bookByVisitor(slug, raw, { ip: ip(), ...held }) };
  try {
    // ---- Two workspaces
    const made: Record<string, { admin: any; type: string; people: string }> = {};
    for (const id of tenants) {
      await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Booking check', now())`, [id]);
      const object = async (name: string) => { const key = randomUUID(); await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "isCustom", "createdAt", "updatedAt") values ($1, $2, $3, $3, false, now(), now())`, [key, id, name]); return key; };
      const people = await object("lead"), deal = await object("opportunity"), type = randomUUID();
      await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Admission', now())`, [type, id, deal]);
      await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "isClosed", "isWon", "updatedAt") values ($1, $2, $3, 'New', 1, false, false, now())`, [randomUUID(), id, type]);
      made[id] = { admin: null, type, people };
    }
    const role = async (tenant: string, name: string, permissions: object) => { const id = randomUUID(), row = { id, name, permissions }; await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenant, name, JSON.stringify(permissions)]); return row; };
    const team = randomUUID();
    await q(`insert into "Team" (id, "tenantId", name, "isActive", "updatedAt") values ($1, $2, 'Counsellors', true, now())`, [team, tenantId]);
    // Round the clock, all week: the check gives the same answer at any hour.
    const person = async (tenant: string, name: string, itsRole: { id: string }, more: { inTeam?: boolean; reportsTo?: string; admin?: boolean } = {}) => {
      const id = randomUUID();
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "teamId", "managerId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, 'ACTIVE', $6, $7, now())`, [id, tenant, `${id.slice(0, 8)}@check.invalid`, name, itsRole.id, more.inTeam ? team : null, more.reportsTo ?? null]);
      await q(`insert into "AgentAvailability" (id, "tenantId", "userId", "workingHours", "updatedAt") values ($1, $2, $3, $4, now())`, [randomUUID(), tenant, id, JSON.stringify({ enabled: true, start: "00:00", end: "23:59" })]);
      return { id, tenantId: tenant, roleId: itsRole.id, role: itsRole, isTenantAdmin: !!more.admin } as any;
    };
    const full = { recordAccess: "ALL", modules: { admin: "full", leads: "write", opportunities: "write", telephony: "write" } }, small = { recordAccess: "OWN", modules: { leads: "write", opportunities: "write", telephony: "write" } };
    const adminRole = await role(tenantId, "Admin", full), ownRole = await role(tenantId, "Counsellor", small), treeRole = await role(tenantId, "Lead counsellor", { ...small, recordAccess: "HIERARCHY" });
    const hiddenRole = await role(tenantId, "No numbers", { ...small, recordAccess: "ALL", fieldPermissions: { leads: { phone: "hidden", email: "hidden" } } });
    const admin = made[tenantId].admin = await person(tenantId, "Asha Admin", adminRole, { admin: true }), chief = await person(tenantId, "Chitra Chief", treeRole);
    const one = await person(tenantId, "Omar One", ownRole, { inTeam: true, reportsTo: chief.id }), two = await person(tenantId, "Tara Two", ownRole, { inTeam: true }), blind = await person(tenantId, "Bina Blind", hiddenRole);
    const stranger = made[otherId].admin = await person(otherId, "Other Admin", await role(otherId, "Admin", full), { admin: true });
    const as = <T>(who: any, work: () => Promise<T>) => runInWorkspace(who.tenantId, work);
    const lead = async (tenant: string, ownerId: string, name: string, email: string | null, phone: string | null) => { const id = randomUUID(); await q(`insert into "Lead" (id, "tenantId", "objectId", name, email, phone, "ownerId", "createdAt", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, now(), now())`, [id, tenant, made[tenant].people, name, email, phone, ownerId]); return id; };
    const leadRow = async (id: string) => (await q(`select * from "Lead" where id = $1`, [id]))[0];
    const count = async (table: string, tenant = tenantId) => (await q(`select count(*)::int as n from "${table}" where "tenantId" = $1`, [tenant]))[0].n as number;
    const everyDay = { ...BOOKING_START, noticeMinutes: 60, daysAhead: 5, everyMinutes: 30 as number, opportunityTypeId: made[tenantId].type };
    const week = { days: ["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"], start: "00:00", end: "23:59" };
    await q(`update "Team" set "workingHours" = $2 where id = $1`, [team, JSON.stringify(week)]);

    // ---- The pages: who may make which, and what doesn't fit
    await refused(as(one, () => pages.createPage(one, { kind: "TEAM", teamId: team })), { status: 403 }, "only an admin makes a page for a team");
    await refused(as(one, () => pages.createPage(one, { kind: "PERSON", userId: two.id })), { status: 403 }, "nobody makes a colleague's page");
    const teamPage = await as(admin, () => pages.createPage(admin, { kind: "TEAM", teamId: team, name: `Admissions ${tenantId.slice(0, 6)}` })), ownPageId = await as(one, () => pages.createPage(one, { kind: "PERSON", userId: one.id, name: `Omar ${tenantId.slice(0, 6)}` }));
    const pageOf = async (id: string) => (await as(admin, () => pages.pageById(tenantId, id)))!;
    const page = await pageOf(teamPage), slug = page.slug;
    check(!page.isActive && !(await pageOf(ownPageId)).isActive, "a new page is off");
    await refused(visitor.pageForVisitor(slug, undefined), { status: 404, code: "NOT_OPEN" }, "a page that is off isn't open");
    const save = async (who: any, id: string, change: object) => as(who, async () => pages.savePage(who, id, { version: (await pages.pageById(tenantId, id))!.version, ...change }));
    await save(admin, teamPage, { isActive: true, settings: everyDay });
    await refused(as(admin, () => pages.savePage(admin, teamPage, { version: 1, name: "Late" })), { status: 409 }, "an older version is refused");
    await refused(save(two, ownPageId, { name: "Mine now" }), { status: 403 }, "nobody changes a colleague's page");
    await refused(save(one, ownPageId, { slug }), { status: 409 }, "an address is there once");
    await refused(save(one, ownPageId, { isActive: true, settings: { ...everyDay, kinds: { ...everyDay.kinds, MEETING: { on: true, minutes: 30 } } } }), { status: 400, says: /meeting link/ }, "meetings need a link");
    await as(one, () => pages.saveHost(one, one.id, { meetingUrl: "https://meet.invalid/omar" }));
    await save(one, ownPageId, { isActive: true, settings: { ...everyDay, kinds: { ...everyDay.kinds, MEETING: { on: true, minutes: 30 } } } });
    await refused(as(two, () => pages.saveHost(two, one.id, { meetingUrl: "https://meet.invalid/x" })), { status: 403 }, "nobody changes a colleague's link");
    const seen = await visitor.pageForVisitor(slug, undefined);
    same([seen.visitor, seen.person, seen.kinds, seen.prove], [null, null, [{ kind: "PHONE", minutes: 15 }], ["EMAIL"]], "a stranger sees the page and nothing of the team");
    await refused(visitor.timesForVisitor(slug, "MEETING", undefined), { status: 400 }, "what isn't offered has no times");

    // ---- A stranger and somebody the CRM knows: the same answers
    const times = async (at = slug, link?: string) => (await visitor.timesForVisitor(at, "PHONE", link)).times;
    const knownMail = `known.${randomUUID().slice(0, 6)}@check.invalid`, knownLead = await lead(tenantId, two.id, "Kavya Known", knownMail, "+919800000101");
    const codeFor = async (address: string, tenant = tenantId) => /code is (\d{6})/.exec((await q(`select body from "CommunicationOutbox" where "tenantId" = $1 and recipient = $2 and "sourceType" = 'PORTAL_CODE' order by "createdAt" desc limit 1`, [tenant, address]))[0]?.body ?? "")?.[1] ?? "";
    const newMail = `new.${randomUUID().slice(0, 6)}@check.invalid`, challenges = [await visitor.sendCode(slug, { channel: "EMAIL", email: newMail, phone: "9800000102" }, ip()), await visitor.sendCode(slug, { channel: "EMAIL", email: knownMail, phone: "9800000999" }, ip())];
    check(challenges.every((entry) => /^[A-Za-z0-9_-]{43}$/.test(entry)), "asking for a code says the same to both");
    const free = await times(), form = (startsAt: string, more: object = {}) => ({ kind: "PHONE", startsAt, timeZone: "Asia/Dubai", ...more });
    check(free.length > 100 && Date.parse(free[0]) >= Date.now() + 59 * MINUTE, "times come after the notice");
    const book = (address: string, phone: string, startsAt: string, challenge: string, code: string, more: object = {}) => visitor.bookByVisitor(slug, form(startsAt, { name: "Nila New", email: address, phone, code, ...more }), { challenge });
    const answers: string[] = [];
    for (const [address, challenge] of [[newMail, challenges[0]], [knownMail, challenges[1]]]) { const right = await codeFor(address), wrong = String((Number(right) + 1) % 1_000_000).padStart(6, "0"); await book(address, "9800000102", free[2], challenge, wrong).then(() => answers.push("booked"), (error: any) => answers.push(`${error.status} ${error.code} ${error.message}`)); }
    check(answers[0] === answers[1] && answers[0].startsWith("400 CODE_WRONG"), "a wrong code says the same to both");
    await refused(book("somebody@check.invalid", "9800000102", free[2], challenges[0], await codeFor(newMail)), { status: 400, code: "CODE_ENDED" }, "a code proves only the address it went to");
    await refused(visitor.sendCode(slug, { channel: "SMS", phone: "9800000102" }, ip()), { status: 400 }, "a way that is off sends nothing");

    const before = { leads: await count("Lead"), known: await leadRow(knownLead) };
    const first = await book(newMail, "9800000102", free[2], challenges[0], await codeFor(newMail), { note: "Fees?" }), second = await book(knownMail, "9800000999", free[4], challenges[1], await codeFor(knownMail));
    same([Object.keys(first), Object.keys(second), first.token.length], [["token"], ["token"], 43], "both get a link and nothing more");
    const bookingBy = async (startsAt: string, who?: string) => (await q(`select * from "Booking" where "tenantId" = $1 and "startsAt" = $2 and status = 'BOOKED' and ($3::text is null or "userId" = $3)`, [tenantId, startsAt, who ?? null]))[0];
    const newBooking = await bookingBy(free[2]), knownBooking = await bookingBy(free[4]), newLead = await leadRow(newBooking.leadId);
    check(await count("Lead") === before.leads + 1 && newLead.email === newMail && newLead.ownerId === newBooking.userId && /^Booking page: /.test(newLead.source), "a stranger becomes a lead of whoever holds the booking");
    check(newBooking.opportunityId && (await q(`select "ownerId" from "Opportunity" where id = $1`, [newBooking.opportunityId]))[0].ownerId === newBooking.userId, "with the opportunity the page makes");
    same([knownBooking.leadId, knownBooking.userId], [knownLead, two.id], "whoever proves an address is that lead, with its owner");
    const after = await leadRow(knownLead);
    same([after.phone, after.email, after.ownerId], [before.known.phone, before.known.email, before.known.ownerId], "a number that wasn't proven changes nothing");
    const events = await q(`select way, "leadId", "leadResult" as result, origin from "CaptureEvent" where "tenantId" = $1`, [tenantId]);
    check(events.length === 2 && events.every((row) => row.way === "FORM") && events.some((row) => row.leadId === newLead.id && row.result === "CREATED"), "both are kept in the capture log");
    check((await q(`select 1 from "AuditLog" where "tenantId" = $1 and "entityType" = 'BOOKING' and action = 'CREATE'`, [tenantId])).length === 2, "and audited");
    check(!JSON.stringify(await q(`select * from "Booking" where "tenantId" = $1`, [tenantId])).includes(first.token), "the link itself is nowhere");
    check((await q(`select 1 from "Activity" where "tenantId" = $1 and "leadId" = $2`, [tenantId, newLead.id])).length > 0, "the booking is on the timeline");
    check((await q(`select 1 from "Notification" where "tenantId" = $1 and "userId" = $2`, [tenantId, newBooking.userId])).length > 0, "whoever holds it is told");
    const mail = (await q(`select body from "CommunicationOutbox" where "tenantId" = $1 and recipient = $2 and "sourceType" = 'PORTAL_MESSAGE'`, [tenantId, newMail]))[0]?.body ?? "";
    check(mail.includes(`/book/manage/${first.token}`) && mail.includes("/calendar") && mail.includes("Gulf Standard Time"), "the confirmation has the link, the calendar file and their own time");
    await refused(book(newMail, "9800000102", free[6], challenges[0], await codeFor(newMail)), { code: "CODE_ENDED" }, "a code is good for one booking");

    // Somebody writes a stranger's address and the number of a lead: only the address is proven.
    const sly = `sly.${randomUUID().slice(0, 6)}@check.invalid`, slyChallenge = await visitor.sendCode(slug, { channel: "EMAIL", email: sly }, ip());
    await book(sly, "+919800000101", free[8], slyChallenge, await codeFor(sly), { name: "Sly Person" });
    const victim = await leadRow(knownLead);
    same([victim.name, victim.email, victim.phone, victim.ownerId], ["Kavya Known", knownMail, "+919800000101", two.id], "an address nobody proved never changes the lead that has it");

    // ---- Two at once for one time
    const only = async (address: string) => { const challenge = await visitor.sendCode(slug, { channel: "EMAIL", email: address }, ip()); return { address, challenge, code: await codeFor(address) }; };
    const racers = [await only(`r1.${randomUUID().slice(0, 6)}@check.invalid`), await only(`r2.${randomUUID().slice(0, 6)}@check.invalid`), await only(`r3.${randomUUID().slice(0, 6)}@check.invalid`)];
    const race = await Promise.allSettled(racers.map((racer, at) => book(racer.address, `98000003${String(at).padStart(2, "0")}`, free[20], racer.challenge, racer.code)));
    const won = race.filter((entry) => entry.status === "fulfilled").length, lost = race.findIndex((entry) => entry.status === "rejected"), atOnce = await q(`select "userId" from "Booking" where "tenantId" = $1 and "startsAt" = $2 and status = 'BOOKED'`, [tenantId, free[20]]);
    check(won === 2 && atOnce.length === 2 && new Set(atOnce.map((row) => row.userId)).size === 2, "three at once for two free people: two bookings, one each");
    check((race[lost] as PromiseRejectedResult).reason.code === "TAKEN" && !(await times()).includes(free[20]), "the third hears that it is taken");
    check((await q(`select count(*)::int as n from "Lead" where "tenantId" = $1 and email = $2`, [tenantId, racers[lost].address]))[0].n === 0, "and leaves no lead behind");
    await visitor.bookByVisitor(slug, form(free[22], { name: "Third", email: racers[lost].address, phone: "9800000309" }), { challenge: racers[lost].challenge });
    check(await bookingBy(free[22]), "another time needs no new code");
    const own = (await pageOf(ownPageId)).slug, ownTimes = await times(own), solo = [await only(`s1.${randomUUID().slice(0, 6)}@check.invalid`), await only(`s2.${randomUUID().slice(0, 6)}@check.invalid`)], codes = [];
    for (const racer of solo) { const challenge = await visitor.sendCode(own, { channel: "EMAIL", email: `own.${racer.address}` }, ip()); codes.push({ challenge, code: await codeFor(`own.${racer.address}`), address: `own.${racer.address}` }); }
    const pair = await Promise.allSettled(codes.map((racer, at) => visitor.bookByVisitor(own, form(ownTimes[30], { name: "Solo", email: racer.address, phone: `98000004${String(at).padStart(2, "0")}`, code: racer.code }), { challenge: racer.challenge })));
    check(pair.filter((entry) => entry.status === "fulfilled").length === 1 && (await q(`select count(*)::int as n from "Booking" where "tenantId" = $1 and "userId" = $2 and "startsAt" = $3`, [tenantId, one.id, ownTimes[30]]))[0].n === 1, "two at once for one person: one booking");
    await refused(visitor.bookByVisitor(own, form(ownTimes[40], { name: "Solo", email: racers[0].address, phone: "9800000500", code: racers[0].code }), { challenge: slyChallenge }), { code: "CODE_ENDED" }, "a code of one page is nothing on another");

    // ---- A link from the CRM
    const linkLead = await lead(tenantId, two.id, "Lata Link", null, "+919800000601"), address = await makeBookingLink(tenantId, { leadId: linkLead, ownerId: two.id, teamId: team });
    const token = new URL(address!).searchParams.get("k")!;
    check(address!.includes(`/book/${slug}?k=`) && !JSON.stringify(await q(`select * from "BookingLink" where "tenantId" = $1`, [tenantId])).includes(token), "a link goes to the team's page, and only its hash is kept");
    check((await visitor.openLink(slug, token))!.maxAge > 13 * 86_400 && !(await visitor.openLink(slug, token.split("").reverse().join(""))) && !(await visitor.openLink(own, token)), "it opens its own page only");
    const greeted = await visitor.pageForVisitor(slug, token);
    same(greeted.visitor, { firstName: "Lata", needs: { phone: false, email: true } }, "the page knows the first name and what is missing, no more");
    check(!JSON.stringify(greeted).includes("9800000601"), "and never shows the number");
    const theirs = await times(slug, token), booked = await visitor.bookByVisitor(slug, form(theirs[50]), { link: token }), linked = await bookingBy(theirs[50], two.id);
    same([linked.leadId, linked.userId, linked.phone, linked.bookedBy], [linkLead, two.id, "+919800000601", "VISITOR"], "the link's lead is used, with its owner, without a code");
    check(await makeBookingLink(tenantId, { leadId: await lead(otherId, stranger.id, "Far", null, "+919800000602"), pageId: teamPage }) === null, "no link for a lead of another workspace");
    await visitor.bookByVisitor(slug, form(theirs[54]), { link: token }); await visitor.bookByVisitor(slug, form(theirs[58]), { link: token });
    await refused(visitor.bookByVisitor(slug, form(theirs[62]), { link: token }), { code: "TOO_MANY_BOOKINGS" }, "nobody fills the week");

    // ---- Moving and cancelling
    const now = await visitor.bookingForVisitor(booked.token);
    same([now.status, now.with, now.canMove, now.canCancel, now.timeZone, now.page], ["BOOKED", "Tara Two", true, true, "Asia/Dubai", slug], "the link shows the booking");
    const moveTo = (await visitor.timesToMove(booked.token)).times;
    check(!moveTo.includes(theirs[50]) && !moveTo.includes(theirs[54]), "the times to move to leave out what they have");
    for (let turn = 0; turn < 3; turn += 1) await visitor.changeByVisitor(booked.token, { do: "MOVE", startsAt: moveTo[70 + turn] });
    await refused(visitor.changeByVisitor(booked.token, { do: "MOVE", startsAt: moveTo[80] }), { status: 409, code: "LOCKED" }, "three times and no more");
    same([(await bookingBy(moveTo[72], two.id)).changes, (await bookingBy(moveTo[72], two.id)).round], [3, 4], "each move is counted");
    check((await times()).includes(theirs[50]), "the time before is free again");
    check(/BEGIN:VCALENDAR/.test(await visitor.calendarForVisitor(booked.token)), "there is a calendar file");
    await visitor.changeByVisitor(booked.token, { do: "CANCEL" }); await visitor.changeByVisitor(booked.token, { do: "CANCEL" });
    same([(await visitor.bookingForVisitor(booked.token)).status, (await visitor.bookingForVisitor(booked.token)).canMove], ["CANCELLED", false], "cancelled once, also when it is pressed twice");
    await refused(visitor.changeByVisitor(booked.token, { do: "MOVE", startsAt: moveTo[90] }), { code: "LOCKED" }, "what is cancelled can't be moved");
    await q(`update "Booking" set "startsAt" = now() - interval '26 hours', "endsAt" = now() - interval '25 hours' where id = $1`, [linked.id]);
    await refused(visitor.bookingForVisitor(booked.token), { status: 404, code: "LINK_ENDED" }, "a day after its time the link has ended");
    await q(`update "Booking" set "startsAt" = now() + interval '90 minutes', "endsAt" = now() + interval '105 minutes' where id = $1`, [newBooking.id]);
    await refused(visitor.changeByVisitor(first.token, { do: "CANCEL" }), { code: "LOCKED", says: /until 2 hours/ }, "too near to change");

    // ---- Days off and interviews take times away
    const today = new Date().toISOString().slice(0, 10), later = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
    await as(one, () => pages.saveHost(one, one.id, { daysOff: [{ from: today, until: later, note: "" }] }));
    same(await times(own), [], "nobody is booked on days off");
    await as(one, () => pages.saveHost(one, one.id, { daysOff: [] }));
    same((await as(one, () => pages.hostSettings(tenantId, one.id))).meetingUrl, "https://meet.invalid/omar", "the link stays when only the days change");

    // ---- Staff
    const list = (who: any, params: Record<string, string> = {}) => as(who, () => staff.listBookings(who, new URLSearchParams(params)));
    const all = await list(admin), mine = await list(one), below = await list(chief), none = await list(blind);
    check(all.bookings.some((row) => row.host.id === one.id) && all.bookings.some((row) => row.host.id === two.id) && all.people.length === 2 && all.teams.length === 1, "an admin sees all");
    check(mine.bookings.length > 0 && mine.bookings.every((row) => row.host.id === one.id) && below.bookings.length === mine.bookings.length && none.bookings.length === 0, "a person their own, a manager those below them");
    check((await list(admin, { userId: two.id })).bookings.every((row) => row.host.id === two.id) && (await list(admin, { teamId: team })).total === all.total, "by person and by team");
    const target = mine.bookings.find((row) => row.id !== newBooking.id && row.id !== knownBooking.id)!, twosBooking = all.bookings.find((row) => row.host.id === two.id)!;
    await q(`update "Booking" set "userId" = $2 where id = $1`, [twosBooking.id, blind.id]);
    const hidden = (await list(blind)).bookings[0];
    check(hidden.person.phone === null && hidden.person.phoneHidden && hidden.person.email === null && !/98000|\d{6}/.test(JSON.stringify([hidden.person, hidden.note])), "hidden numbers stay hidden");
    await q(`update "Booking" set "userId" = $2 where id = $1`, [twosBooking.id, two.id]);
    const foreign = await lead(tenantId, two.id, "Not Yours", null, "+919800000701");
    await q(`update "Booking" set "leadId" = $2 where id = $1`, [target.id, foreign]);
    const shownRow = (await list(one)).bookings.find((row) => row.id === target.id)!;
    check(shownRow.leadId === null && shownRow.person.email === null && !!shownRow.person.name, "of a lead they can't open they see the name");
    await refused(as(one, () => staff.bookingChoices(one, foreign)), { status: 404 }, "and can't book for it");
    await refused(as(one, () => staff.changeBooking(one, twosBooking.id, { do: "CANCEL" })), { status: 404 }, "nor change a colleague's booking");
    const forThem = await lead(tenantId, one.id, "Farid Forthem", `for.${randomUUID().slice(0, 6)}@check.invalid`, "+919800000801"), choices = await as(one, () => staff.bookingChoices(one, forThem));
    same([choices.pageId, choices.hasPhone, choices.coming.length], [ownPageId, true, 0], "Book for them starts with the owner's page");
    const staffTimes = await as(one, () => staff.staffTimes(one, new URLSearchParams({ pageId: ownPageId, kind: "MEETING" })));
    const given = await as(one, () => staff.bookForLead(one, { leadId: forThem, pageId: ownPageId, kind: "MEETING", startsAt: new Date(staffTimes.slots[60].startsAt).toISOString() }));
    const byStaff = (await q(`select * from "Booking" where id = $1`, [given.id]))[0];
    same([byStaff.bookedBy, byStaff.meetingUrl, byStaff.leadId, byStaff.kind], ["STAFF", "https://meet.invalid/omar", forThem, "MEETING"], "booked with their meeting link");
    await refused(as(one, () => staff.bookForLead(one, { leadId: forThem, pageId: ownPageId, kind: "PHONE", startsAt: byStaff.startsAt.toISOString() })), { status: 409, code: "TAKEN" }, "not twice at one time");
    await refused(as(one, () => staff.changeBooking(one, given.id, { do: "DONE" })), { status: 409 }, "what is ahead can't be done yet");
    await as(one, () => staff.changeBooking(one, given.id, { do: "MOVE", startsAt: new Date(staffTimes.slots[64].startsAt).toISOString() }));
    same([(await q(`select changes, round from "Booking" where id = $1`, [given.id]))[0]], [{ changes: 0, round: 2 }], "a move by staff doesn't use up theirs");
    await as(one, () => staff.changeBooking(one, given.id, { do: "CANCEL" }));
    same((await q(`select status, "endedBy" from "Booking" where id = $1`, [given.id]))[0], { status: "CANCELLED", endedBy: "STAFF" }, "and staff can cancel");

    // ---- What strangers can't do: fill the calendar, cost money, or find out who is known
    const fresh = (await times()).slice(150), asks = (address: string, from = ip()) => visitor.sendCode(slug, { channel: "EMAIL", email: address }, from), inbox = `plus.${randomUUID().slice(0, 6)}`, plus = (n: number) => `${inbox}+${n}@check.invalid`;
    for (let n = 0; n < 3; n += 1) await book(plus(n), "9800000910", fresh[n * 3], await asks(plus(n)), await codeFor(plus(n)));
    await refused(book(plus(9), "9800000910", fresh[12], await asks(plus(9)), await codeFor(plus(9))), { status: 409, code: "TOO_MANY_BOOKINGS" }, "plus-addresses are one person");
    await q(`delete from "Booking" where "tenantId" = $1 and email like $2`, [tenantId, `${inbox}+%`]);
    if (process.env.REDIS_URL) {
      const from = ip(), mails6 = [...Array(6)].map((_, n) => `c${n}.${randomUUID().slice(0, 6)}@check.invalid`), held: Array<{ address: string; challenge: string; code: string }> = [];
      for (const address of mails6) held.push({ address, challenge: await asks(address, from), code: await codeFor(address) });
      const go = (n: number) => visitor.bookByVisitor(slug, form(fresh[20 + n * 2], { name: "From One Place", email: held[n].address, phone: "9800000920", code: held[n].code }), { ip: from, challenge: held[n].challenge });
      const together = await Promise.allSettled(held.map((_, n) => go(n)));
      check(together.filter((entry) => entry.status === "fulfilled").length === 5 && (together.find((entry) => entry.status === "rejected") as PromiseRejectedResult).reason.code === "TOO_MANY", "five a day from one connection, also when six press at once");
      await refused(asks(`late.${mails6[0]}`, from), { status: 429, code: "TOO_MANY" }, "and no code for a sixth");
      const linkFrom = await makeBookingLink(tenantId, { leadId: await lead(tenantId, two.id, "Lina Link", "lina@check.invalid", "+919800000930"), pageId: teamPage }), key = new URL(linkFrom!).searchParams.get("k")!;
      check((await visitor.bookByVisitor(slug, form((await times(slug, key))[170]), { ip: from, link: key })).token, "somebody with our link isn't counted");
      await q(`delete from "Booking" where "tenantId" = $1 and name in ('From One Place', 'Lina Link')`, [tenantId]);
    }
    // The page with codes by SMS: only to the workspace's own country, and a blocked number hears what everybody hears.
    const settingsOf = async () => (await pageOf(teamPage)).settings, smsPage = async (prove: string[]) => save(admin, teamPage, { settings: { ...(await settingsOf()), prove } });
    await q(`insert into "CommunicationProviderConfig" (id, "tenantId", channel, "providerType", name, config, "isActive", "createdAt", "updatedAt") values ($1, $2, 'SMS', 'GENERIC_HTTP', 'Check', $3, true, now(), now())`, [randomUUID(), tenantId, JSON.stringify({ endpointUrl: "http://127.0.0.1:9/" })]);
    await smsPage(["EMAIL", "SMS"]);
    same((await visitor.pageForVisitor(slug, undefined)).prove, ["EMAIL", "SMS"], "the page offers codes by SMS");
    const bySms = (phone: string) => visitor.sendCode(slug, { channel: "SMS", phone }, ip());
    await refused(bySms("+447400123456"), { status: 400, code: "OTHER_COUNTRY", says: /numbers in India\. Choose email/ }, "no code by SMS to another country");
    await smsPage(["SMS"]); await refused(bySms("+18765550123"), { status: 400, code: "OTHER_COUNTRY", says: /call or write/ }, "and without email it can't be done online");
    await refused(bySms("9800000940"), { status: 422, code: "NOT_SENT" }, "a provider that fails is said");
    await q(`insert into "CommunicationSuppression" (id, "tenantId", channel, address, reason, "createdAt") values ($1, $2, 'SMS', '+919800000941', 'MANUAL', now()), ($3, $2, 'EMAIL', $4, 'MANUAL', now())`, [randomUUID(), tenantId, randomUUID(), `blocked.${tenantId.slice(0, 6)}@check.invalid`]);
    check(/^[A-Za-z0-9_-]{43}$/.test(await bySms("9800000941")), "a blocked number isn't");
    await smsPage(["EMAIL"]);
    const blockedMail = `blocked.${tenantId.slice(0, 6)}@check.invalid`;
    check(/^[A-Za-z0-9_-]{43}$/.test(await asks(blockedMail)) && (await q(`select status from "CommunicationOutbox" where "tenantId" = $1 and recipient = $2 and status <> 'SUPPRESSED'`, [tenantId, blockedMail])).length === 0, "nor is a blocked address, which gets nothing");
    // The list is kept for a few seconds, and what changes here clears it.
    const kept = await times(); await q(`update "BookingHost" set "daysOff" = $2 where "tenantId" = $1 and "userId" = $3`, [tenantId, JSON.stringify([{ from: today, until: later, note: "" }]), one.id]); await q(`update "User" set status = 'INACTIVE' where id = $1`, [two.id]);
    same(await times(), kept, "the list is kept for a moment");
    const eager = `eager.${randomUUID().slice(0, 6)}@check.invalid`;
    await refused(book(eager, "9800000950", kept[60], await asks(eager), await codeFor(eager)), { code: "TAKEN" }, "but a booking looks for itself"); same(await times(), [], "and the next list is read again");
    await q(`update "User" set status = 'ACTIVE' where id = $1`, [two.id]); await as(one, () => pages.saveHost(one, one.id, { daysOff: [] })); check((await times()).length > 100, "saving days off clears it too");

    // ---- What notifications say: the lead's name as it is now, and none to somebody who may not see it
    const named = await lead(tenantId, one.id, "Old Name", null, "+919800000960"), atHour = (await as(admin, () => staff.staffTimes(admin, new URLSearchParams({ pageId: ownPageId, kind: "PHONE" })))).slots[140].startsAt;
    const { id: namedId } = await as(admin, () => staff.bookForLead(admin, { leadId: named, pageId: ownPageId, kind: "PHONE", startsAt: new Date(atHour).toISOString() }));
    await q(`update "Lead" set name = 'Current Name' where id = $1`, [named]); await as(admin, () => staff.changeBooking(admin, namedId, { do: "CANCEL" }));
    const news = await q(`select * from "Notification" where "tenantId" = $1 and "userId" = $2 and data->>'entityId' = $3 order by "createdAt"`, [tenantId, one.id, namedId]);
    same(news.map((row) => /Old Name|Current Name/.exec(row.message)?.[0]), ["Old Name", "Current Name"], "a notification has the name of the moment");
    const nameless = { ...one, role: { ...ownRole, permissions: { ...small, recordAccess: "ALL", fieldPermissions: { leads: { name: "hidden" } } } } };
    check(!JSON.stringify(await as(nameless, () => maskNotificationsForUser(nameless, [news[1]]))).includes("Current Name"), "and none for a role that may not see it");

    // ---- Another workspace gets nothing
    check((await list(stranger)).total === 0 && (await as(stranger, () => pages.listPages(otherId))).length === 0 && !(await as(stranger, () => pages.pageById(otherId, teamPage))), "another workspace has none of it");
    for (const [label, work] of [["change a booking", () => staff.changeBooking(stranger, target.id, { do: "CANCEL" })], ["read its times", () => staff.staffTimes(stranger, new URLSearchParams({ bookingId: target.id }))], ["save a page", () => pages.savePage(stranger, teamPage, { version: 2, name: "x" })], ["book for its lead", () => staff.bookForLead(stranger, { leadId: forThem, pageId: teamPage, kind: "PHONE", startsAt: free[90] })], ["set somebody's link", () => pages.saveHost(stranger, one.id, { meetingUrl: null })]] as Array<[string, () => Promise<unknown>]>) {
      await assert.rejects(as(stranger, work), label); checks++;
    }
    const otherPage = await as(stranger, () => pages.createPage(stranger, { kind: "PERSON", userId: stranger.id, name: `Other ${otherId.slice(0, 6)}`, isActive: true, settings: { ...everyDay, opportunityTypeId: null } })), otherSlug = (await as(stranger, () => pages.pageById(otherId, otherPage)))!.slug;
    check(!(await visitor.openLink(otherSlug, token)) && (await visitor.pageForVisitor(otherSlug, token)).visitor === null, "a link of one workspace is nothing in another");
    await refused(visitor.bookByVisitor(otherSlug, form((await times(otherSlug))[3], { name: "X", email: racers[0].address, phone: "9800000901", code: racers[0].code }), { challenge: racers[0].challenge }), { code: "CODE_ENDED" }, "nor is a code");

    // ---- The round of every minute
    const soon = await lead(tenantId, one.id, "Sana Soon", `soon.${randomUUID().slice(0, 6)}@check.invalid`, "+919800000802"), later2 = (await as(one, () => staff.staffTimes(one, new URLSearchParams({ pageId: ownPageId, kind: "PHONE" })))).slots[100].startsAt;
    const { id: sweptId } = await as(one, () => staff.bookForLead(one, { leadId: soon, pageId: ownPageId, kind: "PHONE", startsAt: new Date(later2).toISOString() }));
    const swept = async () => (await q(`select * from "Booking" where id = $1`, [sweptId]))[0], mails = async () => (await q(`select count(*)::int as n from "CommunicationOutbox" where "tenantId" = $1 and "entityId" = $2 and subject like 'Reminder:%'`, [tenantId, soon]))[0].n;
    await sweepBookings(later2 - 61 * MINUTE); check(!(await swept()).remindedAt && (await mails()) === 0, "no reminder before its time");
    await Promise.all([sweepBookings(later2 - 59 * MINUTE), sweepBookings(later2 - 59 * MINUTE)]); await sweepBookings(later2 - 30 * MINUTE);
    check((await swept()).remindedAt && (await mails()) === 1, "one reminder, also with two rounds at once");
    const offers = async () => (await q(`select count(*)::int as n from "FirstCall" where "tenantId" = $1 and "leadId" = $2 and start = 'BOOKED'`, [tenantId, soon]))[0].n, told = async () => (await q(`select count(*)::int as n from "Notification" where "tenantId" = $1 and "userId" = $2 and title = 'Your booked call starts now' and message like 'Sana Soon%'`, [tenantId, one.id]))[0].n;
    check(!(await swept()).offeredAt && (await offers()) === 0, "nothing is offered early");
    await Promise.all([sweepBookings(later2 + MINUTE), sweepBookings(later2 + MINUTE)]); await sweepBookings(later2 + 2 * MINUTE);
    same([!!(await swept()).offeredAt, await offers(), await told()], [true, 1, 1], "the call is offered once, and its person told once");
    // Two that nobody closed: one with an answered call around its time, one without.
    const long = Date.now() - 3 * 24 * HOUR, quiet = randomUUID(), loud = sweptId;
    await q(`update "Booking" set "startsAt" = $2, "endsAt" = $3 where id = $1`, [loud, new Date(long), new Date(long + 15 * MINUTE)]);
    await q(`insert into "Booking" (id, "tenantId", "userId", "leadId", kind, "startsAt", "endsAt", name, "tokenHash", "bookedBy") values ($1, $2, $3, $4, 'PHONE', $5, $6, 'Quiet', $1, 'STAFF')`, [quiet, tenantId, two.id, forThem, new Date(long), new Date(long + 15 * MINUTE)]);
    await q(`insert into "TelephonyCallLog" (id, "tenantId", provider, "callId", "leadId", status, "startedAt") values ($1, $2, 'demo', $3, $4, 'completed', $5)`, [randomUUID(), tenantId, randomUUID(), soon, new Date(long + 2 * MINUTE)]);
    await sweepBookings();
    same((await q(`select status, "endedBy" from "Booking" where id = any($1) order by status`, [[loud, quiet]])), [{ status: "DONE", endedBy: "SYSTEM" }, { status: "MISSED", endedBy: "SYSTEM" }], "a call that was answered says it took place");
    await q(`update "BookingLink" set "expiresAt" = now() - interval '1 minute' where "tenantId" = $1`, [tenantId]); await q(`update "BookingCode" set "expiresAt" = now() - interval '2 hours' where "tenantId" = $1`, [tenantId]);
    check((await visitor.pageForVisitor(slug, token)).visitor === null && !(await visitor.openLink(slug, token)), "an old link is worth nothing");
    await sweepBookings(); same([await count("BookingLink"), await count("BookingCode")], [0, 0], "ended codes and links are deleted");

    // ---- The recycle bin: a booking comes back with its lead, and cancelled when somebody else has the time by then
    const binned = await lead(tenantId, one.id, "Bala Binned", null, "+919800000803"), spare = (await as(one, () => staff.staffTimes(one, new URLSearchParams({ pageId: ownPageId, kind: "PHONE" })))).slots;
    const forBin = async (at: number) => (await as(one, () => staff.bookForLead(one, { leadId: binned, pageId: ownPageId, kind: "PHONE", startsAt: new Date(spare[at].startsAt).toISOString() }))).id;
    const [stays, loses, interviewed] = [await forBin(110), await forBin(114), await forBin(118)];
    await as(admin, () => deleteLeadsForTenant(admin, [binned])); same(await q(`select id from "Booking" where id = any($1)`, [[stays, loses, interviewed]]), [], "a deleted lead takes its bookings along");
    await as(one, () => staff.bookForLead(one, { leadId: forThem, pageId: ownPageId, kind: "PHONE", startsAt: new Date(spare[114].startsAt).toISOString() }));
    // Only the interview itself matters here, not the portal it would belong to.
    await q(`set session_replication_role = replica`);
    await q(`insert into "PortalInterview" (id, "tenantId", "portalId", "submissionId", "accountId", "interviewerId", "startsAt", "endsAt", "bookedBy") values ($1, $2, $1, $1, $1, $3, $4, $5, 'STAFF')`, [randomUUID(), tenantId, one.id, new Date(spare[118].startsAt + 5 * MINUTE), new Date(spare[118].startsAt + 35 * MINUTE)]);
    await q(`set session_replication_role = default`);
    const inBin = (await q(`select id from "RecycleBinItem" where "tenantId" = $1 and "recordId" = $2`, [tenantId, binned]))[0].id;
    same(await as(admin, () => restoreFromRecycleBin(admin, [inBin])), { restored: 1, failed: [] }, "the lead is restored");
    same([(await q(`select status from "Booking" where id = $1`, [stays]))[0]?.status, (await q(`select status from "Booking" where id = $1`, [loses]))[0]?.status, (await q(`select status from "Booking" where id = $1`, [interviewed]))[0]?.status], ["BOOKED", "CANCELLED", "CANCELLED"], "with its bookings, but never two at one time, nor one during an interview");

    // ---- A privacy request, and a workspace or a module that is off
    await visitor.sendCode(slug, { channel: "EMAIL", email: newMail }, ip()); await visitor.sendCode(slug, { channel: "EMAIL", email: sly }, ip());
    const { requestId } = await as(admin, () => runPrivacyExportForLead(admin, newLead.id));
    check((await as(admin, () => getPrivacyRequestDownload(admin, requestId))).buffer.toString("utf8").includes(newBooking.id), "a privacy export has the bookings");
    await as(admin, () => runPrivacyDeleteForLead(admin, newLead.id));
    same([(await q(`select id from "Booking" where id = $1`, [newBooking.id])).length, (await q(`select destination from "BookingCode" where "tenantId" = $1`, [tenantId])).map((row) => row.destination)], [0, [sly]], "a privacy delete takes the bookings and the codes of its addresses, and nobody else's");
    check(!(await q(`select body from "CommunicationOutbox" where "tenantId" = $1 and recipient = $2`, [tenantId, newMail])).some((row) => /code is \d{6}|book\/manage/.test(row.body ?? "")), "and what the emails said");
    await refused(visitor.bookingForVisitor(first.token), { status: 404 }, "their link is worth nothing then");
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'TELEPHONY', 'DISABLED')`, [randomUUID(), otherId]);
    await refused(visitor.pageForVisitor(otherSlug, undefined), { status: 404, code: "NOT_OPEN" }, "without calling there is no page");
    await q(`update "Tenant" set status = 'SUSPENDED' where id = $1`, [tenantId]);
    await refused(visitor.pageForVisitor(slug, undefined), { status: 404, code: "NOT_OPEN" }, "a paused workspace isn't open"); await refused(visitor.bookingForVisitor(second.token), { status: 404 }, "nor are its bookings");

    console.log(`booking-smoke: ${checks} checks passed`);
  } finally {
    for (const id of tenants) await cleanUp(q, id);
    await direct.end();
  }
}

async function cleanUp(q: (sql: string, args?: unknown[]) => Promise<any[]>, tenantId: string) {
  const tables = (await q(`select table_name from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where table_schema = 'public' and column_name = 'tenantId' and table_type = 'BASE TABLE'`)).map((row) => row.table_name as string);
  for (let pass = 0; pass < 8; pass += 1) for (const table of tables) await q(`delete from "${table}" where "tenantId" = $1`, [tenantId]).catch(() => undefined);
  await q(`delete from "Tenant" where id = $1`, [tenantId]);
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
