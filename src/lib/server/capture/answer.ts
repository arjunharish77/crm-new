import { answerFor, type CaptureSettings } from "@/lib/capture/settings";
import { leftOutWarnings } from "@/lib/capture/left-out";
import type { LeftOut } from "@/lib/record-input";
import type { LeadCapture, OpportunityCapture } from "@/lib/server/capture/capture";

// What a sender is told about its push. A new record is answered as before, with `capture` added. For one that was
// there, the workspace chooses the words (Capture settings), and only a sender that may read records gets its fields:
// the right to create a lead isn't the right to look up who is one.

export type CaptureReply = { result: "CREATED" | "UPDATED" | "EXISTS"; message: string; matchedBy?: string; refused?: true };
type Body = Record<string, any> & { capture?: CaptureReply };
type Known = { result: string; record: Record<string, any> | null; id: string; matchedBy?: string | null; left?: LeftOut[] };

function reply(what: "Lead" | "Opportunity", known: Known, settings: CaptureSettings, connection: string | null): CaptureReply {
  if (known.result === "CREATED") return { result: "CREATED", message: `${what} created` };
  const answer = answerFor(settings, connection), by = known.matchedBy ? { matchedBy: known.matchedBy } : {};
  if (answer === "UPDATED") {
    if (known.result === "REOPENED") return { result: "UPDATED", message: `${what} reopened`, ...by };
    if (known.result === "UPDATED") return { result: "UPDATED", message: `${what} updated`, ...by };
    return { result: "EXISTS", message: `${what} already exists. Nothing was changed.`, ...by };
  }
  return { result: "EXISTS", message: `${what} already exists`, ...by, ...(answer === "EXISTS_ERROR" ? { refused: true as const } : {}) };
}

function body(what: "Lead" | "Opportunity", known: Known, settings: CaptureSettings, options: { connection: string | null; mayRead: boolean; extra?: Record<string, unknown> | null }): Body {
  const capture = reply(what, known, settings, options.connection);
  // Only about what this sender sent, so also for a lead that isn't theirs to open.
  const warnings = known.left?.length ? { warnings: leftOutWarnings(known.left) } : {};
  if (known.result === "CREATED") return { ...known.record, ...options.extra, ...warnings, capture };
  // Not theirs to open: that somebody has this person already, and nothing more.
  if (!known.record) return { ...warnings, capture };
  return { ...(options.mayRead ? known.record : { id: known.id }), ...options.extra, ...warnings, capture };
}

export const leadBody = (lead: LeadCapture, settings: CaptureSettings, options: Parameters<typeof body>[3]) => body("Lead", { result: lead.result, record: lead.lead, id: lead.leadId, matchedBy: lead.matchedBy, left: lead.left }, settings, options);
export const opportunityBody = (item: OpportunityCapture, settings: CaptureSettings, options: Parameters<typeof body>[3]) => body("Opportunity", { result: item.result, record: item.opportunity, id: item.opportunityId }, settings, options);

/** 201 when something was made, 200 for what was there, 409 where the workspace wants that as an error. Kept answers from before (without `capture`) were all new records. */
export function captureStatus(...bodies: Body[]): number {
  if (bodies.some((item) => !item.capture || item.capture.result === "CREATED")) return 201;
  return bodies.some((item) => item.capture!.refused) ? 409 : 200;
}
/** The answer itself. An error says its message where errors do. */
export function captureAnswer(item: Body): Body {
  const { capture, ...rest } = item;
  if (!capture) return item;
  const { refused, ...shown } = capture;
  return refused ? { message: shown.message, ...rest, capture: shown } : { ...rest, capture: shown };
}
