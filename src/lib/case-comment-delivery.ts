// What happened to a case comment that isn't an internal note. Typing a comment only saves it on the case; the
// CRM sends one itself only for a ready-made reply (a macro) with a channel, or an AI app's confirmed email.
// Neither is written on the comment, so it is worked out from what was sent at that moment.

export type CommentDelivery =
  | "RECEIVED" // the requester wrote it
  | "SENT" | "WAITING" | "SEND_FAILED" // a macro's message
  | "WAITING_APPROVAL" | "APPROVED" | "REFUSED" // a macro whose message an admin approves first
  | "EMAILED" // the author emailed the lead in the same moment
  | "ON_PORTAL" // the case is a question from a portal: the person reads the answer there
  | "NOT_SENT";

export const COMMENT_DELIVERY_LABELS: Record<CommentDelivery, string> = {
  RECEIVED: "From the requester",
  SENT: "Sent",
  WAITING: "Waiting to be sent",
  SEND_FAILED: "Couldn't be sent",
  WAITING_APPROVAL: "Waiting for approval, not sent yet",
  APPROVED: "Approved for sending",
  REFUSED: "Sending refused, not sent",
  EMAILED: "Email sent to the lead",
  ON_PORTAL: "On the portal",
  NOT_SENT: "Saved, not sent",
};

type Comment = { id: string; authorId: string | null; isInternal: boolean; createdAt: string | Date };
type Event = { by: string | null; status: string; createdAt: string | Date };
export type CommentEvents = {
  /** Comments made from a message that came in. */
  received: string[];
  /** Messages macros made for this case, and requests to approve one. */
  macroMessages: Event[];
  approvals: Event[];
  /** One-to-one emails to the case's lead. */
  leadEmails: Event[];
  /** When the person asked on a portal; what isn't an internal note is shown to them there from then on. */
  askedOnPortalAt?: string | Date | null;
};

const time = (value: string | Date) => new Date(value).getTime();
// A macro saves the comment, then makes its message; an AI app's email goes first, then the comment.
const SAME_MOMENT_MS = 60_000;

const MESSAGE: Record<string, CommentDelivery> = { SENT: "SENT", QUEUED: "WAITING", SENDING: "WAITING", UNKNOWN_ACCEPTANCE: "WAITING" };
const APPROVAL: Record<string, CommentDelivery> = { PENDING: "WAITING_APPROVAL", REJECTED: "REFUSED" };

export function commentDeliveries(comments: Comment[], events: CommentEvents): Map<string, CommentDelivery> {
  const outside = comments.filter((comment) => !comment.isInternal);
  const result = new Map<string, CommentDelivery>(outside.map((comment) => [comment.id, events.received.includes(comment.id) ? "RECEIVED" : "NOT_SENT"]));
  // Each message belongs to the last comment its author made before it.
  const belongTo = (list: Event[], delivery: (event: Event) => CommentDelivery) => {
    for (const event of list) {
      const own = outside.filter((comment) => comment.authorId === event.by && result.get(comment.id) !== "RECEIVED" && time(comment.createdAt) <= time(event.createdAt) && time(event.createdAt) - time(comment.createdAt) < SAME_MOMENT_MS);
      const last = own.sort((a, b) => time(b.createdAt) - time(a.createdAt))[0];
      if (last) result.set(last.id, delivery(event));
    }
  };
  belongTo(events.macroMessages, (event) => MESSAGE[event.status] ?? "SEND_FAILED");
  belongTo(events.approvals, (event) => APPROVAL[event.status] ?? "APPROVED");
  for (const event of events.leadEmails) {
    const next = outside
      .filter((comment) => event.by && comment.authorId === event.by && time(comment.createdAt) >= time(event.createdAt) && time(comment.createdAt) - time(event.createdAt) < SAME_MOMENT_MS)
      .sort((a, b) => time(a.createdAt) - time(b.createdAt))[0];
    if (next && result.get(next.id) === "NOT_SENT") result.set(next.id, event.status in MESSAGE ? "EMAILED" : "SEND_FAILED");
  }
  // The same second counts: the case and its first question are saved together.
  if (events.askedOnPortalAt) for (const comment of outside) if (comment.authorId && result.get(comment.id) === "NOT_SENT" && time(comment.createdAt) >= time(events.askedOnPortalAt) - 1000) result.set(comment.id, "ON_PORTAL");
  return result;
}
