import { randomUUID } from "crypto";
import { z } from "zod";
import { execute, jsonbParam, query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { TICKET_PRIORITIES, type CategoryConfig } from "@/lib/internal-tickets/category";
import { editorJsonToMessageDoc, messageDocSchema, messageText, type MessageDoc } from "@/lib/internal-tickets/message-doc";
import { canRaiseTickets, ticketViewer, type TicketUser } from "@/lib/server/internal-tickets/access";
import { checkAnswers, claimFiles, fileIdsOf, withHiddenKept } from "@/lib/server/internal-tickets/answers";
import { ACTIVE_STAFF_SQL, categoryPeople, ensureTicketSetup, getCategory, nameSql } from "@/lib/server/internal-tickets/categories";
import { cleanInput } from "@/lib/server/internal-tickets/clean";
import { TicketError, ticketInputError, ticketMoved } from "@/lib/server/internal-tickets/errors";
import { NO_LINK, resolveLink } from "@/lib/server/internal-tickets/links";
import { prefilledAnswers } from "@/lib/server/internal-tickets/lead-card";
import { managerOf, sendTicketAlerts, signalTicket, type TicketAlert } from "@/lib/server/internal-tickets/notify";
import { countTurn } from "@/lib/server/internal-tickets/share-out";
import { addEvent, adminIds, arrivalAlerts, lockTicket, markRead, openTicketFor, openToTeam, peopleOf, personNames, updateTicket, wantedHandler, type TicketRow } from "@/lib/server/internal-tickets/store";
import { canOpenLinked } from "@/lib/server/open-links";

// Raising a ticket, asking for its approval, and sending it again after a "no" (owner decisions 3, 9, 10 and 12).

const text = z.string().trim();
const raiseSchema = z.object({
  categoryId: z.string().min(1, "Choose a category.").max(100),
  subject: text.min(1, "Write what it's about.").max(200, "Keep it under 200 characters."),
  body: z.unknown().optional(),
  priority: z.enum(TICKET_PRIORITIES).default("NORMAL"),
  answers: z.unknown().optional(),
  fileIds: z.unknown().optional(),
  handlerId: z.string().max(100).nullish(),
  raisedForId: z.string().max(100).nullish(),
  linkType: z.string().max(20).nullish(),
  linkId: z.string().max(100).nullish(),
  followUpOfId: z.string().max(100).nullish(),
  requestKey: z.string().min(8).max(100).nullish(),
});

/** The editor's JSON as a checked document. `needed`: refuses an empty one. */
export function messageFrom(value: unknown, needed: boolean): MessageDoc {
  const parsed = messageDocSchema.safeParse(editorJsonToMessageDoc(value));
  if (!parsed.success) throw new TicketError(parsed.error.issues[0]?.message ?? "This message can't be sent.", 400, { body: parsed.error.issues[0]?.message ?? "This message can't be sent." });
  if (needed && !messageText(parsed.data as MessageDoc)) throw new TicketError("Write a message first.", 400, { body: "Write a message first." });
  return parsed.data as MessageDoc;
}

export async function activeStaff(tenantId: string, ids: readonly string[], client?: Queryable): Promise<Array<{ id: string; name: string }>> {
  return ids.length ? query(`select u.id, ${nameSql} as name from "User" u where u."tenantId" = $1 and u.id = any($2::text[]) and ${ACTIVE_STAFF_SQL}`, [tenantId, [...new Set(ids)]], client) : [];
}

/** Who may say yes: never the person it was raised by or for. */
async function approversFor(tenantId: string, categoryId: string, config: CategoryConfig, raiserId: string, raisedForId: string | null, isPrivate: boolean, client: Queryable): Promise<string[]> {
  const own = [raiserId, raisedForId];
  const people = config.approval.mode === "MANAGER"
    ? [await managerOf(tenantId, raisedForId ?? raiserId, client)]
    : (await query<{ id: string }>(`select u.id from "InternalTicketCategoryPerson" p join "User" u on u.id = p."userId" where p."tenantId" = $1 and p."categoryId" = $2 and p.role = 'APPROVER' and ${ACTIVE_STAFF_SQL}`, [tenantId, categoryId], client)).map((row) => row.id);
  let found = (await activeStaff(tenantId, people.filter((id): id is string => !!id && !own.includes(id)), client)).map((person) => person.id);
  // Nobody to ask: an admin decides, except in a private category, which admins may not see.
  if (!found.length && !isPrivate) found = (await adminIds(tenantId, client)).filter((id) => !own.includes(id));
  if (!found.length) throw new TicketError(config.approval.mode === "MANAGER" ? "This category needs your manager's approval, and you have no manager set. Ask an admin to set one." : "Nobody can approve a ticket in this category right now. Ask an admin.");
  return found;
}

async function askApproval(client: Queryable, row: TicketRow, config: CategoryConfig, askedOf: string[] | null = null): Promise<TicketAlert[]> {
  const approverIds = askedOf ?? await approversFor(row.tenantId, row.categoryId, config, row.raiserId!, row.raisedForId, row.visibility === "PRIVATE", client);
  await updateTicket(client, row, { status: "WAITING_APPROVAL", approverIds, approvalAskedAt: new Date(), approvalRemindedAt: null, approvalDecidedAt: null, approvalDecidedBy: null });
  const names = await personNames(row.tenantId, [...approverIds, row.raiserId], client);
  await addEvent(client, row, null, { event: "APPROVAL_ASKED", names: approverIds.map((id) => names.get(id) ?? "Someone") });
  return [{ userIds: approverIds, title: "A ticket needs your approval", detail: `From ${names.get(row.raiserId ?? "") ?? "a colleague"}`, type: "APPROVAL" }];
}

export async function raiseTicket(user: TicketUser, value: unknown): Promise<{ id: string; number: number }> {
  const viewer = await ticketViewer(user);
  const { tenantId } = viewer;
  if (!canRaiseTickets(user)) throw new TicketError("Your role doesn't let you raise tickets.", 403);
  await ensureTicketSetup(user, tenantId);
  const parsed = raiseSchema.safeParse(cleanInput(value));
  if (!parsed.success) throw ticketInputError(parsed.error);
  const input = parsed.data;
  const body = messageFrom(input.body, false);
  const fileIds = fileIdsOf(input.fileIds);

  const again = input.requestKey ? await queryOne<{ id: string; number: number }>(`select id, "number" from "InternalTicket" where "tenantId" = $1 and "raiserId" = $2 and "requestKey" = $3`, [tenantId, user.id, input.requestKey]) : null;
  if (again) return again;

  const category = await getCategory(tenantId, input.categoryId);
  if (!category?.isActive) throw new TicketError("This category isn't there any more. Choose another.", 400, { categoryId: "Choose another category." });
  const { config } = category;
  const { answers, files } = checkAnswers(config.questions, input.answers);
  if (!messageText(body) && !config.questions.length && !fileIds.length) throw new TicketError("Write what you need.", 400, { body: "Write what you need." });

  const raisedForId = input.raisedForId && input.raisedForId !== user.id ? input.raisedForId : null;
  if (raisedForId && !(await activeStaff(tenantId, [raisedForId])).length) throw new TicketError("Choose the colleague again.", 400, { raisedForId: "Choose the colleague again." });
  let chosen: { id: string; name: string } | null = null;
  if (input.handlerId) {
    if (!config.raiserChooses) throw new TicketError("In this category the CRM decides who gets the ticket.", 400, { handlerId: "The CRM decides who gets it." });
    chosen = (await categoryPeople(tenantId, category.id)).find((person) => person.id === input.handlerId && person.id !== user.id && person.id !== raisedForId) ?? null;
    if (!chosen) throw new TicketError("This person doesn't work on this category any more. Choose someone else.", 400, { handlerId: "Choose someone else." });
  }
  let link = await resolveLink(user, tenantId, input.linkType, input.linkId);
  let followUpOfId: string | null = null;
  if (input.followUpOfId) {
    const before = await openTicketFor(viewer, input.followUpOfId);
    if (before.row.status !== "CLOSED" || !before.sides.raiser) throw ticketMoved("A follow-up can be raised once your own ticket is closed.");
    followUpOfId = before.row.id;
    // The same record, when this person can still open it.
    if (!link.linkType && before.row.linkType) {
      const { linkType, leadId, opportunityId, applicationId, caseId } = before.row;
      link = await resolveLink(user, tenantId, linkType, { LEAD: leadId, OPPORTUNITY: opportunityId, APPLICATION: applicationId, CASE: caseId }[linkType]).catch(() => NO_LINK);
    }
  }

  const { row, alerts } = await withTransaction({ id: user.id, tenantId, roleId: user.roleId ?? null } as any, async (tx) => {
    // Changed in the meantime (made private, other questions, an approval): what was checked above no longer holds.
    if (JSON.stringify(await getCategory(tenantId, category.id, tx, true)) !== JSON.stringify(category)) throw ticketMoved("An admin changed this category just now. Look at the form again, then raise the ticket.");
    const { number } = (await queryOne<{ number: number }>(`update "InternalTicketSettings" set "nextNumber" = "nextNumber" + 1 where "tenantId" = $1 returning "nextNumber" - 1 as number`, [tenantId], tx))!;
    const id = randomUUID();
    const inserted = await queryOne<{ id: string }>(
      `insert into "InternalTicket" (id, "tenantId", "number", "categoryId", subject, status, priority, visibility, "raiserId", "writtenById", "raisedForId", questions, answers, "linkType", "leadId", "opportunityId", "applicationId", "caseId", "leadShown", "followUpOfId", "requestKey", "createdAt", "lastActivityAt")
       values ($1,$2,$3,$4,$5,'OPEN',$6,$7,$8,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,clock_timestamp(),clock_timestamp()) on conflict do nothing returning id`,
      [id, tenantId, number, category.id, input.subject, input.priority, category.visibility, user.id, raisedForId, jsonbParam(config.questions), jsonbParam(answers),
        link.linkType, link.leadId, link.opportunityId, link.applicationId, link.caseId, link.leadShown, followUpOfId, input.requestKey ?? null], tx);
    // The same press arrived twice at once: the other one made the ticket.
    if (!inserted) throw new TicketError("SAME_PRESS", 409);
    const row = (await lockTicket(tenantId, id, tx))!;
    const names = await personNames(tenantId, [user.id, raisedForId], tx);
    const from = names.get(user.id) ?? "A colleague";
    await addEvent(tx, row, user.id, { event: "RAISED", ...(raisedForId ? { to: names.get(raisedForId) } : {}) });
    if (messageText(body) || fileIds.length) {
      const messageId = randomUUID();
      await execute(`insert into "InternalTicketMessage" (id, "tenantId", "ticketId", kind, "authorId", body, text, "createdAt") values ($1,$2,$3,'MESSAGE',$4,$5,$6,clock_timestamp())`, [messageId, tenantId, id, user.id, jsonbParam(body), messageText(body)], tx);
      await claimFiles(tx, { tenantId, userId: user.id, ticketId: id, messageId, fileIds });
    }
    for (const entry of files) await claimFiles(tx, { tenantId, userId: user.id, ticketId: id, questionId: entry.questionId, fileIds: entry.fileIds });
    let alerts: TicketAlert[];
    if (config.approval.mode !== "OFF") {
      alerts = await askApproval(tx, row, config);
      // Remembered for when it is approved.
      if (chosen) await updateTicket(tx, row, { wantedHandlerId: chosen.id });
    } else {
      await openToTeam(tx, row, config, chosen);
      if (chosen) await countTurn(tenantId, category.id, chosen.id, tx);
      alerts = await arrivalAlerts(row, from, tx);
    }
    if (raisedForId) alerts.push({ userIds: [raisedForId], title: `${from} raised a ticket for you`, type: "RAISED_FOR_YOU" });
    await markRead(tx, tenantId, id, user.id);
    await signalTicket(tx, tenantId, id, [...(await peopleOf(row, tx)), ...alerts.flatMap((alert) => alert.userIds)]);
    return { row, alerts };
  }).catch(async (error) => {
    if (error instanceof TicketError && error.message === "SAME_PRESS" && input.requestKey) {
      const made = await queryOne<TicketRow>(`select id, "number" from "InternalTicket" where "tenantId" = $1 and "raiserId" = $2 and "requestKey" = $3`, [tenantId, user.id, input.requestKey]);
      if (made) return { row: made, alerts: [] as TicketAlert[] };
      throw ticketMoved("The ticket couldn't be raised. Try again.");
    }
    throw error;
  });
  if (alerts.length) await sendTicketAlerts(tenantId, row, alerts, user.id);
  return { id: row.id, number: row.number };
}

/** What the questions of a category start with, from the lead behind the record the ticket will be about, as far as the raiser may see it. */
export async function startingAnswers(user: TicketUser, categoryId: string, linkType: string | null, linkId: string | null): Promise<Record<string, unknown>> {
  const { tenantId } = await ticketViewer(user);
  const category = await getCategory(tenantId, categoryId);
  if (!category?.isActive || !linkType || !linkId) return {};
  const { leadId } = await resolveLink(user, tenantId, linkType, linkId);
  return leadId && (await canOpenLinked(user as any, "LEAD", leadId)) ? prefilledAnswers(user, tenantId, leadId, category.config.questions) : {};
}

const againSchema = z.object({ subject: text.min(1, "Write what it's about.").max(200), answers: z.unknown().optional(), message: z.unknown().optional() });

/** After a "no": the raiser changes it and asks again (or, when the category no longer needs a yes, it goes to the team). */
export async function sendTicketAgain(user: TicketUser, ticketId: string, value: unknown) {
  const viewer = await ticketViewer(user);
  const { tenantId } = viewer;
  const parsed = againSchema.safeParse(cleanInput(value));
  if (!parsed.success) throw ticketInputError(parsed.error);
  const { row, alerts } = await withTransaction({ id: user.id, tenantId, roleId: user.roleId ?? null } as any, async (tx) => {
    const { row, sides, category } = await openTicketFor(viewer, ticketId, tx, true);
    if (row.status !== "REJECTED" || !sides.raiser) throw ticketMoved("This ticket can't be sent again now.");
    // Its own questions as they were when raised. Files already in an answer stay unless new ones are sent.
    const kept = await query<{ questionId: string }>(`select distinct "questionId" from "InternalTicketFile" where "ticketId" = $1 and "questionId" is not null`, [row.id], tx);
    const given = parsed.data.answers && typeof parsed.data.answers === "object" ? (parsed.data.answers as Record<string, unknown>) : {};
    const questions = row.questions.map((question) => (question.type === "FILE" && kept.some((entry) => entry.questionId === question.id) ? { ...question, required: false } : question));
    // Raised by a colleague for them, or the other way round: they may not see all of what was written.
    const written = row.writtenById === viewer.id
      ? { subject: parsed.data.subject, questions, answers: given, kept: {}, whole: true }
      : withHiddenKept(user, row, { subject: parsed.data.subject, questions, answers: given });
    const { answers, files } = checkAnswers(written.questions, written.answers);
    const body = messageFrom(parsed.data.message, false);
    await updateTicket(tx, row, { subject: written.subject, answers: { ...answers, ...written.kept }, raiserId: row.raiserId ?? user.id, writtenById: written.whole ? user.id : null });
    for (const entry of files) await claimFiles(tx, { tenantId, userId: user.id, ticketId: row.id, questionId: entry.questionId, fileIds: entry.fileIds });
    await addEvent(tx, row, user.id, { event: "SENT_AGAIN" });
    if (messageText(body)) await execute(`insert into "InternalTicketMessage" (id, "tenantId", "ticketId", kind, "authorId", body, text, "createdAt") values ($1,$2,$3,'MESSAGE',$4,$5,$6,clock_timestamp())`, [randomUUID(), tenantId, row.id, user.id, jsonbParam(body), messageText(body)], tx);
    let alerts: TicketAlert[];
    if (category.config.approval.mode !== "OFF") alerts = await askApproval(tx, row, category.config);
    else {
      const chosen = await wantedHandler(row, tx);
      await openToTeam(tx, row, category.config, chosen);
      if (chosen) await countTurn(tenantId, row.categoryId, chosen.id, tx);
      alerts = await arrivalAlerts(row, (await personNames(tenantId, [user.id], tx)).get(user.id) ?? "A colleague", tx);
    }
    await markRead(tx, tenantId, row.id, user.id);
    await signalTicket(tx, tenantId, row.id, [...(await peopleOf(row, tx)), ...alerts.flatMap((alert) => alert.userIds)]);
    return { row, alerts };
  });
  await sendTicketAlerts(tenantId, row, alerts, user.id);
}
