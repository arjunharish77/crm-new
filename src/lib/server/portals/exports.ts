import { query } from "@/lib/db/query";
import type { PortalUser } from "./access";
import { filesOf } from "./files";
import { answerNames, listSubmissions, sectionsFor } from "./staff";
import type { SubmissionRow } from "./submission-row";

// The file of a portal's submissions (src/lib/server/table-exports.ts): the rows of the screen, and one column for each
// question. Whose rows and which answers somebody gets is decided by the functions the screen uses.

const STATUS = { IN_PROGRESS: "Being filled in", WAITING_CONFIRM: "Waits for the person", WAITING_PAYMENT: "Waits for a payment", SUBMITTED: "Sent in", REOPENED: "Opened again", WITHDRAWN: "Withdrawn", CLOSED: "Closed" } as const;
const PART = 500;

export async function submissionRows(user: PortalUser, params: URLSearchParams, most: number, chosen: Set<string> | null) {
  const { submissions } = await listSubmissions(user, params, most, chosen ? [...chosen] : undefined), columns = new Set<string>(), answers = new Map<string, Record<string, string | null>>();
  for (let at = 0; at < submissions.length; at += PART) {
    const ids = submissions.slice(at, at + PART).map((row) => row.id);
    const [rows, files] = await Promise.all([query<Pick<SubmissionRow, "id" | "form" | "answers">>(`select id, form, answers from "PortalSubmission" where "tenantId" = $1 and id = any($2::text[])`, [user.tenantId, ids]), filesOf(user.tenantId!, ids)]);
    const names = await answerNames(user.tenantId!, rows);
    for (const row of rows) {
      const told: Record<string, string | null> = {};
      for (const field of sectionsFor(user, row, names, files.filter((file) => file.submissionId === row.id)).flatMap((section) => section.fields)) {
        // Two questions with the same words get one column each.
        const name = field.label in told ? `${field.label} (${field.key})` : field.label;
        columns.add(name); told[name] = field.isHidden ? null : field.text;
      }
      answers.set(row.id, told);
    }
  }
  return submissions.map((row) => {
    const told = answers.get(row.id) ?? {};
    return {
      Number: row.number, Portal: row.portalName, About: row.title, Name: row.person.name, Email: row.person.email, Phone: row.person.phone, State: STATUS[row.status], Stage: row.stage, "Filled in %": row.progress, "Lead owner": row.ownerName, Partner: row.partnerName,
      "Files to look at": row.newFiles, "Questions to answer": row.questions, "Started on": row.createdAt, "Sent in on": row.submittedAt, "Last change": row.updatedAt, ...Object.fromEntries([...columns].map((name) => [`Answer: ${name}`, told[name] ?? null])),
    };
  });
}
