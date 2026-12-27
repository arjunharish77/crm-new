import { query, queryOne } from "@/lib/db/query";
import {
  addCommentToCase, assignCaseToUser, createCaseForTenant, getCaseForTenant, listCaseCreateOptions, listCasesForTenant, updateCaseForTenant, withCreatorAsOwnerIfUnreachable, type CaseFilters,
} from "@/lib/repositories/cases-postgres";
import { COMMENT_DELIVERY_LABELS, type CommentDelivery } from "@/lib/case-comment-delivery";
import { assertCaseOpenable, canOpenCase } from "@/lib/server/case-access";
import { getManualEmailContext } from "@/lib/server/manual-email";
import type { McpCaller } from "@/lib/server/mcp/access";
import { canOpenRecord, proveRecord } from "@/lib/server/mcp/messages";
import { readColleagues } from "@/lib/server/mcp/reference";
import { heldMessageColumn } from "@/lib/server/merged-fields";
import { openRecordIds } from "@/lib/server/open-links";
import { hideContactsInText, HIDDEN_EMAIL, HIDDEN_NUMBER } from "@/lib/server/record-privacy";
import { ToolError } from "@/mcp/types";

// Cases (service desk) for AI apps, through the CRM's own functions. Who can open a case is decided in one
// place (case-access.ts); the functions that change a case leave that question to their route, so here every
// change asks it first.

type User = McpCaller["user"];
type Row = Record<string, any>;
type Choice = { id: string; name: string };

// ---- Reading -----------------------------------------------------------------------------------------------

/** The names behind a case's ids, also of a type that is no longer offered or a person who has left. */
async function namesFor(user: User, people: Array<string | null | undefined>) {
  const [lists, users] = await Promise.all([
    query<{ id: string; name: string; closed: boolean }>(
      `select id, name, false as closed from "CaseType" where "tenantId" = $1 union all select id, name, false from "CasePriority" where "tenantId" = $1
       union all select id, name, false from "CaseQueue" where "tenantId" = $1 union all select id, name, "isClosedStatus" from "CaseStatus" where "tenantId" = $1`, [user.tenantId]),
    query<Choice>(`select id, nullif(btrim(name), '') as name from "User" where "tenantId" = $1 and id = any($2::text[])`, [user.tenantId, [...new Set(people.filter(Boolean))]]),
  ]);
  const byId = new Map(lists.map((row) => [row.id, row]));
  const userName = new Map(users.map((row) => [row.id, row.name?.includes("@") ? null : row.name]));
  return {
    of: (id: string | null) => (id ? { id, name: byId.get(id)?.name } : null),
    person: (id: string | null) => (id ? { id, name: userName.get(id) ?? undefined } : null),
    isClosed: (statusId: string | null) => !!statusId && !!byId.get(statusId)?.closed,
  };
}

/** What is late, as the CRM's own check for missed times has it (processCaseSlaEscalations). */
function lateParts(row: Row, closed: boolean) {
  if (closed || row.slaPausedAt) return [];
  const passed = (due: unknown) => !!due && new Date(due as string).getTime() <= Date.now();
  return [!row.firstRespondedAt && passed(row.firstResponseDueAt) && "first response", !row.resolvedAt && passed(row.resolutionDueAt) && "resolution"].filter((part): part is string => !!part);
}

function withNames(row: Row, names: Awaited<ReturnType<typeof namesFor>>): Row {
  const closed = names.isClosed(row.statusId);
  return { ...row, status: row.statusId ? { ...names.of(row.statusId), closed } : null, priority: names.of(row.priorityId), type: names.of(row.typeId), queue: names.of(row.queueId), owner: names.person(row.ownerId), late: lateParts(row, closed) };
}

export async function readCases(user: User, filters: CaseFilters) {
  const { data, meta } = await listCasesForTenant(user, filters);
  const [names, leads, opportunities] = await Promise.all([
    namesFor(user, data.map((row) => row.ownerId)),
    openRecordIds(user as never, "LEAD", data.map((row) => row.relatedLeadId)),
    openRecordIds(user as never, "OPPORTUNITY", data.map((row) => row.relatedOpportunityId)),
  ]);
  return {
    total: meta.total,
    rows: data.map((row) => ({ ...withNames(row, names), leadId: leads.has(row.relatedLeadId) ? row.relatedLeadId : null, opportunityId: opportunities.has(row.relatedOpportunityId) ? row.relatedOpportunityId : null })) as Row[],
  };
}

async function caseOf(user: User, id: string): Promise<Row> {
  const record = await getCaseForTenant(user, id);
  if (!record) throw new Error("CASE_NOT_FOUND");
  return record;
}

