import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { answersToSend, missingFields, shownAnswers, solveNote, timeWords } from "@/components/internal-tickets/raise-form";
import { recordLabel } from "@/components/internal-tickets/raise-ticket-button";
import { aboutLabel, openFirst, RecordTicketRow } from "@/components/internal-tickets/record-tickets-tab";
import { isTicketMessageOnScreen } from "@/components/internal-tickets/ticket-alert";
import { questionSchema, type TicketQuestion } from "@/lib/internal-tickets/category";
import type { RaiseCategory, TicketListItem } from "@/lib/internal-tickets/types";

// Raising an internal ticket, and a record's own tickets: the rules apart from the screen.

const question = (id: string, more: Partial<TicketQuestion> = {}) => questionSchema.parse({ id, label: id, type: "TEXT", ...more });
const category = (more: Partial<RaiseCategory> = {}): RaiseCategory => ({
  id: "c1", name: "Refunds", description: null, visibility: "PEOPLE", questions: [], raiserChooses: false, needsApproval: false,
  solveMinutes: { LOW: 960, NORMAL: 480, HIGH: 240, URGENT: null }, workingHours: true, ...more,
});
const ticket = (more: Partial<TicketListItem> = {}): TicketListItem => ({
  id: "t1", number: 12, code: "IT-12", subject: "Refund the fee", status: "OPEN", priority: "NORMAL", category: { id: "c1", name: "Refunds" }, visibility: "PEOPLE",
  raiser: null, raisedFor: null, handler: null, team: null, link: null, solveDueAt: null, late: false, reopenCount: 0, unread: false, handling: false,
  createdAt: "2026-12-28T10:00:00.000Z", lastActivityAt: "2026-12-28T10:00:00.000Z", resolvedAt: null, closedAt: null, ...more,
});

describe("the answers in the Raise ticket window", () => {
  const questions = [question("name"), question("mode", { type: "CHOICE", options: ["Online", "Bank"] }), question("urgent", { type: "YES_NO" }), question("bill", { type: "FILE" })];

  it("start with what the record says, until something is typed, also when that is nothing", () => {
    expect(shownAnswers(questions, { name: "Asha Verma", mode: "Online" }, undefined)).toEqual({ name: "Asha Verma", mode: "Online", urgent: null, bill: null });
    expect(shownAnswers(questions, { name: "Asha Verma" }, { name: "" }).name).toBe("");
    expect(shownAnswers(questions, { mode: "Cheque" }, undefined).mode).toBeNull();
  });

  it("are sent without the empty ones; no and 0 are answers", () => {
    expect(answersToSend({ name: "  ", mode: null, urgent: false, amount: 0, bill: [], proof: ["f1"] })).toEqual({ urgent: false, amount: 0, proof: ["f1"] });
  });
});

describe("what is still missing", () => {
  const input = { category: category(), subject: "Refund", answers: {}, messageEmpty: false, messageFiles: 0 };

  it("a category, a subject and the needed answers, by the server's names", () => {
    expect(missingFields(input)).toEqual({});
    expect(Object.keys(missingFields({ ...input, category: null, subject: " " }))).toEqual(["categoryId", "subject"]);
    const questions = [question("name", { required: true }), question("bill", { type: "FILE", required: true }), question("note")];
    expect(missingFields({ ...input, category: category({ questions }), answers: { bill: [] } })).toEqual({ "answers.name": "This is needed.", "answers.bill": "Attach a file." });
    expect(missingFields({ ...input, category: category({ questions }), answers: { name: "Asha", bill: ["f1"] } })).toEqual({});
  });

  it("a message, or a file, when the category asks nothing itself", () => {
    expect(missingFields({ ...input, messageEmpty: true })).toEqual({ body: "Write what you need." });
    expect(missingFields({ ...input, messageEmpty: true, messageFiles: 1 })).toEqual({});
    expect(missingFields({ ...input, messageEmpty: true, category: category({ questions: [question("note")] }) })).toEqual({});
  });
});

