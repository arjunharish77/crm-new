import { randomUUID } from "node:crypto";
import { z } from "zod";
import { execute, query, queryAsSystem, queryOne, type Queryable } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { withTransaction } from "@/lib/db/transaction";
import { calendarFile, changeRules, fairOrder, freeSlots, hoursText, whenText, type Busy, type InterviewSettings, type InterviewTime, type Slot } from "@/lib/portals/interviews";
import { packOf } from "@/lib/portals/packs";
import type { SiteInterview } from "@/lib/portals/site-types";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { logEvent } from "@/lib/server/logger";
import { createUserNotification } from "@/lib/server/notifications";
import { PortalError, portalInputError } from "./errors";
import { accountPageLink, tellPerson } from "./mail";
import { packServer, type Stage } from "./packs";
import { noteOnLead, standIn } from "./people";
import { siteForPortal, type AccountRow, type SiteContext } from "./site";
import { actorOfAccount, addEvent, ownSubmission, submissionById, SYSTEM_ACTOR, type SubmissionRow } from "./submission-row";
import { tellStaff } from "./submissions";
import { accountById, newsId, portalInfo } from "./sync";

// Online interviews: a person books a time out of the hours the interviewers gave, may move or cancel it a few times,
// and hears of it by message. Two people never get the same time: every booking looks for an overlap and is written
// under one lock per workspace, in one transaction. Test bookings (staging) take no real time and tell no interviewer.

export type InterviewRow = {
  id: string; tenantId: string; portalId: string; submissionId: string; accountId: string; isTest: boolean; interviewerId: string; startsAt: Date; endsAt: Date; meetingUrl: string | null; status: "BOOKED" | "CANCELLED" | "DONE" | "MISSED";
  changes: number; mayRebook: boolean; note: string | null; bookedBy: "PERSON" | "STAFF"; endedBy: "PERSON" | "STAFF" | "SYSTEM" | null; endedAt: Date | null; revision: number; bookedAt: Date; stageDue: boolean; reminded: number[]; requestKey: string | null; createdAt: Date; updatedAt: Date;
};
export const interviewById = (tenantId: string, id: string, client?: Queryable, lock = false) => queryOne<InterviewRow>(`select * from "PortalInterview" where "tenantId" = $1 and id = $2${lock ? " for update" : ""}`, [tenantId, id], client);
/** The newest of a submission: the one that counts. */
export const latestInterview = (tenantId: string, submissionId: string, client?: Queryable, lock = false) => queryOne<InterviewRow>(`select * from "PortalInterview" where "tenantId" = $1 and "submissionId" = $2 order by (status = 'BOOKED') desc, "createdAt" desc limit 1${lock ? " for update" : ""}`, [tenantId, submissionId], client);
const changesSoFar = async (tenantId: string, submissionId: string, client?: Queryable) => (await queryOne<{ count: number }>(`select coalesce(sum(changes), 0)::int as count from "PortalInterview" where "tenantId" = $1 and "submissionId" = $2`, [tenantId, submissionId], client))!.count;

// ---- Free times ------------------------------------------------------------------------------------------------
const ACTIVE_INTERVIEWER = `from "PortalInterviewer" w join "User" u on u.id = w."userId" and u."tenantId" = w."tenantId" and u.status = 'ACTIVE' and u."deletedAt" is null`;
export const interviewHours = (tenantId: string, portalId: string, zone: string, client?: Queryable) => query<InterviewTime>(
  `select t."userId", t.kind, t."fromDate"::text as "fromDate", t."untilDate"::text as "untilDate", t.weekday, t."startMinute", t."endMinute" from "PortalInterviewTime" t
    where t."tenantId" = $1 and t."portalId" = $2 and (t."untilDate" is null or t."untilDate" >= (now() at time zone $3)::date) and exists (select 1 ${ACTIVE_INTERVIEWER} where w."tenantId" = $1 and w."portalId" = $2 and w."userId" = t."userId" and w."isActive")`, [tenantId, portalId, zone], client);
