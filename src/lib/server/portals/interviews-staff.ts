import { randomUUID } from "node:crypto";
import { z } from "zod";
import { execute, query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { dayOf, MEETING_URL, whenText, type InterviewTime } from "@/lib/portals/interviews";
import { packOf } from "@/lib/portals/packs";
import { readPortalSettings } from "@/lib/portals/settings";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { assertPortals, findPortal, mayUsePortals, submissionScopeSql, type PortalUser } from "./access";
import { PortalError, portalInputError } from "./errors";
import { afterCancel, afterTime, endInterview, interviewById, latestInterview, slotsFor, usualLink, writeTime, type InterviewRow, oneAtATime } from "./interviews";
import { shownPerson } from "./person-access";
import { openSubmission } from "./staff";
import { addEvent, submissionById, type SubmissionRow } from "./submission-row";
import { logPortal } from "./store";

// Interviews for the workspace: who holds them, when, and what became of each. An interviewer looks after their own
// hours and their own interviews; people with full access to Portals after everybody's. An interview is open to its
// interviewer, and to whoever may open what was sent in.

const id = z.string().min(1).max(64), DAY = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose a day").refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value), "Choose a day");
const link = z.string().trim().max(1000).regex(MEETING_URL, "Use an address that starts with https://").nullish().or(z.literal("").transform(() => null));
const manages = (user: PortalUser) => mayUsePortals(user, "full");
const assertOwnOrManager = (user: PortalUser, userId: string) => { if (userId !== user.id && !manages(user)) throw new PortalError("You can only change your own times.", 403); };
const checked = <T>(schema: z.ZodType<T>, raw: unknown): T => { const result = schema.safeParse(raw); if (!result.success) throw portalInputError(result.error, "Check the marked fields."); return result.data; };

export type Interviewer = { userId: string; name: string; isActive: boolean; hasLeft: boolean; meetingUrl: string | null; ahead: number; times: Array<InterviewTime & { id: string }>; canChange: boolean };
export async function interviewSetup(user: PortalUser, portalId: string) {
  const tenantId = await assertPortals(user), portal = await findPortal(tenantId, portalId), zone = await getTenantTimeZone(tenantId), all = manages(user);
  const [rows, times, people] = await Promise.all([
    query<Omit<Interviewer, "times" | "canChange">>(`select w."userId", coalesce(nullif(trim(u.name), ''), u.email) as name, w."isActive", (u.status <> 'ACTIVE' or u."deletedAt" is not null) as "hasLeft", w."meetingUrl",
        (select count(*)::int from "PortalInterview" i where i."tenantId" = $1 and i."portalId" = $2 and i."interviewerId" = w."userId" and i.status = 'BOOKED' and not i."isTest" and i."endsAt" > now()) as ahead
       from "PortalInterviewer" w join "User" u on u.id = w."userId" and u."tenantId" = w."tenantId" where w."tenantId" = $1 and w."portalId" = $2 order by name`, [tenantId, portalId]),
    query<InterviewTime & { id: string }>(`select id, "userId", kind, "fromDate"::text as "fromDate", "untilDate"::text as "untilDate", weekday, "startMinute", "endMinute" from "PortalInterviewTime" where "tenantId" = $1 and "portalId" = $2 and ("untilDate" is null or "untilDate" >= (now() at time zone $3)::date) order by kind desc, weekday nulls last, "fromDate", "startMinute"`, [tenantId, portalId, zone]),
    all ? query<{ id: string; name: string }>(`select u.id, coalesce(nullif(trim(u.name), ''), u.email) as name from "User" u left join "Role" r on r.id = u."roleId" where u."tenantId" = $1 and u.status = 'ACTIVE' and u."deletedAt" is null and coalesce(r.permissions->>'isPartnerRole', 'false') <> 'true' order by 2 limit 2000`, [tenantId]) : Promise.resolve([]),
  ]);
  const interviewers = rows.map((row): Interviewer => ({ ...row, times: times.filter((time) => time.userId === row.userId), canChange: all || row.userId === user.id }));
  return { settings: readPortalSettings(portal.settings).interviews, interviewers, people, can: { manage: all }, me: user.id };
}

const interviewerInput = z.object({ userId: id, meetingUrl: link, isActive: z.boolean().optional() });
/** Somebody becomes an interviewer (a manager decides), or their link or switch changes. */
export async function saveInterviewer(user: PortalUser, portalId: string, raw: unknown) {
  const tenantId = await assertPortals(user), input = checked(interviewerInput, raw);
  await findPortal(tenantId, portalId);
  assertOwnOrManager(user, input.userId);
  await withTransaction({ id: user.id, tenantId }, async (tx) => {
    const there = await queryOne(`select "userId" from "PortalInterviewer" where "tenantId" = $1 and "portalId" = $2 and "userId" = $3 for update`, [tenantId, portalId, input.userId], tx);
    if (!there) {
      if (!manages(user)) throw new PortalError("Ask somebody who manages this portal to add you as an interviewer.", 403);
      const person = await queryOne<{ name: string }>(`select coalesce(nullif(trim(u.name), ''), u.email) as name from "User" u left join "Role" r on r.id = u."roleId" where u."tenantId" = $1 and u.id = $2 and u.status = 'ACTIVE' and u."deletedAt" is null and coalesce(r.permissions->>'isPartnerRole', 'false') <> 'true'`, [tenantId, input.userId], tx);
      if (!person) throw new PortalError("This person isn't in the workspace any more.", 400, { fields: { userId: "Choose somebody else" } });
      await execute(`insert into "PortalInterviewer" ("tenantId", "portalId", "userId", "meetingUrl", "isActive", "createdBy") values ($1, $2, $3, $4, $5, $6)`, [tenantId, portalId, input.userId, input.meetingUrl ?? null, input.isActive ?? true, user.id], tx);
      await logPortal(tx, user, tenantId, portalId, "INTERVIEWER_ADDED", null, { userId: input.userId, name: person.name });
      return;
    }
    await execute(`update "PortalInterviewer" set "meetingUrl" = case when $4 then $5 else "meetingUrl" end, "isActive" = coalesce($6, "isActive"), "updatedAt" = now() where "tenantId" = $1 and "portalId" = $2 and "userId" = $3`, [tenantId, portalId, input.userId, input.meetingUrl !== undefined, input.meetingUrl ?? null, input.isActive ?? null], tx);
  });
  return interviewSetup(user, portalId);
}
export async function removeInterviewer(user: PortalUser, portalId: string, userId: string) {
  const tenantId = await assertPortals(user, "full");
  await findPortal(tenantId, portalId);
  await withTransaction({ id: user.id, tenantId }, async (tx) => {
    // Under the lock of a booking: one that is made at this moment is counted or finds them gone.
    await oneAtATime(tx, tenantId);
    const ahead = await queryOne<{ count: number }>(`select count(*)::int as count from "PortalInterview" where "tenantId" = $1 and "portalId" = $2 and "interviewerId" = $3 and status = 'BOOKED' and not "isTest" and "endsAt" > now()`, [tenantId, portalId, userId], tx);
    if (ahead?.count) throw new PortalError(`They still have ${ahead.count} ${ahead.count === 1 ? "interview" : "interviews"} ahead. Give those to somebody else or cancel them first.`, 409);
    const person = await queryOne<{ name: string }>(`select coalesce(nullif(trim(name), ''), email) as name from "User" where "tenantId" = $1 and id = $2`, [tenantId, userId], tx);
    if (await execute(`delete from "PortalInterviewer" where "tenantId" = $1 and "portalId" = $2 and "userId" = $3`, [tenantId, portalId, userId], tx)) await logPortal(tx, user, tenantId, portalId, "INTERVIEWER_REMOVED", null, { userId, name: person?.name ?? "" });
  });
  return interviewSetup(user, portalId);
}

const minutes = { startMinute: z.number().int().min(0).max(1439), endMinute: z.number().int().min(1).max(1440) };
const timeInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("WEEKLY"), userId: id, weekdays: z.array(z.number().int().min(1).max(7)).min(1, "Choose a day").max(7), fromDate: DAY.nullish(), untilDate: DAY.nullish(), ...minutes }),
  z.object({ kind: z.literal("ONCE"), userId: id, fromDate: DAY, untilDate: DAY.nullish(), ...minutes }),
  z.object({ kind: z.literal("OFF"), userId: id, fromDate: DAY, untilDate: DAY.nullish(), ...minutes }),
]);
const MOST_TIMES = 200;
export async function addTimes(user: PortalUser, portalId: string, raw: unknown) {
  const tenantId = await assertPortals(user), input = checked(timeInput, raw), today = dayOf(Date.now(), await getTenantTimeZone(tenantId));
  await findPortal(tenantId, portalId);
  assertOwnOrManager(user, input.userId);
  if (input.endMinute <= input.startMinute) throw new PortalError("The end has to be after the start.", 400, { fields: { endMinute: "Later than the start" } });
  const from = input.fromDate ?? today, until = input.untilDate ?? (input.kind === "WEEKLY" ? null : from);
  if (until && until < from) throw new PortalError("The last day has to be after the first.", 400, { fields: { untilDate: "Not before the first day" } });
  if (until && until < today) throw new PortalError("These days are over.", 400, { fields: { fromDate: "Choose a day ahead" } });
  await withTransaction({ id: user.id, tenantId }, async (tx) => {
    if (!(await queryOne(`select "userId" from "PortalInterviewer" where "tenantId" = $1 and "portalId" = $2 and "userId" = $3 for update`, [tenantId, portalId, input.userId], tx))) throw new PortalError("They aren't an interviewer of this portal.", 404);
    const there = await queryOne<{ count: number }>(`select count(*)::int as count from "PortalInterviewTime" where "tenantId" = $1 and "portalId" = $2 and "userId" = $3 and ("untilDate" is null or "untilDate" >= $4::date)`, [tenantId, portalId, input.userId, today], tx);
    if (there!.count >= MOST_TIMES) throw new PortalError("There are many times here already. Remove some first.", 409);
    for (const weekday of input.kind === "WEEKLY" ? [...new Set(input.weekdays)] : [null]) {
      await execute(`insert into "PortalInterviewTime" (id, "tenantId", "portalId", "userId", kind, "fromDate", "untilDate", weekday, "startMinute", "endMinute", "createdBy") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`, [randomUUID(), tenantId, portalId, input.userId, input.kind, from, until, weekday, input.startMinute, input.endMinute, user.id], tx);
    }
  });
  return interviewSetup(user, portalId);
}
/** Interviews booked in it stay as they are. */
export async function removeTime(user: PortalUser, portalId: string, timeId: string) {
  const tenantId = await assertPortals(user), row = await queryOne<{ userId: string }>(`select "userId" from "PortalInterviewTime" where "tenantId" = $1 and "portalId" = $2 and id = $3`, [tenantId, portalId, timeId]);
  if (row) { assertOwnOrManager(user, row.userId); await execute(`delete from "PortalInterviewTime" where "tenantId" = $1 and id = $2`, [tenantId, timeId]); }
  return interviewSetup(user, portalId);
}

