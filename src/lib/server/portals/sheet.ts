import { answerText } from "@/lib/portals/answer-words";
import { CHARGE_STATE_LABELS, formatMoney } from "@/lib/portals/payments";
import type { SiteCharge } from "@/lib/portals/site-types";
import { formatTenantDate, formatTenantDateTime, getTenantTimeZone } from "@/lib/server/date-format";
import { assertExportAllowed, sensitiveColumnsForExport } from "@/lib/server/exports";
import { checkRateLimit } from "@/lib/server/rate-limit";
import type { PortalUser } from "./access";
import { PortalError } from "./errors";
import { submissionDetail } from "./page";
import { chargesForSubmission } from "./payments/charges";
import type { Sheet, SheetRow } from "./sheet-pdf";
import type { AccountRow, SiteContext } from "./site";
import { answerNames, submissionForStaff } from "./staff";
import { addEvent, ownSubmission } from "./submission-row";
import { answersShown } from "./submissions";

// What is on the PDF of one application or request. For the person: what their own page shows. For staff: what the
// submission's window shows them, so a field hidden from them is hidden in the file too.

const PAPER_WORDS = { MISSING: "Not sent yet", CHECKING: "Being checked", SENT: "Sent", ACCEPTED: "Accepted", REFUSED: "To be sent again", EXPIRED: "Out of date" } as const;
const feeRows = (charges: SiteCharge[]): SheetRow[] => charges.map((charge) => ({ label: charge.name, text: `${formatMoney(charge.payableMinor, charge.currency)}, ${CHARGE_STATE_LABELS[charge.state].label.toLowerCase()}${charge.paidMinor > 0 && charge.paidMinor < charge.payableMinor ? `: ${formatMoney(charge.paidMinor, charge.currency)} paid` : ""}` }));
const day = async (tenantId: string, value: Date | string) => formatTenantDate(value, await getTenantTimeZone(tenantId));
async function notTooOften(key: string, limit: number) {
  if (!(await checkRateLimit({ key: `portal-sheet:${key}`, limit, windowSeconds: 600 })).allowed) throw new PortalError("That was a lot at once. Please wait a minute and try again.", 429);
}

export async function sheetForPerson(site: SiteContext, account: AccountRow, id: string): Promise<Sheet> {
  await notTooOften(account.staff?.id ?? account.id, account.staff ? 30 : 10);
  const detail = await submissionDetail(site, account, id), row = await ownSubmission(site, account, id), [names, charges] = await Promise.all([answerNames(site.tenantId, [row]), chargesForSubmission(null, site.tenantId, row.id)]);
  const date = (value: string) => day(site.tenantId, value), person = account.kind === "PERSON" ? account : null;
  return {
    heading: site.document.site.title, title: detail.title, number: detail.number, isTest: row.isTest, madeAt: await date(new Date().toISOString()),
    facts: [
      ...(person ? [{ label: "Name", text: person.name }, { label: "Email", text: person.email }, { label: "Phone", text: person.phone }] : []), { label: "Status", text: detail.status.label },
      detail.submittedAt ? { label: "Sent in on", text: await date(detail.submittedAt) } : { label: "Started on", text: await date(detail.createdAt) },
      ...(await Promise.all(detail.facts.map(async ({ label, kind, value }) => ({ label, text: kind === "DAY" ? await date(value) : kind === "TIME" ? formatTenantDateTime(value, await getTenantTimeZone(site.tenantId)) : kind === "YESNO" ? (value === "yes" ? "Yes" : "No") : value })))),
    ].filter((fact) => fact.text),
    // Files stand under Documents.
    sections: answersShown(row.form, row.answers).map((step) => ({ title: step.title, rows: step.fields.filter(({ field }) => field.type !== "file").map(({ field, value }) => ({ label: field.label, text: answerText(field, value, names) })) })),
    documents: detail.documents.map((paper) => ({ label: paper.name, text: [PAPER_WORDS[paper.state], paper.files.map((file) => file.fileName).join(", ")].filter(Boolean).join(": ") })),
    fees: feeRows(charges),
  };
}

export async function sheetForStaff(user: PortalUser, id: string): Promise<Sheet> {
  const data = await submissionForStaff(user, id), { submission: row, person } = data, tenantId = user.tenantId!, filters = { reportKind: "TABLE", table: "PORTAL_SUBMISSIONS" };
  // A file leaves the CRM: whoever may not export the list may not make this one either, and what an admin has to approve goes that way.
  try { await assertExportAllowed(user as never, "REPORTS", filters); } catch { throw new PortalError("You can't make files of submissions. Ask an admin for the right to export.", 403); }
  if ((await sensitiveColumnsForExport(tenantId, "REPORTS", filters)).length) throw new PortalError("In this workspace an admin approves files with these details. Choose the submission in the list and use Export.", 409);
  await notTooOften(user.id, 30);
  const hidden = "Hidden from you", date = (value: Date | string) => day(tenantId, value);
  const sheet: Sheet = {
    heading: row.portal.name, title: row.title || row.formName, number: row.number, isTest: row.isTest, madeAt: await date(new Date()),
    facts: [
      { label: "Name", text: person.name || hidden }, { label: "Email", text: person.email }, { label: "Phone", text: person.phone }, { label: "Status", text: row.stage ?? row.shownStatus.label },
      row.submittedAt ? { label: "Sent in on", text: await date(row.submittedAt) } : { label: "Started on", text: await date(row.createdAt) }, { label: "Lead owner", text: row.lead?.ownerName ?? null }, { label: "Partner", text: row.partnerName },
    ].filter((fact) => fact.text),
    sections: data.sections.map((step) => ({ title: step.title, rows: step.fields.filter((field) => field.type !== "file").map((field) => ({ label: field.label, text: field.isHidden ? hidden : field.text })) })),
    documents: [
      ...data.papers.map((paper) => ({ label: paper.name, text: PAPER_WORDS[paper.state as keyof typeof PAPER_WORDS] ?? paper.state })),
      ...data.files.map((file) => ({ label: file.label, text: file.fileName })),
    ],
    fees: feeRows(data.charges),
  };
  await addEvent(undefined, { id: row.id, tenantId }, "PDF_MADE", { kind: "STAFF", id: user.id, name: user.name ?? null }, false);
  return sheet;
}
