import { describe, expect, it } from "vitest";
import { NO_TICKET_FILTERS, parseTicketListUrl, ticketListNarrowed, ticketListRequest, ticketListSearch } from "@/lib/internal-tickets/list-url";
import { ticketFilters } from "@/lib/server/internal-tickets/filters";
import { tableExportRequest, tableNeedsLeadExport } from "@/lib/table-export-keys";

const read = (address: string) => ticketFilters(new URLSearchParams(address));

describe("the list's filters from a request", () => {
  it("is every ticket without any", () => {
    expect(read("")).toEqual({
      tab: undefined, state: null, status: null, categoryId: null, handlerId: null, raiserId: null, priority: null, q: null, late: false, unread: false, from: null, to: null,
      leadId: null, opportunityId: null, applicationId: null, caseId: null, answers: null, sort: null, page: undefined, limit: undefined,
    });
  });
  it("reads each one", () => {
    expect(read("tab=assigned&state=open&categoryId=c1&handlerId=me&raiserId=u1&priority=HIGH&q=+receipt+&late=1&unread=1&from=2026-12-01&to=2026-12-29&leadId=l1&page=3&limit=50")).toMatchObject({
      tab: "assigned", state: "open", categoryId: "c1", handlerId: "me", raiserId: "u1", priority: "HIGH", q: "receipt", late: true, unread: true, from: "2026-12-01", to: "2026-12-29", leadId: "l1", page: 3, limit: 50,
    });
  });
  it("ignores what it doesn't know, but keeps an unknown status so that it finds nothing", () => {
    expect(read("tab=secret&state=half&late=yes&page=x")).toMatchObject({ tab: undefined, state: null, late: false, page: undefined });
    expect(read("status=NOPE").status).toBe("NOPE");
  });
  it("sorts downwards unless it is asked the other way round", () => {
    expect(read("sort=createdAt").sort).toEqual({ id: "createdAt", desc: true });
    expect(read("sort=createdAt&dir=asc").sort).toEqual({ id: "createdAt", desc: false });
  });
  it("takes answers by question, without the empty ones", () => expect(read("categoryId=c1&answer.q1=Bonafide&answer.q2=+").answers).toEqual({ q1: "Bonafide" }));
  it("cuts a very long search", () => expect(read(`q=${"a".repeat(500)}`).q).toHaveLength(200));
});

describe("the page's address", () => {
  const start = { tab: null, ...NO_TICKET_FILTERS, sort: null, page: 0, size: 25 };
  it("shows open tickets without anything in it", () => {
    expect(parseTicketListUrl("")).toEqual(start);
    expect(ticketListNarrowed(parseTicketListUrl("?tab=team&page=2&sort=number"))).toBe(false);
    for (const search of ["show=all", "late=1", "q=fee", "categoryId=c1&answer.q1=x"]) expect(ticketListNarrowed(parseTicketListUrl(search)), search).toBe(true);
  });
  it("reads what a report or a request puts in it", () => {
    expect(parseTicketListUrl("?tab=all&show=RESOLVED,CLOSED&handlerId=none&from=2026-12-01&to=2026-12-29&late=1")).toEqual({ ...start, tab: "all", show: "RESOLVED,CLOSED", handlerId: "none", from: "2026-12-01", to: "2026-12-29", late: true });
    expect([parseTicketListUrl("status=OPEN,NOPE").show, parseTicketListUrl("state=closed").show, parseTicketListUrl("show=all&status=OPEN").show]).toEqual(["OPEN", "closed", "all"]);
  });
  it("falls back to the start for anything it doesn't know", () => {
    expect(parseTicketListUrl("tab=secret&show=NOPE&priority=SOON&from=1/12/2026&late=yes&sort=subject&page=-3&size=7&answer.q1=+")).toEqual(start);
    expect(parseTicketListUrl("page=1.5").page).toBe(0);
  });
  it("comes back the same after it is written", () => {
    const state = { ...start, tab: "assigned" as const, show: "closed", q: "fee receipt", categoryId: "c1", raiserId: "me", priority: "HIGH", unread: true, answers: { q1: "Bonafide & more" }, sort: { id: "solveDueAt", desc: true }, page: 2, size: 50 };
    expect(parseTicketListUrl(ticketListSearch("", state))).toEqual(state);
    expect(ticketListSearch("?tab=team", start)).toBe("");
  });
  it("goes back to page 1 on any change but the page itself, and keeps the rest of the address", () => {
    expect(ticketListSearch("?tab=team&page=4&raise=1", { late: true })).toBe("?tab=team&raise=1&late=1");
    expect(ticketListSearch("?tab=team&late=1", { page: 3 })).toBe("?tab=team&late=1&page=4");
    expect(ticketListSearch("?state=closed&page=2", { q: " fee " })).toBe("?show=closed&q=fee");
  });
  it("drops the answers with their category", () => {
    const before = "?categoryId=c1&answer.q1=Bonafide";
    expect(parseTicketListUrl(ticketListSearch(before, { categoryId: "c2" })).answers).toEqual({});
    expect(parseTicketListUrl(ticketListSearch(before, { categoryId: "c1", late: true })).answers).toEqual({ q1: "Bonafide" });
  });
  it("asks the server for the same", () => {
    const request = (search: string) => Object.fromEntries(ticketListRequest(parseTicketListUrl(search), "team"));
    expect(request("")).toEqual({ tab: "team", state: "open", page: "1", limit: "25" });
    expect(request("?show=all&page=3&size=50&sort=-number&late=1")).toEqual({ tab: "team", page: "3", limit: "50", sort: "number", dir: "desc", late: "1" });
    expect(request("?show=RESOLVED,CLOSED&categoryId=c1&answer.q1=x&handlerId=me")).toEqual({ tab: "team", status: "RESOLVED,CLOSED", page: "1", limit: "25", categoryId: "c1", "answer.q1": "x", handlerId: "me" });
    expect(request("?answer.q1=x")).not.toHaveProperty("answer.q1");
  });
});

describe("exporting the list", () => {
  it("takes the tab, status and answers along, not the page", () => {
    const { params, ...request } = tableExportRequest("INTERNAL_TICKETS", ticketListRequest(parseTicketListUrl("?show=OPEN&page=4&categoryId=c1&answer.q1=Bonafide&sort=number"), "team"));
    expect(request).toEqual({ reportKind: "TABLE", table: "INTERNAL_TICKETS" });
    expect(ticketFilters(new URLSearchParams(params as Record<string, string>))).toMatchObject({ tab: "team", status: "OPEN", categoryId: "c1", answers: { q1: "Bonafide" }, sort: { id: "number", desc: false }, page: undefined, limit: undefined });
  });
  it("holds no phone numbers or emails, so it doesn't need the leads' export permission", () => expect(tableNeedsLeadExport("INTERNAL_TICKETS")).toBe(false));
});