// ---- The interviews themselves ------------------------------------------------------------------------------------
export type StaffInterview = {
  id: string; portalId: string; portalName: string; submissionId: string; number: number; about: string; word: string; person: { name: string; email: string | null; phone: string | null }; interviewer: { id: string; name: string; hasLeft: boolean };
  startsAt: Date; endsAt: Date; when: string; meetingUrl: string | null; status: InterviewRow["status"]; note: string | null; mayRebook: boolean; endedBy: InterviewRow["endedBy"]; isTest: boolean; canOpen: boolean; canChange: boolean;
};
const FROM = `from "PortalInterview" i join "PortalSubmission" s on s."tenantId" = $1 and s.id = i."submissionId" join "Portal" p on p."tenantId" = $1 and p.id = i."portalId" and p.status <> 'ARCHIVED' join "PortalAccount" a on a."tenantId" = $1 and a.id = i."accountId" left join "User" u on u."tenantId" = $1 and u.id = i."interviewerId"`;
const WHEN = { AHEAD: `i.status = 'BOOKED' and i."endsAt" >= now()`, OPEN: `i.status = 'BOOKED' and i."endsAt" < now()`, DONE: `i.status = 'DONE'`, MISSED: `i.status = 'MISSED'`, CANCELLED: `i.status = 'CANCELLED'`, ALL: "true" } as const;
const PAGE = 50;
export async function listInterviews(user: PortalUser, params: URLSearchParams) {
  const tenantId = await assertPortals(user), values: unknown[] = [tenantId, user.id], scope = submissionScopeSql(user, values), where = [`i."tenantId" = $1`, `(i."interviewerId" = $2 or ${scope})`];
  const add = (sql: (at: string) => string, value: unknown) => { values.push(value); where.push(sql(`$${values.length}`)); };
  if (!params.get("submissionId")) add((at) => `i."isTest" = ${at}`, params.get("test") === "1");
  if (params.get("portalId")) add((at) => `i."portalId" = ${at}`, params.get("portalId"));
  if (params.get("submissionId")) add((at) => `i."submissionId" = ${at}`, params.get("submissionId"));
  if (params.get("interviewerId")) add((at) => `i."interviewerId" = ${at}`, params.get("interviewerId"));
  if (params.get("mine") === "1") where.push(`i."interviewerId" = $2`);
  const base = where.join(" and "), when = (Object.keys(WHEN) as Array<keyof typeof WHEN>).find((key) => key === params.get("when")) ?? "AHEAD", page = Math.max(1, Math.min(10_000, Number(params.get("page")) || 1));
  const [zone, rows, counts, interviewers] = await Promise.all([
    getTenantTimeZone(tenantId),
    query<any>(`select i.*, s.number, s.title, s."packKey", p.name as "portalName", a.name as "personName", a.email as "personEmail", a.phone as "personPhone", coalesce(nullif(trim(u.name), ''), u.email, 'Somebody who left') as "interviewerName", (u.id is null or u.status <> 'ACTIVE' or u."deletedAt" is not null) as "hasLeft", ${scope} as "canOpen"
        ${FROM} where ${base} and ${WHEN[when]} order by i."startsAt" ${when === "AHEAD" || when === "OPEN" ? "" : "desc"}, i.id limit ${PAGE} offset ${(page - 1) * PAGE}`, values),
    queryOne<Record<string, number>>(`select ${Object.entries(WHEN).map(([key, sql]) => `count(*) filter (where ${sql})::int as "${key}"`).join(", ")} ${FROM} where ${base}`, values),
    query<{ id: string; name: string }>(`select distinct u.id, coalesce(nullif(trim(u.name), ''), u.email) as name ${FROM} where i."tenantId" = $1 and (i."interviewerId" = $2 or ${scope}) and u.id is not null order by 2 limit 500`, values.slice(0, highest(scope, 2))),
  ]);
  return { interviews: rows.map((row): StaffInterview => shown(user, row, zone)), counts: counts ?? {}, total: counts?.[when] ?? 0, page, pageSize: PAGE, interviewers };
}
const highest = (sql: string, least: number) => Math.max(least, ...[...sql.matchAll(/\$(\d+)/g)].map((found) => Number(found[1])));
const shown = (user: PortalUser, row: any, zone: string): StaffInterview => ({
  id: row.id, portalId: row.portalId, portalName: row.portalName, submissionId: row.submissionId, number: row.number, about: row.title, word: packOf(row.packKey).words.one, person: shownPerson(user, { name: row.personName, email: row.personEmail, phone: row.personPhone }),
  interviewer: { id: row.interviewerId, name: row.interviewerName, hasLeft: row.hasLeft }, startsAt: row.startsAt, endsAt: row.endsAt, when: whenText(row.startsAt, zone), meetingUrl: row.meetingUrl, status: row.status, note: row.note, mayRebook: row.mayRebook, endedBy: row.endedBy, isTest: row.isTest, canOpen: row.canOpen, canChange: row.canOpen || row.interviewerId === user.id,
});

