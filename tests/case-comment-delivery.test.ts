import { describe, expect, it } from "vitest";
import { commentDeliveries, type CommentEvents } from "@/lib/case-comment-delivery";

const at = (seconds: number) => new Date(Date.UTC(2026, 11, 27, 9, 0, seconds)).toISOString();
const comment = (id: string, seconds: number, over: object = {}) => ({ id, authorId: "agent", isInternal: false, createdAt: at(seconds), ...over });
const none: CommentEvents = { received: [], macroMessages: [], approvals: [], leadEmails: [] };
const told = (comments: ReturnType<typeof comment>[], events: Partial<CommentEvents> = {}) => Object.fromEntries(commentDeliveries(comments, { ...none, ...events }));

describe("what happened to a case comment", () => {
  it("a typed comment was not sent; an internal note isn't spoken of", () => {
    expect(told([comment("a", 0), comment("note", 1, { isInternal: true })])).toEqual({ a: "NOT_SENT" });
  });
  it("the requester's own message is never called not sent", () => {
    expect(told([comment("in", 0, { authorId: null })], { received: ["in"] })).toEqual({ in: "RECEIVED" });
  });
  it("a macro's message belongs to the comment saved just before it, not to one typed earlier", () => {
    expect(told([comment("typed", 0), comment("macro", 5)], { macroMessages: [{ by: "agent", status: "SENT", createdAt: at(6) }] })).toEqual({ typed: "NOT_SENT", macro: "SENT" });
  });
  it.each([["QUEUED", "WAITING"], ["SUPPRESSED", "SEND_FAILED"], ["FAILED", "SEND_FAILED"]])("a macro's message that is %s reads as %s", (status, delivery) => {
    expect(told([comment("a", 0)], { macroMessages: [{ by: "agent", status, createdAt: at(1) }] })).toEqual({ a: delivery });
  });
  it.each([["PENDING", "WAITING_APPROVAL"], ["REJECTED", "REFUSED"], ["EXECUTED", "APPROVED"]])("an approval that is %s reads as %s", (status, delivery) => {
    expect(told([comment("a", 0)], { approvals: [{ by: "agent", status, createdAt: at(1) }] })).toEqual({ a: delivery });
  });
  it("someone else's message, or one much later, says nothing about a comment", () => {
    expect(told([comment("a", 0)], { macroMessages: [{ by: "other", status: "SENT", createdAt: at(1) }, { by: "agent", status: "SENT", createdAt: at(300) }] })).toEqual({ a: "NOT_SENT" });
  });
  it("an AI app's reply is kept right after its email went out", () => {
    expect(told([comment("later", 30), comment("reply", 2), comment("before", 0)], { leadEmails: [{ by: "agent", status: "QUEUED", createdAt: at(1) }] })).toEqual({ later: "NOT_SENT", reply: "EMAILED", before: "NOT_SENT" });
  });
  it("on a case from a portal, what isn't an internal note is read there; the person's own words and older comments aren't answers", () => {
    expect(told([comment("before", 0), comment("in", 20, { authorId: null }), comment("answer", 30), comment("note", 31, { isInternal: true }), comment("rule", 32, { authorId: null })], { received: ["in"], askedOnPortalAt: at(10) })).toEqual({ before: "NOT_SENT", in: "RECEIVED", answer: "ON_PORTAL", rule: "NOT_SENT" });
  });
});
