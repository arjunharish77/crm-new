import { query, type Queryable } from "@/lib/db/query";
import type { TicketQuestion } from "@/lib/internal-tickets/category";
import type { TicketUser } from "@/lib/server/internal-tickets/access";
import { TicketError } from "@/lib/server/internal-tickets/errors";
import { maskCustomFieldsForUser, maskFieldsForUser } from "@/lib/server/field-permissions";
import { hideContactsInValue, restoreContactsInText } from "@/lib/server/record-privacy";

// The answers to a category's own questions. Files are uploaded first and named by id here.

export type CheckedAnswers = { answers: Record<string, string | number | boolean>; files: Array<{ questionId: string; fileIds: string[] }> };

const isDay = (value: string) => { if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false; const day = new Date(`${value}T00:00:00Z`); return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value; };

export function checkAnswers(questions: readonly TicketQuestion[], given: unknown): CheckedAnswers {
  const input = given && typeof given === "object" && !Array.isArray(given) ? (given as Record<string, unknown>) : {};
  const errors: Record<string, string> = {};
  const answers: CheckedAnswers["answers"] = {};
  const files: CheckedAnswers["files"] = [];
  for (const question of questions) {
    const value = input[question.id];
    const wrong = (message: string) => { errors[`answers.${question.id}`] = message; };
    if (question.type === "FILE") {
      const ids = Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === "string" && !!id))] : [];
      if (question.required && !ids.length) wrong("Attach a file.");
      else if (ids.length > 10) wrong("Attach up to 10 files.");
      else if (ids.length) files.push({ questionId: question.id, fileIds: ids });
      continue;
    }
    const blank = value === undefined || value === null || (typeof value === "string" && !value.trim());
    if (blank) { if (question.required) wrong("This is needed."); continue; }
    if (question.type === "YES_NO") { if (typeof value === "boolean") answers[question.id] = value; else wrong("Choose yes or no."); }
    else if (question.type === "NUMBER") { const number = typeof value === "number" ? value : Number(String(value).replace(/,/g, "")); if (Number.isFinite(number) && Math.abs(number) < 1e15) answers[question.id] = number; else wrong("Enter a number."); }
    else if (question.type === "DATE") { if (typeof value === "string" && isDay(value)) answers[question.id] = value; else wrong("Choose a date."); }
    else if (question.type === "CHOICE") { const option = question.options.find((entry) => entry === value); if (option) answers[question.id] = option; else wrong("Choose one of the options."); }
    else { const text = String(value).trim(); if (text.length <= 2000) answers[question.id] = text; else wrong("Keep it under 2,000 characters."); }
  }
  if (Object.keys(errors).length) throw new TicketError("Answer the marked questions.", 400, errors);
  return { answers, files };
}

/** Whether this person's role hides the lead detail a question starts from. */
export function answerHidden(user: TicketUser, question: Pick<TicketQuestion, "leadField">): boolean {
  if (!question.leadField) return false;
  const marker = "x";
  const standard = maskFieldsForUser(user as any, "leads", { [question.leadField]: marker });
  const own = maskCustomFieldsForUser(user as any, "leads", { customFields: { [question.leadField]: marker }, customFieldLabels: {} });
  return standard[question.leadField] !== marker || own.customFields?.[question.leadField] !== marker;
}

type Written = { subject: string; questions: readonly TicketQuestion[]; answers: Record<string, unknown> };
/**
 * A ticket sent again by somebody who doesn't see all of it: what is hidden from them stays as it was, and a
 * "[number hidden]" they left standing becomes the number again. `whole`: they saw, and so wrote, everything.
 */
export function withHiddenKept(user: TicketUser, before: Written, given: Written): Written & { kept: Record<string, unknown>; whole: boolean } {
  let whole = true;
  const answers = { ...given.answers };
  const kept: Record<string, unknown> = {};
  const questions = given.questions.filter((question) => {
    const stored = before.answers[question.id];
    if (question.type === "FILE") return true;
    if (answerHidden(user, question)) {
      delete answers[question.id];
      if (stored !== undefined) { kept[question.id] = stored; whole = false; }
      return false;
    }
    const value = answers[question.id];
    if (stored === undefined || value === undefined || value === null) return true;
    const shown = hideContactsInValue(user as any, stored);
    if (shown !== stored && String(value) === String(shown)) answers[question.id] = stored;
    else if (typeof stored === "string" && typeof value === "string") answers[question.id] = restoreContactsInText(user as any, stored, value);
    if (answers[question.id] !== value) whole = false;
    return true;
  });
  const subject = restoreContactsInText(user as any, before.subject, given.subject);
  return { subject, questions, answers, kept, whole: whole && subject === given.subject };
}

/** Files this person uploaded that aren't in any ticket yet become part of this one. Anybody else's id is refused. */
export async function claimFiles(client: Queryable, input: { tenantId: string; userId: string; ticketId: string; fileIds: readonly string[]; messageId?: string | null; questionId?: string | null }) {
  const ids = [...new Set(input.fileIds)];
  if (!ids.length) return;
  const rows = await query<{ id: string; fileObjectId: string }>(
    `update "InternalTicketFile" set "ticketId" = $3, "messageId" = $4, "questionId" = $5 where "tenantId" = $1 and "uploadedBy" = $2 and "ticketId" is null and id = any($6::text[]) returning id, "fileObjectId"`,
    [input.tenantId, input.userId, input.ticketId, input.messageId ?? null, input.questionId ?? null, ids], client);
  if (rows.length !== ids.length) throw new TicketError("One of the files is no longer there. Attach it again.");
  await query(`update "FileObject" set "entityId" = $2, "updatedAt" = now() where "tenantId" = $1 and id = any($3::text[]) returning id`, [input.tenantId, input.ticketId, rows.map((row) => row.fileObjectId)], client);
}

/** Up to ten file ids from a request. */
export function fileIdsOf(value: unknown): string[] {
  const ids = Array.isArray(value) ? [...new Set(value.filter((id): id is string => typeof id === "string" && !!id && id.length <= 100))] : [];
  if (ids.length > 10) throw new TicketError("Attach up to 10 files to one message.");
  return ids;
}