/** One this person may work on: their own, or of something sent in that they can open. */
async function openInterview(user: PortalUser, interviewId: string, tx?: Queryable, lock = false): Promise<{ row: InterviewRow; submission: SubmissionRow }> {
  const tenantId = await assertPortals(user), values: unknown[] = [tenantId, interviewId, user.id], scope = submissionScopeSql(user, values);
  const found = await queryOne<{ submissionId: string }>(`select i."submissionId" from "PortalInterview" i join "PortalSubmission" s on s."tenantId" = $1 and s.id = i."submissionId" where i."tenantId" = $1 and i.id = $2 and (i."interviewerId" = $3 or ${scope})`, values, tx);
  // The submission first, then the interview: the same order as when the person books.
  const submission = found ? await submissionById(tenantId, found.submissionId, tx, lock) : null, row = submission ? await interviewById(tenantId, interviewId, tx, lock) : null;
  if (!submission || !row) throw new PortalError("This interview doesn't exist, or you don't have access to it.", 404);
  return { row, submission };
}
async function assertInterviewer(tenantId: string, portalId: string, userId: string, tx: Queryable) {
  if (!(await queryOne(`select w."userId" from "PortalInterviewer" w join "User" u on u.id = w."userId" and u."tenantId" = w."tenantId" and u.status = 'ACTIVE' and u."deletedAt" is null where w."tenantId" = $1 and w."portalId" = $2 and w."userId" = $3 and w."isActive"`, [tenantId, portalId, userId], tx))) throw new PortalError("Choose somebody who holds interviews for this portal.", 400, { fields: { interviewerId: "Choose an interviewer" } });
}
const settingsOf = async (tenantId: string, portalId: string, tx?: Queryable) => readPortalSettings((await findPortal(tenantId, portalId, tx)).settings).interviews;
const actorOf = (user: PortalUser) => ({ kind: "STAFF" as const, id: user.id, name: user.name || user.email || null });
const ahead = (startsAt: Date) => { if (+startsAt <= Date.now()) throw new PortalError("Choose a time ahead.", 400, { fields: { startsAt: "Choose a time ahead" } }); };