/** What a comment is, and for one that isn't an internal note what became of it. "Reply" only for what the CRM sent: a comment typed on a case is saved there and nobody receives it. */
export function commentKind({ isInternal, authorId, delivery }: { isInternal: boolean; authorId: string | null; delivery?: CommentDelivery | null }) {
  if (isInternal) return { kind: "internal note" };
  if (delivery === "RECEIVED") return { kind: "from the customer" };
  const sending = COMMENT_DELIVERY_LABELS[delivery ?? "NOT_SENT"];
  if (sending !== COMMENT_DELIVERY_LABELS.NOT_SENT) return { kind: "reply to the customer", sending };
  return { kind: authorId ? "comment" : "automatic", sending };
}

export async function readCase(user: User, id: string) {
  const record = await caseOf(user, id);
  const values = [user.tenantId, id];
  const [names, opportunityOpen, sent, rating] = await Promise.all([
    namesFor(user, [record.ownerId, ...record.comments.map((row: Row) => row.authorId), ...record.assignmentLog.flatMap((row: Row) => [row.assignedToId, row.assignedById])]),
    canOpenRecord(user, "OPPORTUNITY", record.relatedOpportunityId),
    // Never the text: a request for a rating has the customer's own link in it.
    query<Row>(`select o.channel, o.status, o.subject, o."sourceType", o."createdAt", ${heldMessageColumn(user as never)} from "CommunicationOutbox" o
                 where o."tenantId" = $1 and upper(o."entityType") = 'CASE' and o."entityId" = $2 order by o."createdAt" desc, o.id limit 20`, values),
    queryOne<Row>(`select score, comment, "respondedAt" from "CaseSurveyResponse" where "tenantId" = $1 and "caseId" = $2 and "respondedAt" is not null order by "respondedAt" desc limit 1`, values),
  ]);
  return {
    row: { ...withNames(record, names), leadId: record.openLeadId, opportunityId: opportunityOpen ? record.relatedOpportunityId : null } as Row,
    comments: (record.comments as Row[]).map((row) => ({ at: row.createdAt, ...commentKind(row as never), by: names.person(row.authorId)?.name, text: row.body as string })),
    assignments: (record.assignmentLog as Row[]).map((row) => ({ at: row.assignedAt, to: names.person(row.assignedToId)?.name, by: names.person(row.assignedById)?.name, reason: row.reason as string | null })),
    sent, rating,
  };
}

/** Types, priorities, statuses and queues in use. */
export const readCaseChoices = (user: User) => listCaseCreateOptions(user);

// ---- Changing at once --------------------------------------------------------------------------------------

function chosen<T extends Choice>(list: readonly T[], id: string | undefined, what: string): T | undefined {
  if (id === undefined) return undefined;
  const found = list.find((entry) => entry.id === id);
  if (!found) throw new ToolError(`Nothing was changed: there is no such ${what}. list_case_choices has them.`);
  return found;
}

/** A comment has no place for what wrote it, so an agent's says it in its text: it would read as the person's own. */
const signed = (user: User, text: string) => (user.changeSource?.kind === "AI_AGENT" ? `AI agent ${user.changeSource.label ?? ""}:`.replace(" :", ":") + `\n${text}` : text);

export async function startCase(user: User, input: { subject: string; description?: string; typeId?: string; priorityId?: string; queueId?: string; leadId?: string; opportunityId?: string; requesterName?: string }) {
  const { types, priorities, queues } = await listCaseCreateOptions(user);
  chosen(types, input.typeId, "case type");
  chosen(priorities, input.priorityId, "priority");
  chosen(queues, input.queueId, "queue");
  // As the CRM's create route: only records they can open, and never a case that nobody but an admin would see.
  if (input.leadId) await proveRecord(user, "LEAD", input.leadId);
  if (input.opportunityId) await proveRecord(user, "OPPORTUNITY", input.opportunityId);
  const { leadId, opportunityId, ...rest } = input;
  const created = await createCaseForTenant(user, await withCreatorAsOwnerIfUnreachable(user, { ...rest, relatedLeadId: leadId, relatedOpportunityId: opportunityId }));
  return { id: created.id as string, number: created.caseNumber as number, canOpen: await canOpenCase(user, created.id) };
}

export async function changeCase(user: User, id: string, input: { typeId?: string; priorityId?: string; statusId?: string }) {
  await assertCaseOpenable(user, id);
  const { types, priorities, statuses } = await listCaseCreateOptions(user);
  chosen(types, input.typeId, "case type");
  chosen(priorities, input.priorityId, "priority");
  // Closing asks the customer for a rating (dispatchCaseSurveys), so it is not done without a person.
  if (chosen(statuses, input.statusId, "status")?.isClosedStatus) throw new ToolError("Nothing was changed: that status closes the case, and the customer may then be asked for a rating. Use close_case, which a person confirms.");
  if (!(await updateCaseForTenant(user, id, input))) throw new Error("CASE_NOT_FOUND");
}

export async function noteOnCase(user: User, id: string, text: string) {
  await assertCaseOpenable(user, id);
  if (!(await addCommentToCase(user, id, { body: signed(user, text), isInternal: true }))) throw new Error("CASE_NOT_FOUND");
}

// ---- What a person confirms --------------------------------------------------------------------------------

