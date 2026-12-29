import { describe, expect, it } from "vitest";
import { eventSentence, STATUS_LABELS, TICKET_STATUSES, ticketCode, ticketPath, type TicketEvent, type TicketEventName } from "@/lib/internal-tickets/types";

const WHO = "Asha Verma";
// Every event: a new one doesn't compile until it has its sentence here.
const EVENTS: Record<TicketEventName, Array<[Omit<TicketEvent, "event">, string]>> = {
  RAISED: [[{}, "Asha Verma raised this ticket"], [{ to: "Ravi" }, "Asha Verma raised this ticket for Ravi"]],
  SHARED_OUT: [[{ to: "Anil" }, "Assigned to Anil"]],
  NOBODY_FREE: [[{}, "Nobody was free, so it waits in the team's list"]],
  NO_ONE_WITH_SKILL: [[{ teamOnly: true }, "Nobody in the team has the skill set for this category, so everyone in it took turns"]],
  TAKEN: [[{}, "Asha Verma took this ticket"], [{ from: "Anil" }, "Asha Verma took it over from Anil"]],
  REASSIGNED: [[{ to: "Bina" }, "Asha Verma assigned it to Bina"], [{ from: "Anil", to: "Bina", reason: "On leave" }, "Asha Verma assigned it to Bina instead of Anil: On leave"]],
  PRIORITY: [[{ previous: "NORMAL", priority: "URGENT" }, "Asha Verma changed the priority from Normal to Urgent"]],
  WAITING: [[{}, "Asha Verma is waiting for an answer. The deadline is paused"]],
  CARRIED_ON: [[{}, "Asha Verma started the deadline again"]],
  ANSWERED: [[{}, "Asha Verma answered, so the deadline counts again"]],
  RESOLVED: [[{ reason: "Receipt corrected" }, "Asha Verma marked it resolved: Receipt corrected"]],
  CONFIRMED: [[{}, "Asha Verma confirmed it's solved. The ticket is closed"]],
  CLOSED_BY_ITSELF: [[{}, "Closed by itself, as nobody reopened it"]],
  REOPENED: [[{ reason: "Still wrong" }, "Asha Verma reopened it: Still wrong"]],
  CANCELLED: [[{}, "Asha Verma cancelled this ticket"], [{ reason: "Found it" }, "Asha Verma cancelled this ticket: Found it"]],
  APPROVAL_ASKED: [[{ names: ["Meera"] }, "Waiting for Meera to approve"], [{ names: ["Meera", "Hema", "Ravi"] }, "Waiting for Meera, Hema or Ravi to approve"], [{}, "Waiting for someone to approve"]],
  APPROVED: [[{}, "Asha Verma approved it"]],
  REJECTED: [[{ reason: "Which student?" }, "Asha Verma said no: Which student?"]],
  APPROVERS_CHANGED: [[{ names: ["Meera", "Hema"] }, "Asha Verma asked Meera or Hema to approve instead"]],
  SENT_AGAIN: [[{}, "Asha Verma changed it and sent it again"]],
  FOLLOWER_ADDED: [[{ names: ["Kiran"] }, "Asha Verma added Kiran as a follower"]],
  FOLLOWER_REMOVED: [[{ names: ["Kiran"] }, "Asha Verma took Kiran off the followers"]],
  HANDLER_LEFT: [[{ from: "Anil" }, "Anil no longer works here, so it was shared out again"], [{}, "The person handling it no longer works here, so it was shared out again"]],
  FIRST_REPLY_MISSED: [[{ teamOnly: true }, "The time for a first reply has passed"]],
  SOLVE_MISSED: [[{ teamOnly: true }, "The time to solve it has passed"]],
};

describe("the lines of a ticket's chat", () => {
  it.each(Object.entries(EVENTS).flatMap(([event, lines]) => lines.map(([details, sentence]) => ({ event: { event: event as TicketEventName, ...details }, sentence }))))("$sentence", ({ event, sentence }) => {
    expect(eventSentence(event, WHO)).toBe(sentence);
  });
  it("never shows a missing value or a stored code", () => {
    for (const [event, lines] of Object.entries(EVENTS)) for (const [details] of lines) expect(eventSentence({ event: event as TicketEventName, ...details }, WHO), event).not.toMatch(/undefined|null|\b[A-Z]{3,}\b|—/);
  });
});

describe("a ticket's number, address and status", () => {
  it("are written the same everywhere", () => {
    expect([ticketCode(1042), ticketPath("t1")]).toEqual(["IT-1042", "/dashboard/internal-tickets/t1"]);
    expect(TICKET_STATUSES.every((status) => !!STATUS_LABELS[status])).toBe(true);
  });
});
