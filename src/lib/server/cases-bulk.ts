import { z } from "zod";
import { query, queryOne } from "@/lib/db/query";
import { BULK_MOST, type BulkAnswer } from "@/lib/bulk-actions";
import { personName } from "@/lib/person-name";
import { addCommentToCase, assertServiceDeskEnabled, assignCaseToUser, pauseCaseSla, resumeCaseSla, updateCaseForTenant } from "@/lib/repositories/cases-postgres";
import { bulkIds, bulkRunKey, oneAtATime, runBulk, sendRunAlert, type BulkOutcome } from "@/lib/server/bulk-actions";
import { buildCaseWhere, CASE_NOT_FOUND_MESSAGE, type CaseAccessUser } from "@/lib/server/case-access";
import { redactForLog } from "@/lib/log-redaction";

// The same change on many cases (owner, 29 Dec 2026). Whoever can open a case may change it, as on its page; that is
// asked for each one, right before it is changed, and the change itself is the function of one case.

type User = Omit<CaseAccessUser, "isPlatformAdmin"> & { isPlatformAdmin?: boolean };

/** What is wrong with the request itself, written for the person. */
export class CaseBulkError extends Error {
  constructor(message: string, public readonly status = 400) { super(message); this.name = "CaseBulkError"; }
}

const text = (message: string, most: number) => z.string({ error: message }).trim().min(1, message).max(most, `Keep it under ${most.toLocaleString("en-IN")} characters.`);
const id = (message: string) => z.string({ error: message }).min(1, message).max(100);
const every = { ids: bulkIds, runKey: bulkRunKey };
const bulkSchema = z.discriminatedUnion("action", [
  z.object({ ...every, action: z.literal("assign"), ownerId: id("Choose the person."), reason: text("Write why you're assigning them.", 1000) }),
  z.object({ ...every, action: z.literal("take") }),
  z.object({ ...every, action: z.literal("status"), statusId: id("Choose a status.") }),
  z.object({ ...every, action: z.literal("priority"), priorityId: id("Choose a priority.") }),
  z.object({ ...every, action: z.literal("queue"), queueId: id("Choose a queue.").nullable() }),
  z.object({ ...every, action: z.literal("type"), typeId: id("Choose a type.") }),
  z.object({ ...every, action: z.literal("note"), body: text("Write the note first.", 5000) }),
  z.object({ ...every, action: z.literal("pause") }),
  z.object({ ...every, action: z.literal("resume") }),
]);
export type BulkCaseInput = z.output<typeof bulkSchema>;

type CaseFacts = {
  id: string; caseNumber: number; ownerId: string | null; statusId: string; priorityId: string; queueId: string | null; typeId: string;
  slaPausedAt: string | null; firstResponseDueAt: string | null; resolutionDueAt: string | null; closed: boolean;
};
/** The case as it is now, or null when it's missing or not this person's to open: the two look the same. */
async function openCase(user: User, caseId: string): Promise<CaseFacts | null> {
  const where = buildCaseWhere(user);
  return queryOne<CaseFacts>(
    `select id, "caseNumber", "ownerId", "statusId", "priorityId", "queueId", "typeId", "slaPausedAt", "firstResponseDueAt", "resolutionDueAt",
            ("closedAt" is not null or exists (select 1 from "CaseStatus" s where s.id = "Case"."statusId" and s."isClosedStatus")) as closed
       from "Case" ${where.sql} and id = $${where.values.length + 1}`, [...where.values, caseId]);
}

type Person = { id: string; name: string | null; email: string };
const ACTIVE_COLLEAGUE = `select u.id, u.name, u.email from "User" u left join "Role" r on r.id = u."roleId" where u."tenantId" = $1 and u.id = $2 and u.status = 'ACTIVE' and u."deletedAt" is null and coalesce(r.permissions ->> 'isPartnerRole', 'false') <> 'true'`;

/** What was chosen is there, in this workspace: said once, before any case is touched. */
async function checkOnce(tenantId: string, user: User, input: BulkCaseInput): Promise<{ owner: Person | null }> {
  const there = async (sql: string, value: string, message: string) => { if (!(await queryOne(sql, [tenantId, value]))) throw new CaseBulkError(message); };
  switch (input.action) {
    case "assign": case "take": {
      const owner = await queryOne<Person>(ACTIVE_COLLEAGUE, [tenantId, input.action === "take" ? user.id : input.ownerId]);
      if (!owner) throw new CaseBulkError(input.action === "take" ? "Only somebody who works in this workspace can take a case." : "Choose the person again. They may have left.");
      return { owner };
    }
    case "status": await there(`select id from "CaseStatus" where "tenantId" = $1 and id = $2`, input.statusId, "Choose the status again."); break;
    case "priority": await there(`select id from "CasePriority" where "tenantId" = $1 and id = $2`, input.priorityId, "Choose the priority again."); break;
    case "queue": if (input.queueId) await there(`select id from "CaseQueue" where "tenantId" = $1 and id = $2`, input.queueId, "Choose the queue again."); break;
    case "type": await there(`select id from "CaseType" where "tenantId" = $1 and id = $2 and "isActive"`, input.typeId, "Choose the type again."); break;
  }
  return { owner: null };
}