/** What they are booked for already, on any portal of the workspace and on the booking pages. `but`: the one that is being moved. */
const bookedTimes = (tenantId: string, isTest: boolean, but: string | null, client?: Queryable) => query<Busy>(
  `select "interviewerId" as "userId", "startsAt", "endsAt" from "PortalInterview" where "tenantId" = $1 and "isTest" = $2 and status = 'BOOKED' and "endsAt" > now() - interval '1 day' and id is distinct from $3
    union all select "userId", "startsAt", "endsAt" from "Booking" where "tenantId" = $1 and not $2::boolean and status = 'BOOKED' and "endsAt" > now() - interval '1 day'`, [tenantId, isTest, but], client);

export async function slotsFor(portal: { tenantId: string; portalId: string; isTest: boolean }, settings: InterviewSettings, zone: string, but: string | null, client?: Queryable): Promise<{ slots: Slot[]; busy: Busy[] }> {
  // One after the other: inside a transaction both use the same connection.
  const times = await interviewHours(portal.tenantId, portal.portalId, zone, client), busy = await bookedTimes(portal.tenantId, portal.isTest, but, client);
  return { slots: freeSlots({ times, busy, now: Date.now(), rules: settings, zone }), busy };
}

/** One booking at a time in a workspace. Taken after the submission's own lock, by everything that writes a time. */
export const oneAtATime = (tx: Queryable, tenantId: string) => query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`portal-interviews:${tenantId}`], tx);
export const TAKEN = "This time has just been taken. Please choose another one.";
const taken = () => new PortalError(TAKEN, 409, { code: "TAKEN" });

