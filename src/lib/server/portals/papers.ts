import { conditionHolds, type PortalField } from "@/lib/portals/forms";
import type { SiteDocument } from "@/lib/portals/site-types";
import type { FileRow } from "./files";
import type { Requirement } from "./packs";
import { scannerReady } from "./scan";
import type { SiteContext } from "./site";
import type { SubmissionRow } from "./submission-row";

// The papers of a submission as one list: the form's file questions, and what the pack asks for besides them. The
// person's page and the check before sending in read the same list, so they never say different things.

export const aliveFile = (file: Pick<FileRow, "scanStatus" | "reviewStatus">) => file.scanStatus !== "INFECTED" && file.scanStatus !== "FAILED" && file.reviewStatus !== "REFUSED";
export type Paper = {
  /** The question's key, or "doc:<checklist item>". */
  key: string; name: string; description: string | null; required: boolean; state: SiteDocument["state"]; reason: string | null; files: FileRow[];
  /** The form's own question for it, and its step. */
  field: PortalField | null; stepId: string | null;
};
export function papersOf(row: Pick<SubmissionRow, "form" | "answers">, files: FileRow[], wanted: Requirement[]): Paper[] {
  const asked = new Set<string>();
  const fromForm = row.form.steps.filter((step) => conditionHolds(step.showIf, row.answers)).flatMap((step) => step.fields.filter((field) => field.type === "file" && conditionHolds(field.showIf, row.answers)).map((field): Paper => {
    const mine = files.filter((file) => file.fieldKey === field.key), paper = wanted.find((entry) => entry.fieldKey === field.key);
    if (paper) asked.add(paper.key);
    const refused = mine.find((file) => file.reviewStatus === "REFUSED" || !aliveFile(file)), good = mine.filter(aliveFile);
    const state: Paper["state"] = paper?.state === "ACCEPTED" || (good.length && good.every((file) => file.reviewStatus === "ACCEPTED")) ? "ACCEPTED" : paper?.state === "EXPIRED" ? "EXPIRED" : good.some((file) => file.scanStatus === "WAITING") ? "CHECKING" : good.length ? "SENT" : refused || paper?.state === "REFUSED" ? "REFUSED" : "MISSING";
    return { key: field.key, name: field.label, description: field.help ?? null, required: !!field.required || !!paper?.required, state, reason: state === "REFUSED" ? refused?.reviewReason ?? paper?.reason ?? null : null, files: mine, field, stepId: step.id };
  }));
  const fromPack = wanted.filter((paper) => !asked.has(paper.key)).map((paper): Paper => {
    const mine = files.filter((file) => file.fieldKey === `doc:${paper.key}`), waiting = mine.filter(aliveFile).some((file) => file.scanStatus === "WAITING"), sent = mine.some((file) => aliveFile(file) && file.reviewStatus === "NEW");
    const unsafe = !sent && mine.length > 0 && mine.every((file) => !aliveFile(file));
    const state: Paper["state"] = paper.state === "ACCEPTED" || paper.state === "EXPIRED" ? paper.state : waiting ? "CHECKING" : sent ? "SENT" : paper.state === "REFUSED" || unsafe ? "REFUSED" : paper.state;
    return { key: `doc:${paper.key}`, name: paper.name, description: paper.description, required: paper.required, state, reason: state === "REFUSED" ? paper.reason ?? mine.find((file) => file.reviewReason)?.reviewReason ?? null : null, files: mine, field: null, stepId: null };
  });
  return [...fromForm, ...fromPack];
}

/**
 * Whether required papers have to be there before it goes in: the portal's own setting (owner, 30 Dec 2026). While no
 * file can be uploaded at all it asks for nothing, or nobody could ever send anything in.
 */
export const papersFirst = (settings: SiteContext["settings"], isTest: boolean) => settings.pack.papersFirst && (isTest || scannerReady());
/** The required ones that aren't there and can be uploaded now. `open`: the steps that may be changed. */
export const missingPapers = (papers: Paper[], open: ReadonlySet<string>) => papers.filter((paper) => paper.required && !["SENT", "CHECKING", "ACCEPTED"].includes(paper.state) && (!paper.stepId || paper.state === "REFUSED" || open.has(paper.stepId)));