async function changeOne(tenantId: string, user: User, input: BulkCaseInput, now: CaseFacts, owner: Person | null): Promise<BulkOutcome> {
  const done = (saved: unknown): BulkOutcome => (saved ? "changed" : { reason: CASE_NOT_FOUND_MESSAGE });
  switch (input.action) {
    case "assign": case "take":
      if (now.ownerId === owner!.id) return "same";
      // The people concerned get one alert for all of them, afterwards.
      return done(await assignCaseToUser(user, now.id, { newOwnerId: owner!.id, reason: input.action === "take" ? "Took it" : input.reason, tellPreviousOwner: false }));
    case "status": return now.statusId === input.statusId ? "same" : done(await updateCaseForTenant(user, now.id, { statusId: input.statusId }));
    case "priority": return now.priorityId === input.priorityId ? "same" : done(await updateCaseForTenant(user, now.id, { priorityId: input.priorityId }));
    case "queue": return (now.queueId ?? null) === input.queueId ? "same" : done(await updateCaseForTenant(user, now.id, { queueId: input.queueId }));
    case "type": return now.typeId === input.typeId ? "same" : done(await updateCaseForTenant(user, now.id, { typeId: input.typeId }));
    case "note": {
      // Sent a second time because the answer was lost on the way: written once.
      const there = await queryOne(`select id from "CaseComment" where "tenantId" = $1 and "caseId" = $2 and "authorId" = $3 and "isInternal" and body = $4 and "createdAt" > now() - interval '10 minutes' limit 1`, [tenantId, now.id, user.id, input.body]);
      return there ? "same" : done(await addCommentToCase(user, now.id, { body: input.body, isInternal: true }));
    }
    case "pause":
      if (now.slaPausedAt) return "same";
      if (now.closed) return { reason: "It's closed, so its deadline has stopped already." };
      if (!now.firstResponseDueAt && !now.resolutionDueAt) return { reason: "It has no deadline." };
      return done(await pauseCaseSla(user, now.id));
    case "resume": return now.slaPausedAt ? done(await resumeCaseSla(user, now.id)) : "same";
  }
}

export async function changeManyCases(user: User, value: unknown): Promise<BulkAnswer> {
  const tenantId = await assertServiceDeskEnabled(user);
  const parsed = bulkSchema.safeParse(value ?? {});
  if (!parsed.success) {
    const { path, message } = parsed.error.issues[0];
    throw new CaseBulkError(!["ids", "runKey", "action"].includes(String(path[0])) && !/^Invalid|expected/i.test(message) ? message : "Choose the cases and what to do with them again.");
  }
  const input = parsed.data;
  const { owner } = await checkOnce(tenantId, user, input);
  return oneAtATime(`cases:${user.id}:${input.runKey}`, () => changeEach(tenantId, user, input, owner));
}

async function changeEach(tenantId: string, user: User, input: BulkCaseInput, owner: Person | null): Promise<BulkAnswer> {
  const taken = new Map<string, string[]>();
  try {
    return await runBulk(input.ids, `cases ${input.action}`, async (caseId, known) => {
      const now = await openCase(user, caseId);
      if (!now) return { reason: CASE_NOT_FOUND_MESSAGE };
      known(`#${now.caseNumber}`);
      const outcome = await changeOne(tenantId, user, input, now, owner);
      if (outcome === "changed" && owner) taken.set(now.ownerId ?? "", [...(taken.get(now.ownerId ?? "") ?? []), `#${now.caseNumber}`]);
      return outcome;
    });
  } finally {
    if (owner && taken.size) await tellAboutOwners(tenantId, user, input, owner, taken).catch((error) => console.error("[cases] alerts failed", redactForLog(error instanceof Error ? error.message : error)));
  }
}

/** One alert for the new owner, and one for each person the cases were with. Numbers only: the subjects are on the cases. */
async function tellAboutOwners(tenantId: string, user: User, input: BulkCaseInput, owner: Person, taken: ReadonlyMap<string, string[]>) {
  const me = personName(await queryOne<Person>(`select id, name, email from "User" where "tenantId" = $1 and id = $2`, [tenantId, user.id]), "A colleague");
  const why = input.action === "assign" ? ` Reason: ${input.reason}` : "";
  const run = `${user.id}:${input.runKey}`;
  if (owner.id !== user.id) {
    await sendRunAlert({
      tenantId, userId: owner.id, category: "CASES", key: `${run}:GIVEN`, labels: [...taken.values()].flat(),
      alert: (total, list) => ({ title: `${me} assigned ${total === 1 ? "a case" : `${total} cases`} to you`, message: `${list}.${why}`, data: { event: "CASES_GIVEN" } }),
    });
  }
  for (const [previousId, labels] of taken) {
    if (!previousId || previousId === user.id || previousId === owner.id) continue;
    await sendRunAlert({
      tenantId, userId: previousId, category: "CASES", key: `${run}:TAKEN`, labels,
      alert: (total, list) => ({ title: total === 1 ? "Case reassigned" : `${total} cases reassigned`, message: `${list} ${total === 1 ? "was" : "were"} reassigned to ${personName(owner, "another user")}.${why}`, data: { event: "CASES_REASSIGNED" } }),
    });
  }
}

/** Closing asks the requester for a rating (dispatchCaseSurveys): of these cases, how many could get that request. */
export async function ratingRequestsFor(user: User, value: unknown): Promise<{ count: number }> {
  await assertServiceDeskEnabled(user);
  const parsed = z.object({ ids: z.array(z.string().regex(/^[\w-]{1,100}$/)).min(1).max(BULK_MOST) }).safeParse(value ?? {});
  if (!parsed.success) throw new CaseBulkError("Choose the cases again.");
  const where = buildCaseWhere(user);
  const [row] = await query<{ count: number }>(
    `select count(*)::int as count from "Case" ${where.sql} and id = any($${where.values.length + 1}::text[]) and "resolvedAt" is null
        and (coalesce("requesterEmail", '') <> '' or coalesce("requesterPhone", '') <> '') and not exists (select 1 from "CaseSurveyResponse" r where r."caseId" = "Case".id)`, [...where.values, parsed.data.ids]);
  return { count: row?.count ?? 0 };
}