export type NewTime = { interviewerId: string; startsAt: Date; endsAt: Date; meetingUrl: string | null };
/** The one place that writes a time: a new booking, or the booked one at another time or with another interviewer. */
export async function writeTime(tx: Queryable, submission: SubmissionRow, now: InterviewRow | null, time: NewTime, by: "PERSON" | "STAFF", options: { stageDue: boolean; requestKey?: string | null }): Promise<InterviewRow> {
  const { tenantId } = submission;
  await oneAtATime(tx, tenantId);
  const clash = await queryOne(`select id from "PortalInterview" where "tenantId" = $1 and "isTest" = $2 and status = 'BOOKED' and "interviewerId" = $3 and "startsAt" < $5 and "endsAt" > $4 and id is distinct from $6
    union all select id from "Booking" where "tenantId" = $1 and not $2::boolean and status = 'BOOKED' and "userId" = $3 and "startsAt" < $5 and "endsAt" > $4 limit 1`, [tenantId, submission.isTest, time.interviewerId, time.startsAt, time.endsAt, now?.id ?? null], tx);
  if (clash) throw taken();
  const id = now?.id ?? randomUUID();
  if (now) {
    await execute(`update "PortalInterview" set "interviewerId" = $3, "startsAt" = $4, "endsAt" = $5, "meetingUrl" = $6, changes = changes + $7, revision = revision + 1, reminded = '{}', "bookedAt" = now(), "updatedAt" = now() where "tenantId" = $1 and id = $2 and status = 'BOOKED'`,
      [tenantId, id, time.interviewerId, time.startsAt, time.endsAt, time.meetingUrl, by === "PERSON" ? 1 : 0], tx);
  } else {
    await execute(`insert into "PortalInterview" (id, "tenantId", "portalId", "submissionId", "accountId", "isTest", "interviewerId", "startsAt", "endsAt", "meetingUrl", "bookedBy", "stageDue", "requestKey") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [id, tenantId, submission.portalId, submission.id, submission.accountId, submission.isTest, time.interviewerId, time.startsAt, time.endsAt, time.meetingUrl, by, options.stageDue, options.requestKey ?? null], tx);
  }
  return (await interviewById(tenantId, id, tx))!;
}
export async function endInterview(tx: Queryable, row: InterviewRow, status: "CANCELLED" | "DONE" | "MISSED", by: "PERSON" | "STAFF" | "SYSTEM", extra: { note?: string | null; mayRebook?: boolean } = {}): Promise<void> {
  await execute(`update "PortalInterview" set status = $3, "endedBy" = $4, "endedAt" = now(), changes = changes + $5, note = coalesce($6, note), "mayRebook" = $7, "stageDue" = false, "updatedAt" = now() where "tenantId" = $1 and id = $2`,
    [row.tenantId, row.id, status, by, status === "CANCELLED" && by === "PERSON" ? 1 : 0, extra.note ?? null, extra.mayRebook ?? false], tx);
}

// ---- What the person sees ---------------------------------------------------------------------------------------
const isOver = (row: Pick<SubmissionRow, "status">) => row.status === "WITHDRAWN" || row.status === "CLOSED";
type Site = Pick<SiteContext, "tenantId" | "portalId" | "isTest" | "settings" | "timeZone">;
/** Whether a time may be booked now: the stage says so, and the last interview isn't one that was held. */
export async function bookingOpen(site: Site, row: SubmissionRow, stage: Stage | undefined, last: InterviewRow | null, client?: Queryable): Promise<boolean> {
  const { interviews } = site.settings;
  if (!interviews.on || isOver(row) || last?.status === "BOOKED" || last?.status === "DONE") return false;
  if (stage?.isClosed) return false;
  if (last?.status === "MISSED") return last.mayRebook;
  // On staging nothing becomes a record, so there is no stage: a tester can book once it is sent in.
  if (site.isTest && !stage) return row.status === "SUBMITTED";
  if (!stage) return false;
  // Moved on by its first booking, and that was cancelled: still theirs to book.
  return packServer(row.packKey).isStageOf(site.tenantId, stage, [...interviews.stageIds, ...(last && interviews.bookedStageId ? [interviews.bookedStageId] : [])], client);
}
const nameOf = async (tenantId: string, userId: string, client?: Queryable) => (await queryOne<{ name: string | null }>(`select name from "User" where "tenantId" = $1 and id = $2`, [tenantId, userId], client))?.name?.trim() || null;

export async function interviewShown(site: Site, account: Pick<AccountRow, "kind">, row: SubmissionRow, stage: Stage | undefined): Promise<SiteInterview | null> {
  if (!site.settings.interviews.on && !row.submittedAt) return null;
  const last = await latestInterview(site.tenantId, row.id), { interviews } = site.settings;
  if (last && last.status !== "CANCELLED" && !(last.status === "MISSED" && last.mayRebook)) {
    const rules = changeRules({ startsAt: last.startsAt, changes: await changesSoFar(site.tenantId, row.id) }, interviews, Date.now()), isAhead = +last.endsAt > Date.now(), booked = last.status === "BOOKED";
    return {
      state: last.status === "BOOKED" ? "BOOKED" : last.status === "DONE" ? "DONE" : "MISSED", minutes: Math.round((+last.endsAt - +last.startsAt) / 60_000), text: booked ? interviews.text : "", canBook: false,
      booking: { startsAt: new Date(last.startsAt).toISOString(), endsAt: new Date(last.endsAt).toISOString(), when: whenText(last.startsAt, site.timeZone), with: await nameOf(site.tenantId, last.interviewerId), meetingUrl: booked && isAhead ? last.meetingUrl : null, canChange: booked && isAhead && !isOver(row) && account.kind === "PERSON" && rules.canChange, why: booked && isAhead ? rules.why : null, changesLeft: rules.left, changeUntil: new Date(rules.until).toISOString() },
    };
  }
  if (!(await bookingOpen(site, row, stage, last))) return null;
  return { state: "OPEN", minutes: interviews.minutes, text: interviews.text, canBook: account.kind === "PERSON", booking: null };
}

async function forPerson(site: SiteContext, account: AccountRow, submissionId: string, tx?: Queryable, lock = false) {
  if (account.kind !== "PERSON") throw new PortalError("Only the person can choose the time of the interview.", 403);
  const row = await ownSubmission(site, account, submissionId, tx, lock), last = await latestInterview(site.tenantId, row.id, tx, lock), stage = (await packServer(row.packKey).stages(site.tenantId, [row], tx)).get(row.id);
  return { row, last, stage };
}
/** The person may choose a time: for a new booking, or for the one they have. */
async function mayChoose(site: SiteContext, { row, last, stage }: Awaited<ReturnType<typeof forPerson>>, tx?: Queryable): Promise<InterviewRow | null> {
  if (last?.status !== "BOOKED") {
    if (!(await bookingOpen(site, row, stage, last, tx))) throw new PortalError("An interview can't be booked at the moment.", 409, { code: "NOT_OPEN" });
    return null;
  }
  const rules = changeRules({ startsAt: last.startsAt, changes: await changesSoFar(site.tenantId, row.id, tx) }, site.settings.interviews, Date.now());
  if (isOver(row) || !rules.canChange) throw new PortalError(rules.why ?? "This can't be changed any more.", 409, { code: "LOCKED" });
  return last;
}
export async function timesForPerson(site: SiteContext, account: AccountRow, submissionId: string): Promise<{ times: string[]; minutes: number }> {
  const now = await mayChoose(site, await forPerson(site, account, submissionId)), { slots } = await slotsFor(site, site.settings.interviews, site.timeZone, now?.id ?? null);
  // Who holds it isn't said before it is booked.
  return { times: slots.filter((slot) => slot.startsAt !== +(now?.startsAt ?? 0)).map((slot) => new Date(slot.startsAt).toISOString()), minutes: site.settings.interviews.minutes };
}

const bookInput = z.object({ startsAt: z.iso.datetime({ offset: true }), requestKey: z.string().uuid() });
/** A new booking, or the booked one at another time. */
export async function bookInterview(site: SiteContext, account: AccountRow, submissionId: string, raw: unknown): Promise<{ ok: true }> {
  const checked = bookInput.safeParse(raw), { interviews } = site.settings;
  if (!checked.success) throw portalInputError(checked.error, "Choose a time.");
  const { requestKey } = checked.data, startsAt = Date.parse(checked.data.startsAt);
  const done = await withTransaction({ id: "", tenantId: site.tenantId }, async (tx) => {
    const found = await forPerson(site, account, submissionId, tx, true);
    // The same press twice.
    if (found.last?.status === "BOOKED" && found.last.requestKey === requestKey && +found.last.startsAt === startsAt) return null;
    const now = await mayChoose(site, found, tx);
    if (now && +now.startsAt === startsAt) return null;
    await oneAtATime(tx, site.tenantId);
    const { slots, busy } = await slotsFor(site, interviews, site.timeZone, now?.id ?? null, tx), slot = slots.find((entry) => entry.startsAt === startsAt);
    if (!slot) throw taken();
    // Whoever has it already keeps it when they are free then as well.
    const interviewerId = now && slot.userIds.includes(now.interviewerId) ? now.interviewerId : fairOrder(slot.userIds, busy, startsAt, site.timeZone)[0];
    const row = await writeTime(tx, found.row, now, { interviewerId, startsAt: new Date(startsAt), endsAt: new Date(startsAt + interviews.minutes * 60_000), meetingUrl: now?.interviewerId === interviewerId ? now.meetingUrl : await usualLink(site.tenantId, site.portalId, interviewerId, tx) }, "PERSON", { stageDue: !site.isTest && !!interviews.bookedStageId, requestKey });
    await addEvent(tx, found.row, now ? "INTERVIEW_MOVED" : "INTERVIEW_BOOKED", actorOfAccount(account), true, { note: whenText(row.startsAt, site.timeZone), interviewId: row.id });
    return { submission: found.row, row, before: now };
  });
  if (done) await afterTime(done.submission, done.row, done.before, "PERSON");
  return { ok: true };
}
export async function cancelByPerson(site: SiteContext, account: AccountRow, submissionId: string): Promise<{ ok: true }> {
  const done = await withTransaction({ id: "", tenantId: site.tenantId }, async (tx) => {
    const found = await forPerson(site, account, submissionId, tx, true);
    if (found.last?.status !== "BOOKED") return null;
    const now = (await mayChoose(site, found, tx))!;
    await endInterview(tx, now, "CANCELLED", "PERSON");
    await addEvent(tx, found.row, "INTERVIEW_CANCELLED", actorOfAccount(account), true, { note: whenText(now.startsAt, site.timeZone), interviewId: now.id });
    return { submission: found.row, row: now };
  });
  if (done) await afterCancel(done.submission, done.row, "PERSON");
  return { ok: true };
}
export async function calendarForPerson(site: SiteContext, account: AccountRow, submissionId: string): Promise<string> {
  const row = await ownSubmission(site, account, submissionId), last = await latestInterview(site.tenantId, row.id);
  if (last?.status !== "BOOKED") throw new PortalError("There is no interview booked.", 404);
  return calendarFile({ uid: `${last.id}@portal`, revision: last.revision, startsAt: last.startsAt, endsAt: last.endsAt, title: `Interview: ${site.document.site.title}`, text: [site.settings.interviews.text, last.meetingUrl ? `Join here: ${last.meetingUrl}` : ""].filter(Boolean).join("\n\n"), url: last.meetingUrl, now: Date.now() });
}
export const usualLink = async (tenantId: string, portalId: string, userId: string, client?: Queryable) => (await queryOne<{ meetingUrl: string | null }>(`select "meetingUrl" from "PortalInterviewer" where "tenantId" = $1 and "portalId" = $2 and "userId" = $3`, [tenantId, portalId, userId], client))?.meetingUrl ?? null;

// ---- News -------------------------------------------------------------------------------------------------------
const aboutOf = (submission: SubmissionRow) => `${packOf(submission.packKey).words.one} no. ${submission.number}`;
async function tellInterviewer(row: InterviewRow, submission: SubmissionRow, title: string, words: (who: string) => string, key: string, userId = row.interviewerId) {
  if (row.isTest) return false;
  // The name the lead has in the CRM, and which lead it is: a reader whose role hides names gets it without.
  const lead = submission.leadId ? await queryOne<{ name: string | null; ownerId: string | null }>(`select name, "ownerId" from "Lead" where "tenantId" = $1 and id = $2`, [row.tenantId, submission.leadId]) : null;
  await createUserNotification({ tenantId: row.tenantId, userId, title, message: words(lead?.name?.trim() || "Somebody"), data: { entityType: "PORTAL_INTERVIEW", entityId: row.id, interviewId: row.id, submissionId: submission.id, ...(submission.leadId ? { leadId: submission.leadId } : {}) }, category: "PORTALS", ...newsId(key, userId) }).catch(() => undefined);
  return lead?.ownerId === userId;
}
async function writeToPerson(row: InterviewRow, submission: SubmissionRow, message: { subject: string; lines: (settings: InterviewSettings) => string[]; key: string; news: "INTERVIEW_BOOKED" | "INTERVIEW_CANCELLED" | "INTERVIEW_REMINDER" }) {
  const [site, account] = await Promise.all([siteForPortal(row.tenantId, row.portalId, row.isTest), accountById(row.tenantId, row.accountId)]);
  if (site && account) await tellPerson(site, account, { subject: message.subject, lines: message.lines(site.settings.interviews), link: accountPageLink(site, submission.id), key: message.key, news: message.news, detail: whenText(row.startsAt, site.timeZone), submission });
}
async function writeOnLead(submission: SubmissionRow, words: string, key: string) {
  const portal = submission.leadId && !submission.isTest ? await portalInfo(submission.tenantId, submission.portalId) : null;
  if (portal) await noteOnLead(await standIn(submission.tenantId, portal, [portal.settings.lead.ownerId]), submission.leadId!, submission.opportunityId, words, newsId(key, submission.id).deliveryId);
}
const joinLines = (row: InterviewRow, settings: InterviewSettings) => [`It takes about ${Math.round((+row.endsAt - +row.startsAt) / 60_000)} minutes and is online.`, row.meetingUrl ? `Join here: ${row.meetingUrl}` : "We send you the link to join before it begins.", ...(settings.text ? [settings.text] : [])];

/** A time was booked or moved: the person, the interviewer (the one before as well), the lead, and the next stage. */
export async function afterTime(submission: SubmissionRow, row: InterviewRow, before: InterviewRow | null, by: "PERSON" | "STAFF", onlyLink = false): Promise<void> {
  const zone = await getTenantTimeZone(row.tenantId), when = whenText(row.startsAt, zone), key = `interview.${row.id}.${row.revision}`, about = aboutOf(submission), moved = !!before && !onlyLink;
  await writeToPerson(row, submission, {
    subject: onlyLink ? `The link for your interview on ${when.split(" at ")[0]}` : moved ? "Your interview has a new time" : "Your interview is booked", key, news: "INTERVIEW_BOOKED",
    lines: (settings) => [`Your interview is on ${when}.`, ...joinLines(row, settings), settings.maxChanges > 0 ? `If you can't come, choose another time until ${hoursText(settings.changeHours)} before, on this page:` : "You can see it on this page:"],
  });
  if (onlyLink) return;
  await writeOnLead(submission, `Interview ${moved ? "moved to" : "booked for"} ${when} (${about}).`, key);
  if (before && before.interviewerId !== row.interviewerId) await tellInterviewer(before, submission, "An interview isn't yours any more", (who) => `${who}, ${about}, ${whenText(before.startsAt, zone)}`, `${key}.old`);
  const isOwner = await tellInterviewer(row, submission, moved && before!.interviewerId === row.interviewerId ? "An interview was moved" : "New interview", (who) => `${who}, ${about}: ${when}`, key);
  if (by === "PERSON" && !row.isTest && !isOwner) await tellStaff({ tenantId: row.tenantId }, submission.id, moved ? "Interview moved" : "Interview booked", (who) => `${who}, ${about}: ${when}`, `${key}.owner`);
  if (row.stageDue) await moveOn(row.tenantId, row.id).catch((error) => logEvent("warn", "portal_interview_stage", { tenantId: row.tenantId, id: row.id, error: error instanceof Error ? error.message.slice(0, 160) : "" }));
}
export async function afterCancel(submission: SubmissionRow, row: InterviewRow, by: "PERSON" | "STAFF" | "SYSTEM", reason: string | null = null): Promise<void> {
  const when = whenText(row.startsAt, await getTenantTimeZone(row.tenantId)), key = `interview.${row.id}.cancelled`, about = aboutOf(submission);
  if (by !== "SYSTEM") await writeToPerson(row, submission, { subject: "Your interview is cancelled", key, news: "INTERVIEW_CANCELLED", lines: () => [`The interview on ${when} doesn't take place.`, ...(reason ? [reason] : []), "You can see where things stand on this page:"] });
  await writeOnLead(submission, `Interview on ${when} cancelled (${about}).`, key);
  await tellInterviewer(row, submission, "Interview cancelled", (who) => `${who}, ${about}: ${when}`, key);
}

