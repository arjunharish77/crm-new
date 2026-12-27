import { describe, expect, it } from "vitest";
import { commentKind } from "@/lib/server/mcp/cases";

// What an AI app is told a comment is: "reply" was said of every comment that isn't an internal note.
describe("the comments of a case, as an AI app reads them", () => {
  const kind = (comment: Partial<Parameters<typeof commentKind>[0]>) => commentKind({ isInternal: false, authorId: "agent", delivery: null, ...comment });
  it("names a note, a customer's message, a typed comment and a real reply apart", () => {
    expect(kind({ isInternal: true })).toEqual({ kind: "internal note" });
    expect(kind({ authorId: null, delivery: "RECEIVED" })).toEqual({ kind: "from the customer" });
    expect(kind({ delivery: "NOT_SENT" })).toEqual({ kind: "comment", sending: "Saved, not sent" });
    expect(kind({ delivery: "EMAILED" })).toEqual({ kind: "reply to the customer", sending: "Email sent to the lead" });
    expect(kind({ delivery: "WAITING_APPROVAL" })).toEqual({ kind: "reply to the customer", sending: "Waiting for approval, not sent yet" });
    expect(kind({ authorId: null, delivery: "NOT_SENT" })).toEqual({ kind: "automatic", sending: "Saved, not sent" });
  });
});