type People = { viewer: User; actor: User };

/** The case for the person who confirms: nobody confirms what they can't open. */
export async function caseToConfirm({ viewer, actor }: People, id: string) {
  const [record] = await Promise.all([viewer.id === actor.id ? caseOf(viewer, id) : getCaseForTenant(viewer, id), assertCaseOpenable(actor, id)]);
  if (!record) throw new ToolError("This case isn't open to you, so you can't confirm this. Ask a workspace admin to choose another person for this agent.");
  const names = await namesFor(viewer, [record.ownerId]);
  return { ...withNames(record, names), openLeadId: record.openLeadId, title: `#${record.caseNumber} ${record.subject}` } as Row & { title: string };
}

/** The closed status asked for, or null when it isn't one (any more). */
export async function closedStatus(user: User, statusId: string) {
  return (await listCaseCreateOptions(user)).statuses.find((status) => status.id === statusId && status.isClosedStatus) ?? null;
}

/** Whether closing this case makes the CRM ask the customer for a rating. */
export async function asksForRating(user: User, id: string) {
  return !!(await queryOne(
    `select c.id from "Case" c where c."tenantId" = $1 and c.id = $2 and (coalesce(c."requesterEmail", '') <> '' or coalesce(c."requesterPhone", '') <> '')
       and not exists (select 1 from "CaseSurveyResponse" r where r."tenantId" = c."tenantId" and r."caseId" = c.id)`, [user.tenantId, id]));
}

export async function closeCase(user: User, id: string, statusId: string, resolutionNotes: string | null) {
  await assertCaseOpenable(user, id);
  if (!(await updateCaseForTenant(user, id, { statusId, ...(resolutionNotes ? { resolutionNotes } : {}) }))) throw new Error("CASE_NOT_FOUND");
}

/** Someone who can work on cases: an active colleague. Partner logins can't open any case. */
export async function colleagueName(user: User, id: string) {
  const found = (await readColleagues(user)).find((entry) => entry.id === id);
  return found ? found.name ?? "Unnamed user" : null;
}
export const queueOf = async (user: User, id: string) => (await listCaseCreateOptions(user)).queues.find((queue) => queue.id === id) ?? null;

export async function giveCase(user: User, id: string, to: { ownerId: string | null; queueId: string | null }, reason: string) {
  await assertCaseOpenable(user, id);
  if (to.ownerId && !(await assignCaseToUser(user, id, { newOwnerId: to.ownerId, reason }))) throw new Error("CASE_NOT_FOUND");
  if (to.queueId) {
    // The note first: afterwards the case may no longer be theirs. A queue has no place for the reason itself.
    const queue = await queueOf(user, to.queueId);
    if (!queue) throw new ToolError("Nothing was changed: that queue is gone.");
    await noteOnCase(user, id, `Moved to the queue ${queue.name}. Reason: ${reason}`);
    if (!(await updateCaseForTenant(user, id, { queueId: queue.id }))) throw new Error("CASE_NOT_FOUND");
  }
}

// One text for every reason: which of them it is would say something about an address the reader may not see.
const NO_REPLY = "Nothing was prepared: this case can't be answered by email from here. It needs a linked lead this account can open, whose email address is the one the customer wrote from. The person can answer it in the CRM.";

/**
 * Where a reply goes: only to the email address of the case's own lead, and only when nobody else wrote the
 * case. The CRM has no free answer from a case; this is its one-to-one email to the lead, with all its checks.
 */
export async function replyTarget(user: User, id: string) {
  const record = await caseOf(user, id);
  const leadId = record.openLeadId as string | null;
  const context = leadId ? await getManualEmailContext(user, { entityType: "LEAD", entityId: leadId }) : null;
  const wroteFrom = String(record.requesterEmail ?? "").trim().toLowerCase();
  if (!leadId || !context?.recipient || (wroteFrom && wroteFrom !== context.recipient.trim().toLowerCase())) throw new ToolError(NO_REPLY);
  // The customer's own subject keeps the answer in the thread. Not one the CRM would fill in or has hidden.
  const subject = String(record.subject).replace(/\s+/g, " ").trim();
  const plain = subject.length <= 250 && ![/\{\{|\}\}/, HIDDEN_NUMBER, HIDDEN_EMAIL].some((part) => (typeof part === "string" ? subject.includes(part) : part.test(subject)));
  return { leadId, context, requester: record.requesterName as string | null, subject: !plain ? `Your case #${record.caseNumber}` : /^re:/i.test(subject) ? subject : `Re: ${subject}` };
}
export const subjectFor = (viewer: User, subject: string) => hideContactsInText(viewer as never, subject);

/** The answer that was sent, kept with the case. False when only that failed: the email is out. */
export async function keepReply(user: User, id: string, text: string, waiting: boolean) {
  const body = signed(user, waiting ? `This reply waits for an admin's approval before it is sent:\n${text}` : text);
  return !!(await addCommentToCase(user, id, { body, isInternal: waiting }).catch(() => null));
}