/** The record goes to the stage the portal names once a time is booked. Tried once; the worker does it when the server stopped before. */
export async function moveOn(tenantId: string, id: string): Promise<void> {
  const row = await interviewById(tenantId, id), submission = row?.stageDue ? await submissionById(tenantId, row.submissionId) : null, portal = row && submission ? await portalInfo(tenantId, row.portalId) : null;
  if (!row || !submission || !portal) return;
  const wanted = portal.settings.interviews.bookedStageId, stage = wanted ? (await packServer(submission.packKey).stages(tenantId, [submission])).get(submission.id) : null;
  // Only from where booking was open: staff may have moved it further by then.
  if (wanted && stage && !stage.isClosed && (await packServer(submission.packKey).isStageOf(tenantId, stage, portal.settings.interviews.stageIds))) {
    const moved = await packServer(submission.packKey).moveTo(await standIn(tenantId, portal, [portal.settings.lead.ownerId]), tenantId, submission, wanted, "Interview booked on the portal");
    if (!moved) await tellStaff({ tenantId }, submission.id, "Interview booked, but the stage stayed", `${aboutOf(submission)}: the next stage asks for something that isn't there yet.`, `interview.${row.id}.stage`);
  }
  await execute(`update "PortalInterview" set "stageDue" = false where "tenantId" = $1 and id = $2`, [tenantId, id]);
}