/** Free times with who holds them, for somebody of the team who books or moves one. They may choose another time too. */
export async function timesForStaff(user: PortalUser, submissionId: string) {
  const now = await queryOne<{ id: string }>(`select id from "PortalInterview" where "tenantId" = $1 and "submissionId" = $2 and status = 'BOOKED' and "interviewerId" = $3`, [user.tenantId, submissionId, user.id]);
  const submission = now ? (await openInterview(user, now.id)).submission : await openSubmission(user, submissionId), last = await latestInterview(submission.tenantId, submission.id), settings = await settingsOf(submission.tenantId, submission.portalId);
  const { slots } = await slotsFor(submission, settings, await getTenantTimeZone(submission.tenantId), last?.status === "BOOKED" ? last.id : null);
  const interviewers = await query<{ id: string; name: string }>(`select u.id, coalesce(nullif(trim(u.name), ''), u.email) as name from "PortalInterviewer" w join "User" u on u.id = w."userId" and u."tenantId" = w."tenantId" and u.status = 'ACTIVE' and u."deletedAt" is null where w."tenantId" = $1 and w."portalId" = $2 and w."isActive" order by 2`, [submission.tenantId, submission.portalId]);
  return { slots: slots.map((slot) => ({ startsAt: new Date(slot.startsAt).toISOString(), userIds: slot.userIds })), interviewers, minutes: settings.minutes, on: settings.on };
}

