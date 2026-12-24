import { describe, expect, it } from "vitest";
import { caseListRequest, caseListUrlSearch, parseCaseListUrl } from "@/components/cases/case-list-url";
import { newCaseQueueWarning, reassignWarning } from "@/components/cases/case-visibility";

describe("case list address", () => {
  it("round-trips filters, order and page", () => {
    const search = caseListUrlSearch("", { q: "visa", queue: "q1", sort: { id: "createdAt", desc: true }, page: 2, size: 50 });
    expect(parseCaseListUrl(search)).toMatchObject({ q: "visa", queue: "q1", sort: { id: "createdAt", desc: true }, page: 2, size: 50 });
    expect(caseListRequest(parseCaseListUrl(search))).toBe("/cases?page=3&limit=50&q=visa&queueId=q1&sort=createdAt&dir=desc");
  });

  it("goes back to page 1 when a filter changes, keeps other parameters and leaves defaults out", () => {
    expect(caseListUrlSearch("?page=4&tab=x", { status: "s1" })).toBe("?tab=x&status=s1");
    expect(caseListUrlSearch("?q=visa", { q: "" })).toBe("");
  });

  it("ignores unusable values", () => {
    expect(parseCaseListUrl("?page=-2&size=7&sort=password")).toMatchObject({ page: 0, size: 25, sort: null });
  });
});

describe("case visibility warnings", () => {
  const access = { admin: false, owner: true, queue: false, lead: false };

  it("warns someone who can open the case only as its owner before they give it away", () => {
    expect(reassignWarning(access, "u2", "u1", "Priya")).toContain("only Priya, its queue and admins can");
    expect(reassignWarning(access, "u1", "u1")).toBeNull();
    expect(reassignWarning({ ...access, lead: true }, "u2", "u1")).toBeNull();
    expect(reassignWarning({ ...access, queue: true }, "u2", "u1")).toBeNull();
    expect(reassignWarning({ ...access, admin: true }, "u2", "u1")).toBeNull();
  });

  it("warns when a new case goes to a queue the person isn't in", () => {
    expect(newCaseQueueWarning({ id: "q", name: "Visa", isMember: false }, false)).toContain("not in the Visa queue");
    expect(newCaseQueueWarning({ id: "q", name: "Visa", isMember: true }, false)).toBeNull();
    expect(newCaseQueueWarning({ id: "q", name: "Visa", isMember: false }, true)).toBeNull();
  });
});