// ---- The round of every minute ------------------------------------------------------------------------------------
const each = async (rows: Array<{ id: string; tenantId: string }>, work: (row: { id: string; tenantId: string }) => Promise<unknown>) => {
  let done = 0;
  for (const row of rows) await runInWorkspace(row.tenantId, async () => { await work(row); done += 1; }).catch((error) => logEvent("warn", "portal_interview_item", { tenantId: row.tenantId, id: row.id, error: error instanceof Error ? error.message.slice(0, 160) : "" }));
  return done;
};
export async function interviewRound(): Promise<number> {
  let done = await each(await queryAsSystem(`select id, "tenantId" from "PortalInterview" where "stageDue" and status = 'BOOKED' and "updatedAt" < now() - interval '1 minute' order by "updatedAt" limit 50`, []), (row) => moveOn(row.tenantId, row.id));
  // Withdrawn or closed since: nobody has to wait for them.
  done += await each(await queryAsSystem(`select i.id, i."tenantId" from "PortalInterview" i join "PortalSubmission" s on s."tenantId" = i."tenantId" and s.id = i."submissionId" and s.status in ('WITHDRAWN', 'CLOSED') where i.status = 'BOOKED' and i."startsAt" > now() limit 100`, []), async ({ tenantId, id }) => {
    const ended = await withTransaction({ id: "", tenantId }, async (tx) => {
      const row = await interviewById(tenantId, id, tx, true), submission = row?.status === "BOOKED" ? await submissionById(tenantId, row.submissionId, tx) : null;
      if (!row || !submission || !isOver(submission)) return null;
      await endInterview(tx, row, "CANCELLED", "SYSTEM");
      await addEvent(tx, submission, "INTERVIEW_CANCELLED", SYSTEM_ACTOR, true, { note: whenText(row.startsAt, await getTenantTimeZone(tenantId, tx)), interviewId: id });
      return { row, submission };
    });
    if (ended) await afterCancel(ended.submission, ended.row, "SYSTEM");
  });
  done += await each(await queryAsSystem(`select id, "tenantId" from "PortalInterview" where status = 'BOOKED' and "startsAt" > now() and "startsAt" < now() + interval '169 hours' order by "startsAt" limit 1000`, []), ({ tenantId, id }) => remindOne(tenantId, id));
  return done;
}
/** The reminder that is due now, once. One that was due before the time was booked isn't sent; of two that are due, only the nearer one. */
export async function remindOne(tenantId: string, id: string, now = Date.now()): Promise<number | null> {
  const row = await interviewById(tenantId, id), portal = row?.status === "BOOKED" ? await portalInfo(tenantId, row.portalId) : null;
  if (!row || !portal) return null;
  const due = portal.settings.interviews.reminderHours.filter((hours) => { const at = +row.startsAt - hours * 3_600_000; return at <= now && at > +row.bookedAt && !row.reminded.includes(hours); }).sort((a, b) => a - b);
  if (!due.length || +row.startsAt <= now) return null;
  if (!(await execute(`update "PortalInterview" set reminded = reminded || $3::int[], "updatedAt" = "updatedAt" where "tenantId" = $1 and id = $2 and revision = $4 and status = 'BOOKED' and not (reminded && $3::int[])`, [tenantId, id, due, row.revision]))) return null;
  const submission = await submissionById(tenantId, row.submissionId), when = whenText(row.startsAt, portal.timeZone), key = `interview.${row.id}.${row.revision}.r${due[0]}`;
  if (!submission || isOver(submission)) return null;
  // Turned down since: the person isn't asked to come, and whoever holds it decides. Won is no reason to stay away.
  if ((await packServer(submission.packKey).stages(tenantId, [submission])).get(submission.id)?.isLost) {
    const words = (who: string) => `${who}, ${aboutOf(submission)}, is closed, but the interview on ${when} is still booked. No reminder was sent. Cancel it if it doesn't take place.`;
    if (!(await tellInterviewer(row, submission, "Interview of a closed one", words, `${key}.closed`))) await tellStaff({ tenantId }, submission.id, "Interview of a closed one", words, `${key}.closed.owner`);
    return null;
  }
  await writeToPerson(row, submission, { subject: `Your interview is on ${when}`, key, news: "INTERVIEW_REMINDER", lines: (settings) => [`This is a reminder: your interview is on ${when}.`, ...joinLines(row, settings), "You can see it on this page:"] });
  if (due[0] <= 2) await tellInterviewer(row, submission, "Interview soon", (who) => `${who}, ${aboutOf(submission)}: ${when}`, key);
  return due[0];
}