describe("the normal time beside the priority", () => {
  it("is said in words, working hours as hours", () => {
    expect([timeWords(480, true), timeWords(60, true), timeWords(90, false), timeWords(30, true), timeWords(4320, false), timeWords(4320, true)])
      .toEqual(["8 working hours", "1 working hour", "1 hour 30 minutes", "30 working minutes", "3 days", "72 working hours"]);
  });
  it("is left out without a deadline", () => {
    expect(solveNote(category(), "NORMAL")).toBe("Usually solved within 8 working hours");
    expect(solveNote(category(), "URGENT")).toBeNull();
    expect(solveNote(null, "NORMAL")).toBeNull();
  });
});

describe("a record's tickets", () => {
  it("open ones first, then the newest activity", () => {
    const at = (day: number) => `2026-12-${day}T10:00:00.000Z`;
    const list = [ticket({ id: "closed", status: "CLOSED", lastActivityAt: at(28) }), ticket({ id: "old", lastActivityAt: at(20) }), ticket({ id: "resolved", status: "RESOLVED", lastActivityAt: at(25) }), ticket({ id: "cancelled", status: "CANCELLED", lastActivityAt: at(29) })];
    expect(openFirst(list).map((row) => row.id)).toEqual(["resolved", "old", "cancelled", "closed"]);
  });

  it("on a lead, says which other record a ticket is about, and no name when that is closed", () => {
    const link = (type: "LEAD" | "OPPORTUNITY" | "APPLICATION" | "CASE", label: string | null, canOpen = true) => aboutLabel({ link: { type, id: "x", label, canOpen } }, "LEAD");
    expect(link("LEAD", "Asha Verma")).toBeNull();
    expect(link("OPPORTUNITY", "MBA 2027")).toBe("Opportunity: MBA 2027");
    expect(link("OPPORTUNITY", null, false)).toBe("About an opportunity you can't open");
    expect(link("CASE", null)).toBe("About a case");
    expect(aboutLabel({ link: null }, "LEAD")).toBeNull();
  });

  it("a row says it is unread, who has it and that it is late, in words", () => {
    const draw = (row: TicketListItem) => renderToStaticMarkup(createElement(RecordTicketRow, { ticket: row, recordType: "LEAD", onOpen: () => undefined }));
    const html = draw(ticket({ unread: true, late: true, solveDueAt: "2026-12-28T12:00:00.000Z" }));
    for (const words of ["IT-12", "Refund the fee", "Unread", "Nobody yet", "Late", "Open"]) expect(html).toContain(words);
    const closed = draw(ticket({ status: "CLOSED", handler: { id: "u1", name: "Ravi Rao" } }));
    expect(closed).toContain("Ravi Rao");
    expect(closed).not.toMatch(/Unread|Late|Nobody yet/);
  });

  it("the linked record's name on the chip, and plain words when it is hidden", () => {
    expect([recordLabel("LEAD", { name: "Asha Verma" }), recordLabel("LEAD", { name: null }), recordLabel("OPPORTUNITY", { title: "MBA 2027" }), recordLabel("APPLICATION", null), recordLabel("CASE", { caseNumber: 7, subject: "Portal" })])
      .toEqual(["Asha Verma", "This lead", "MBA 2027", "This application", "#7 Portal"]);
  });
});

describe("a ticket's alert while it is on screen", () => {
  afterEach(() => vi.unstubAllGlobals());
  const seen = (address: string, data: unknown, visibilityState = "visible") => {
    vi.stubGlobal("document", { visibilityState });
    const url = new URL(address, "https://crm.example.com");
    vi.stubGlobal("window", { location: { pathname: url.pathname, search: url.search } });
    return isTicketMessageOnScreen(data);
  };
  const message = { type: "INTERNAL_TICKET_MESSAGE", ticketId: "t1" };

  it("no pop-up for a new message of the open ticket, on its page or in its window", () => {
    expect(seen("/dashboard/internal-tickets/t1", message)).toBe(true);
    expect(seen("/dashboard/leads/l1?tab=tickets&ticket=t1", message)).toBe(true);
  });
  it("still one for another ticket, another alert, or a tab in the background", () => {
    expect(seen("/dashboard/internal-tickets/t2", message)).toBe(false);
    expect(seen("/dashboard/internal-tickets/t1", { ...message, type: "INTERNAL_TICKET_RESOLVED" })).toBe(false);
    expect(seen("/dashboard/internal-tickets/t1", message, "hidden")).toBe(false);
    expect(seen("/dashboard/internal-tickets/t1", { type: "LEAD_ASSIGNED", ticketId: "t1" })).toBe(false);
  });
});