const bookInput = z.object({ startsAt: z.iso.datetime({ offset: true }), interviewerId: id, minutes: z.number().int().min(5).max(240).nullish(), meetingUrl: link });
/** Staff book for the person, at any time that is free for the interviewer. */
export async function bookByStaff(user: PortalUser, submissionId: string, raw: unknown) {
  const input = checked(bookInput, raw), opened = await openSubmission(user, submissionId), { tenantId } = opened, startsAt = new Date(input.startsAt);
  ahead(startsAt);
  const done = await withTransaction({ id: user.id, tenantId }, async (tx) => {
    const submission = (await submissionById(tenantId, submissionId, tx, true))!, last = await latestInterview(tenantId, submissionId, tx, true), settings = await settingsOf(tenantId, submission.portalId, tx);
    if (!settings.on) throw new PortalError("Interviews are switched off for this portal.", 409);
    if (["WITHDRAWN", "CLOSED"].includes(submission.status)) throw new PortalError(`This ${packOf(submission.packKey).words.one} is over.`, 409);
    // Before that the person's page has no place for it, and the message would send them there.
    if (!submission.submittedAt) throw new PortalError(`An interview can be booked once the ${packOf(submission.packKey).words.one} is sent in.`, 409);
    if (last?.status === "BOOKED") throw new PortalError("There is an interview booked already. Change that one.", 409);
    await assertInterviewer(tenantId, submission.portalId, input.interviewerId, tx);
    const row = await writeTime(tx, submission, null, { interviewerId: input.interviewerId, startsAt, endsAt: new Date(+startsAt + (input.minutes ?? settings.minutes) * 60_000), meetingUrl: input.meetingUrl ?? await usualLink(tenantId, submission.portalId, input.interviewerId, tx) }, "STAFF", { stageDue: !submission.isTest && !!settings.bookedStageId });
    await addEvent(tx, submission, "INTERVIEW_BOOKED", actorOf(user), true, { note: whenText(row.startsAt, await getTenantTimeZone(tenantId, tx)), interviewId: row.id });
    return { submission, row };
  });
  await afterTime(done.submission, done.row, null, "STAFF");
  return { id: done.row.id };
}

