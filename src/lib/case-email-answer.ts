import type { SendOutcome } from "@/components/communications/composer/types";

// Answering a case by email (27 Dec 2026). The same rules as an AI app's reply (server/mcp/cases.ts):
// only to the case's own lead, and only when nobody else wrote the case.

/** The requester's own subject, so their next email joins this case again (case-inbound-postgres.ts). */
export function answerSubject({ subject, caseNumber }: { subject: string; caseNumber: number }) {
  const own = subject.replace(/\s+/g, " ").trim();
  // Not one the CRM would fill in, or that has something hidden in it.
  if (!own || own.length > 250 || /\{\{|\}\}| hidden\]/i.test(own)) return `Your case #${caseNumber}`;
  return /^re:/i.test(own) ? own : `Re: ${own}`;
}

/** The email goes to the lead's address, so it must be the one the question came from. */
export function answerBlockedReason(leadEmail: string | null | undefined, requesterEmail: string | null | undefined) {
  const [to, from] = [leadEmail, requesterEmail].map((value) => String(value ?? "").trim().toLowerCase());
  return to && from && to !== from ? "The question came from another email address than the lead's, so the answer can't go out from here." : null;
}

/** What the case keeps of it. Nothing when the email was blocked; an internal note while an admin must approve it. */
export function answerKept(outcome: SendOutcome, text: string): { body: string; isInternal: boolean } | null {
  if (outcome.status === "SUPPRESSED") return null;
  if (outcome.status === "PENDING_APPROVAL") return { body: `This reply waits for an admin's approval before it is sent:\n${text}`, isInternal: true };
  return { body: text, isInternal: false };
}
