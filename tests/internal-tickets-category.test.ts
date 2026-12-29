import { describe, expect, it } from "vitest";
import { categoryConfigSchema, categoryInputSchema, minutesForPriority, readCategoryConfig, VISIBILITY_STRICTNESS } from "@/lib/internal-tickets/category";

const start = readCategoryConfig({});
const refusals = (value: object) => {
  const result = categoryInputSchema.safeParse({ name: "Fees and accounts", config: {}, ...value });
  return result.success ? [] : result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
};

describe("a new category", () => {
  it("starts with the safer options", () => {
    expect(start).toEqual({
      sharing: { method: "TURNS", onlyAvailable: true, skill: null }, raiserChooses: false, teamNotes: true, leadCardFields: ["name", "status"],
      deadlines: { firstReplyMinutes: null, solveMinutes: null, workingHours: true, warnMinutes: 60, highPercent: 50, urgentPercent: 25 },
      approval: { mode: "OFF", remindAfterHours: 24 }, closeAfterDays: 3, reopenDays: 7, questions: [],
    });
    expect(categoryInputSchema.parse({ name: " Fees ", config: {} })).toMatchObject({ name: "Fees", visibility: "PEOPLE", isActive: true, targets: [], namedUserIds: [], approverIds: [] });
  });
  it("knows which visibility is stricter", () => expect(VISIBILITY_STRICTNESS.PRIVATE > VISIBILITY_STRICTNESS.PEOPLE && VISIBILITY_STRICTNESS.PEOPLE > VISIBILITY_STRICTNESS.EVERYONE).toBe(true));
});

describe("a stored category that is damaged", () => {
  it("reads as the start when nothing can be read", () => { for (const value of [null, undefined, "x", 5, []]) expect(readCategoryConfig(value)).toEqual(start); });
  it("keeps the good parts beside a damaged one", () => {
    const read = readCategoryConfig({ sharing: { method: "LOTTERY" }, teamNotes: false, closeAfterDays: 900, approval: { mode: "MANAGER" }, unknown: 1 });
    expect(read).toEqual({ ...start, teamNotes: false, approval: { mode: "MANAGER", remindAfterHours: 24 } });
  });
});

describe("what can't be saved", () => {
  it("says what is missing, beside its input", () => {
    expect(refusals({ name: "  " })).toEqual(["name: Give the category a name."]);
    expect(refusals({ config: { sharing: { method: "SKILL" } } })).toEqual(["config.sharing.skill: Choose the skill."]);
    expect(refusals({ config: { approval: { mode: "PEOPLE" } } })).toEqual(["approverIds: Choose at least one person who may approve."]);
    expect(refusals({ visibility: "PRIVATE" })).toEqual(["namedUserIds: Name at least one person, or nobody could open an unassigned ticket."]);
    expect(refusals({ visibility: "PRIVATE", namedUserIds: ["u1"] })).toEqual([]);
  });
  it("checks its questions", () => {
    const ask = (...questions: object[]) => refusals({ config: { questions } });
    expect(ask({ id: "q1", label: "Kind", type: "CHOICE" })).toEqual(["config.questions.0.options: Add at least one choice."]);
    expect(ask({ id: "q1", label: "Kind", type: "CHOICE", options: ["Letter", "letter"] })).toEqual(["config.questions.0.options: Two choices are the same."]);
    expect(ask({ id: "q1", label: "One", type: "TEXT" }, { id: "q1", label: "Two", type: "TEXT" })).toEqual(["config.questions: Two questions have the same id."]);
    expect(ask({ id: "q 1", label: "One", type: "TEXT" })).toHaveLength(1);
    expect(ask({ id: "q1", label: "", type: "TEXT" })).toEqual(["config.questions.0.label: Write the question."]);
    expect(ask(...Array.from({ length: 21 }, (_, index) => ({ id: `q${index}`, label: "x", type: "TEXT" })))).toHaveLength(1);
  });
  it("keeps times and shares within reason", () => {
    for (const config of [{ deadlines: { solveMinutes: 4 } }, { deadlines: { highPercent: 0 } }, { closeAfterDays: 0 }, { reopenDays: -1 }]) expect(categoryConfigSchema.safeParse(config).success, JSON.stringify(config)).toBe(false);
    expect(refusals({ targets: [{ kind: "USER", targetId: "u1", weight: 0 }] })).toHaveLength(1);
  });
});

describe("the time a priority leaves", () => {
  it("is a part of the category's own, never under 5 minutes", () => {
    const minutes = (whole: number | null) => (["LOW", "NORMAL", "HIGH", "URGENT"] as const).map((priority) => minutesForPriority(whole, priority, start.deadlines));
    expect(minutes(480)).toEqual([480, 480, 240, 120]);
    expect(minutes(10)).toEqual([10, 10, 5, 5]);
    expect(minutes(null)).toEqual([null, null, null, null]);
  });
});