const changeInput = z.discriminatedUnion("do", [
  z.object({ do: z.literal("CHANGE"), startsAt: z.iso.datetime({ offset: true }).optional(), interviewerId: id.optional(), minutes: z.number().int().min(5).max(240).optional(), meetingUrl: link }),
  z.object({ do: z.literal("CANCEL"), reason: z.string().trim().max(600).nullish() }),
  z.object({ do: z.literal("DONE"), note: z.string().trim().max(4000).nullish() }),
  z.object({ do: z.literal("MISSED"), note: z.string().trim().max(4000).nullish(), mayRebook: z.boolean().default(false) }),
]);
export async function changeInterview(user: PortalUser, interviewId: string, raw: unknown): Promise<{ ok: true }> {
  const input = checked(changeInput, raw), tenantId = await assertPortals(user);
  const after = await withTransaction({ id: user.id, tenantId }, async (tx): Promise<(() => Promise<void>) | null> => {
    const { row, submission } = await openInterview(user, interviewId, tx, true);
    if (input.do === "DONE" || input.do === "MISSED") {
      // The other answer may be put right later; one that was cancelled never took place.
      if (row.status === "CANCELLED") throw new PortalError("This interview was cancelled.", 409);
      if (+row.startsAt > Date.now()) throw new PortalError("It hasn't begun yet.", 409);
      if (row.status !== "BOOKED" && (await latestInterview(tenantId, submission.id, tx))?.id !== row.id) throw new PortalError("There is a newer interview.", 409);
      const isSame = row.status === input.do;
      await endInterview(tx, row, input.do, "STAFF", { note: input.note ?? null, mayRebook: input.do === "MISSED" && input.mayRebook });
      if (!isSame) await addEvent(tx, submission, input.do === "DONE" ? "INTERVIEW_DONE" : "INTERVIEW_MISSED", actorOf(user), true, { interviewId: row.id });
      return null;
    }
    if (row.status !== "BOOKED") throw new PortalError("This interview is over.", 409);
    if (input.do === "CANCEL") {
      await endInterview(tx, row, "CANCELLED", "STAFF", { note: input.reason ?? null });
      await addEvent(tx, submission, "INTERVIEW_CANCELLED", actorOf(user), true, { note: whenText(row.startsAt, await getTenantTimeZone(tenantId, tx)), interviewId: row.id });
      return () => afterCancel(submission, row, "STAFF", input.reason ?? null);
    }
    const startsAt = input.startsAt ? new Date(input.startsAt) : row.startsAt, interviewerId = input.interviewerId ?? row.interviewerId, length = input.minutes ? input.minutes * 60_000 : +row.endsAt - +row.startsAt;
    const isMoved = +startsAt !== +row.startsAt || interviewerId !== row.interviewerId || length !== +row.endsAt - +row.startsAt;
    const meetingUrl = input.meetingUrl !== undefined ? input.meetingUrl : interviewerId === row.interviewerId ? row.meetingUrl : await usualLink(tenantId, row.portalId, interviewerId, tx);
    if (!isMoved && meetingUrl === row.meetingUrl) return null;
    if (isMoved) ahead(startsAt);
    if (interviewerId !== row.interviewerId) await assertInterviewer(tenantId, row.portalId, interviewerId, tx);
    const next = await writeTime(tx, submission, row, { interviewerId, startsAt, endsAt: new Date(+startsAt + length), meetingUrl }, "STAFF", { stageDue: row.stageDue });
    // Another person holds it at the same time: nothing the visitor has to be told twice about, but the link is another.
    if (isMoved) await addEvent(tx, submission, "INTERVIEW_MOVED", actorOf(user), +startsAt !== +row.startsAt, { note: whenText(next.startsAt, await getTenantTimeZone(tenantId, tx)), interviewId: row.id });
    return () => afterTime(submission, next, row, "STAFF", !isMoved);
  });
  await after?.();
  return { ok: true };
}
