import { describe, expect, it } from "vitest";
import { casePriorityTone, caseStatusTone } from "@/components/cases/case-badges";
import { avatarTint, initials } from "@/components/conversation/person-avatar";
import { caseLines, nextCaseDeadline } from "@/lib/case-conversation";

describe("the lines of a case", () => {
  const comment = (id: string, createdAt: string) => ({ id, createdAt, authorId: "u1", body: id, isInternal: false });
  it("puts comments and assignments in the order they happened, whatever order they came in", () => {
    const lines = caseLines(
      [comment("c1", "2026-12-28T10:00:00.000Z"), comment("c2", "2026-12-28T12:00:00.000Z")],
      [{ id: "a2", assignedToId: "u2", assignedAt: "2026-12-28T11:00:00.000Z" }, { id: "a1", assignedToId: "u1", assignedAt: "2026-12-28T09:00:00.000Z" }],
    );
    expect(lines.map((line) => line.id)).toEqual(["a1", "c1", "a2", "c2"]);
  });
  it("shows an assignment before a comment of the same moment", () => {
    const at = "2026-12-28T10:00:00.000Z";
    expect(caseLines([comment("c", at)], [{ id: "a", assignedToId: "u1", assignedAt: at }]).map((line) => line.id)).toEqual(["a", "c"]);
  });
});

describe("the deadline in the heading", () => {
  const due = { firstResponseDueAt: "2026-12-29T10:00:00.000Z", resolutionDueAt: "2026-12-30T10:00:00.000Z" };
  it("is the first response until somebody answered, then the resolution, then nothing", () => {
    expect(nextCaseDeadline(due)).toEqual({ what: "First response", at: due.firstResponseDueAt });
    expect(nextCaseDeadline({ ...due, firstRespondedAt: "2026-12-29T09:00:00.000Z" })).toEqual({ what: "Resolution", at: due.resolutionDueAt });
    expect(nextCaseDeadline({ ...due, resolvedAt: "2026-12-29T09:00:00.000Z" })).toBeNull();
    expect(nextCaseDeadline({})).toBeNull();
  });
});

describe("initials and colours", () => {
  it("takes the first and the last word that is a name", () => {
    expect(["Asha Verma", "Asha Rani Verma", "Asha", "Demo Counsellor 2", "élodie marie", "  ", "+91 123"].map(initials)).toEqual(["AV", "AV", "A", "DC", "ÉM", "?", "?"]);
  });
  it("gives a person the same colour every time", () => expect(avatarTint("Asha Verma")).toBe(avatarTint("Asha Verma")));
  it("colours a status by its stage, and a stage it doesn't know quietly", () => {
    expect([{ category: "OPEN" }, { category: "PENDING" }, { category: "RESOLVED" }, { category: "CLOSED" }, { category: "x", isClosedStatus: true }, null].map(caseStatusTone)).toEqual(["info", "accent", "success", "neutral", "success", "neutral"]);
    expect([casePriorityTone("Urgent"), casePriorityTone("Own word"), casePriorityTone(null)]).toEqual(["danger", "neutral", "neutral"]);
  });
});
