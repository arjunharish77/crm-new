import { offeredWays, possibleWays, type CodeCheck, type ReadyWays } from "@/lib/forms/code-check";
import type { PortalForm } from "./forms";
import type { PortalSettings } from "./settings";

// The code before an enquiry of a portal (settings.enquiry), as on the CRM's own forms (lib/forms/code-check.ts). Shared
// by the settings page, the builder's checks and the server.

export const enquiryCheck = (settings: Pick<PortalSettings, "enquiry">): CodeCheck => ({ mode: settings.enquiry?.code ?? "OFF", ways: settings.enquiry?.ways ?? [] });

/** The questions a code can prove: the ones that go to the lead's own email and phone, and that everybody sees. */
export function enquiryQuestions(form: Pick<PortalForm, "steps">): { email: string | null; phone: string | null } {
  const open = form.steps.filter((step) => !step.showIf).flatMap((step) => step.fields.filter((field) => !field.showIf)), asks = (to: string) => open.find((field) => field.mapTo === to)?.key ?? null;
  return { email: asks("lead.email"), phone: asks("lead.phone") };
}

/** Why "Always" can't be used with these forms, in words for whoever edits the portal; null when it can. */
export function enquiryCodeProblem(document: { forms: PortalForm[] }, check: CodeCheck, ready: ReadyWays): { message: string; formId: string } | null {
  if (check.mode !== "ALWAYS") return null;
  for (const form of document.forms.filter((entry) => entry.purpose === "ENQUIRY")) {
    const questions = enquiryQuestions(form), possible = possibleWays(questions, ready), stop = (why: string) => ({ formId: form.id, message: `The form "${form.name}" can't ask for a code: ${why}` });
    if (!questions.email && !questions.phone) return stop("it has no email or phone question that everybody sees and that goes to the lead. Add one, or set the code for enquiries to Off.");
    if (!possible.length) return stop("it only has a phone question, and this workspace can't send codes by SMS or WhatsApp yet. Add an email question, or set the code for enquiries to Off.");
    if (check.ways.length && !check.ways.some((way) => offeredWays(check, possible).includes(way))) return stop("none of the ways you chose to send it works there. Choose another way, or set the code for enquiries to Off.");
  }
  return null;
}
