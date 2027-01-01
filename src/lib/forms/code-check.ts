import { PROOF_WAYS, type ProofWay } from "@/lib/booking/settings";
import { formFieldTarget } from "@/lib/forms/form-answers";
import { formFieldKind, type FormFieldLike, type FormLayout } from "@/lib/forms/form-schema";

// The code a visitor proves their email address or phone number with, as a setting of a form: config.codeCheck. Off (the
// default, also when nothing is stored) still asks by itself while a flood of entries comes in (lib/server/entry-flood.ts).
// Shared by the builder and the server.

export type CodeMode = "OFF" | "ALWAYS";
/** `ways` empty: nobody chose, so email when the form asks for one, else whatever works for its phone question. */
export type CodeCheck = { mode: CodeMode; ways: ProofWay[] };
export function readCodeCheck(value: unknown): CodeCheck {
  const raw = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return { mode: raw.mode === "ALWAYS" ? "ALWAYS" : "OFF", ways: Array.isArray(raw.ways) ? PROOF_WAYS.filter((way) => (raw.ways as unknown[]).includes(way)) : [] };
}

export type ReadyWays = Record<ProofWay, boolean>;
export type CodeQuestions = { email: FormFieldLike | null; phone: FormFieldLike | null };

const conditional = (item: { logic?: { fieldId?: string } | null } | undefined) => !!item?.logic?.fieldId;
/**
 * The questions a code can prove: the ones that fill the lead's own email and phone. Only a question everybody sees: one
 * that shows for some answers could be hidden by whoever doesn't want to be asked.
 */
export function codeQuestions(layout: FormLayout): CodeQuestions {
  const fields = Array.isArray(layout.fields) ? layout.fields.filter((field) => field && typeof field.id === "string") : [];
  const tabs = layout.tabs?.length ? layout.tabs : [{ id: "tab_1" }], sections = layout.sections?.length ? layout.sections : [];
  const always = (field: FormFieldLike) => {
    const tabId = field.tabId || tabs[0]?.id, section = field.sectionId ? sections.find((item) => item.id === field.sectionId) : sections.find((item) => item.tabId === tabId);
    return !conditional(field) && !conditional(section) && !conditional(tabs.find((tab) => tab.id === tabId)) && !field.opportunityTypeId && !["hidden", "readonly", "file"].includes(formFieldKind(field));
  };
  const asks = (key: string) => fields.find((field) => { const target = formFieldTarget(field); return target?.module === "lead" && target.key.toLowerCase() === key && always(field); }) ?? null;
  return { email: asks("email"), phone: asks("phone") };
}

/** The ways that work for this form now: it has the question and the workspace has the channel. */
export const possibleWays = (questions: { email: unknown; phone: unknown }, ready: ReadyWays): ProofWay[] => PROOF_WAYS.filter((way) => ready[way] && (way === "EMAIL" ? !!questions.email : !!questions.phone));
/** The ways a visitor is offered: the chosen ones that work, else email, else any that works. Empty: this form can't ask for a code. */
export function offeredWays(check: CodeCheck, possible: ProofWay[]): ProofWay[] {
  const chosen = check.ways.filter((way) => possible.includes(way));
  return chosen.length ? chosen : possible.includes("EMAIL") ? ["EMAIL"] : possible;
}

/** Why "Always" can't be saved, in words for the person who edits the form; null when it can. */
export function codeCheckProblem(layout: FormLayout, config: Record<string, unknown>, ready: ReadyWays): string | null {
  const check = readCodeCheck(config.codeCheck);
  if (check.mode !== "ALWAYS") return null;
  const questions = codeQuestions(layout);
  if (!questions.email && !questions.phone) return "This form can't ask for a code: it has no email or phone question that everybody sees. Add one that saves to the lead's email or phone, or set the code to Off.";
  const possible = possibleWays(questions, ready);
  if (!possible.length) return "This form can't ask for a code: it only has a phone question, and this workspace can't send codes by SMS or WhatsApp yet. Add an email question, or set the code to Off.";
  if (check.ways.length && !check.ways.some((way) => possible.includes(way))) return "None of the ways you chose to send the code works for this form. Choose another way, or set the code to Off.";
  return null;
}

/** How many entries a form takes in an hour, from everybody together: config.hourlyLimit. */
export const HOURLY_LIMIT = { start: 2000, most: 10_000 } as const;
export function readHourlyLimit(value: unknown): number {
  const wanted = Math.trunc(Number(value));
  return value === null || value === "" || !Number.isFinite(wanted) || wanted < 1 ? HOURLY_LIMIT.start : Math.min(wanted, HOURLY_LIMIT.most);
}
export function hourlyLimitProblem(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= HOURLY_LIMIT.most ? null : `The most entries an hour must be a whole number from 1 to ${HOURLY_LIMIT.most.toLocaleString("en-US")}.`;
}
