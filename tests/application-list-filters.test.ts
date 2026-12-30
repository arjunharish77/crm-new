import { describe, expect, it } from "vitest";
import { APPLICATION_SHOW, applicationListFilters } from "@/lib/application-list";

const read = (query: string) => applicationListFilters(new URLSearchParams(query), "user-1");

describe("the filters of the applications list", () => {
  it("show everything when nothing is chosen", () => {
    expect(read("")).toEqual({ leadId: null, opportunityId: null, stageName: null, programId: null, ownerId: null, fields: null });
    expect(read("show=all")).toEqual(read(""));
    expect(read("show=nonsense")).toEqual(read(""));
    expect(read("show=constructor")).toEqual(read(""));
  });
  it("chase documents only for applications that are still open", () => {
    expect(read("show=needed")).toMatchObject({ state: "OPEN", documents: "NEEDED" });
    expect(read("show=review")).toMatchObject({ state: "OPEN", documents: "TO_REVIEW" });
    expect(read("show=closed")).toMatchObject({ state: "CLOSED" });
    expect(APPLICATION_SHOW.map((item) => item.value)).toEqual(["all", "open", "needed", "review", "ready", "closed"]);
  });
  it("read the conditions on own fields, and nothing from something unreadable", () => {
    const groups = [{ logic: "AND", conditions: [{ field: "customFields.score", operator: "greater_than", value: 60 }] }];
    expect(read(`fields=${encodeURIComponent(JSON.stringify(groups))}`).fields).toEqual(groups);
    for (const raw of ["{", "5", `"x"`, JSON.stringify(["x".repeat(20_001)])]) expect(read(`fields=${encodeURIComponent(raw)}`).fields).toBeNull();
  });
  it("turn Mine into the person who asks, and keep No owner", () => {
    expect(read("owner=me").ownerId).toBe("user-1");
    expect(read("owner=none").ownerId).toBe("none");
    expect(read("owner=user-2&stage=Offer%20made&program=p").ownerId).toBe("user-2");
    expect(read("owner=user-2&stage=Offer%20made&program=p")).toMatchObject({ stageName: "Offer made", programId: "p" });
  });
});
