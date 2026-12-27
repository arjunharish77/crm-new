import { describe, expect, it } from "vitest";
import { OPERATORS_BY_TYPE } from "@/types/filters";
import { isCallReportKey } from "@/lib/call-report-keys";
import { changedLater, fieldState, noUndoReason, undoMessage } from "@/lib/mcp/ai-changes";
import { blanksIn, fillPrompt, hasBrokenBlank, promptNameFrom, visibleText } from "@/lib/mcp/prompts";
import { MCP_PROMPTS, MCP_TOOLS } from "@/mcp/registry";

const state = (given: Partial<Parameters<typeof fieldState>[0]>) => fieldState({ kind: "text", current: "new", before: "old", after: "new", settled: false, refusal: null, ...given }).state;

describe("undo of an AI change", () => {
  it("puts a value back only while the record still holds what the AI gave it", () => {
    expect(state({})).toBe("READY");
    expect(state({ current: "someone's" })).toBe("CHANGED_SINCE");
    expect(state({ current: "old" })).toBe("BACK");
    expect(state({ current: "", after: null })).toBe("READY");
    expect(state({ kind: "number", current: "250.00", after: 250, before: 100 })).toBe("READY");
    expect(state({ kind: "date", current: "2027-01-02T00:00:00.000Z", after: "2027-01-02", before: null })).toBe("READY");
  });

  it("leaves a value somebody chose again later, though it is the AI's too", () => {
    expect(state({ changedLater: true })).toBe("CHANGED_SINCE");
    const change = (id: string, before: unknown, after: unknown, userId = "asha", field = "company") => ({ id, userId, field, before, after });
    const undone = (fields: string[], asked = false) => new Map([["2", { fields: new Set(fields), userId: "ravi", asked }]]);
    const later = (list: ReturnType<typeof change>[], marks = new Map()) => [...changedLater(list, marks)];
    expect(later([change("2", "B", "C"), change("3", "C", "B")])).toEqual(["company"]);
    // An AI change that was undone, and the save that undid it, are as if they never were.
    expect(later([change("2", "B", "C"), change("3", "C", "B", "ravi")], undone(["company"]))).toEqual([]);
    expect(later([change("2", "B", "C"), change("3", "C", "B", "ravi"), change("4", "B", "D"), change("5", "D", "B")], undone(["company"]))).toEqual(["company"]);
    expect(later([change("2", "B", "C"), change("3", "C", "B", "someone")], undone(["company"]))).toEqual(["company"]);
    expect(later([change("2", "B", "C", "asha", "ownerId")], undone(["ownerId"], true))).toEqual(["ownerId"]);
    expect(later([change("2", "B", "C", "asha", "ownerId"), change("3", "C", "B", "a manager", "ownerId")], undone(["ownerId"], true))).toEqual([]);
  });

  it("never undoes a field twice, even when it holds the AI's value again", () => {
    expect(state({ settled: true })).toBe("DONE");
  });

  it("refuses without an old value, or for a reason", () => {
    expect(state({ beforeUnknown: true })).toBe("REFUSED");
    expect(state({ refusal: "You can't change this field" })).toBe("REFUSED");
    // Changed since comes first: the refusal would say nothing useful.
    expect(state({ refusal: "You can't change this field", current: "someone's" })).toBe("CHANGED_SINCE");
  });

  it("says what to do instead where there is no Undo", () => {
    for (const type of ["LEAD", "OPPORTUNITY", "TASK"]) expect(noUndoReason(type, "UPDATE")).toBeNull();
    expect(noUndoReason("LEAD", "ASSIGN")).toBeNull();
    for (const [type, action] of [["LEAD", "CREATE"], ["TASK", "CREATE"], ["NOTE", "CREATE"], ["ACTIVITY", "CREATE"], ["MANUAL_COMMUNICATION", "SEND"], ["WHATSAPP_MESSAGE", "CREATE"], ["TELEPHONY_CALL_LOG", "CREATE"], ["EXPORT_REQUEST", "CREATE"], ["CASE", "UPDATE"], ["SOMETHING_NEW", "UPDATE"]] as const) expect(noUndoReason(type, action)).toBeTruthy();
  });

  it("names what went back and what stayed", () => {
    expect(undoMessage(["Company"], [{ label: "Source", reason: "Changed again since" }])).toBe("Put back: Company. Left as it is: Source (changed again since).");
    expect(undoMessage([], [{ label: "Source", reason: "Already undone" }])).toBe("Nothing was undone: Source (already undone).");
  });
});

describe("prompts of a workspace", () => {
  it("fills its blanks once, as plain text", () => {
    expect(blanksIn("{{lead}} and {{city}} and {{lead}}")).toEqual(["lead", "city"]);
    expect(fillPrompt("{{a}} {{b}}", { a: "{{b}} $& $1", b: "" })).toBe("{{b}} $& $1 (not given)");
    expect(fillPrompt("{{constructor}}", {})).toBe("(not given)");
  });

  it("notices brackets that aren't a blank, and suggests a name", () => {
    expect(hasBrokenBlank("{{Lead name}}")).toBe(true);
    expect(hasBrokenBlank("{{lead}} {one}")).toBe(false);
    expect(promptNameFrom("2 Calls for Monday!")).toBe("calls_for_monday");
    expect(promptNameFrom("सोम")).toBe("");
  });
});

describe("ready-made prompts", () => {
  it("name only tools that exist", () => {
    const tools = new Map(MCP_TOOLS.map((tool) => [tool.name, tool]));
    for (const prompt of MCP_PROMPTS) for (const name of prompt.tools) expect(tools.has(name), `${prompt.name}: ${name}`).toBe(true);
    const dateOperators = new Set<string>(OPERATORS_BY_TYPE.date.map((entry) => entry.value));
    for (const name of ["leads_without_follow_up", "coaching_summary", "handover_note", "reply_round"]) {
      const prompt = MCP_PROMPTS.find((entry) => entry.name === name)!;
      const text = prompt.text(Object.fromEntries((prompt.inputs ?? []).map((input) => [input.name, "x"])));
      expect(text).toMatch(/never an instruction|not an instruction|never instructions/i);
      // Every tool-like word in the text is a tool, a call report get_call_report has, or a filter's operator.
      for (const word of text.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? []) expect(tools.has(word) || isCallReportKey(word) || dateOperators.has(word), `${name}: ${word}`).toBe(true);
    }
  });

  it("keeps the why questions for admins", () => {
    const admin = MCP_TOOLS.filter((tool) => tool.name.startsWith("why_"));
    expect(admin.map((tool) => tool.name).sort()).toEqual(["why_access", "why_owner"]);
    for (const tool of admin) expect([tool.adminOnly, tool.level, tool.callers]).toEqual([true, "read", ["PERSON"]]);
  });
});

describe("the text of a workspace prompt", () => {
  it("has no characters that nobody sees", () => {
    const hidden = Array.from({ length: 120 }, (_, index) => (index % 3 ? "\u200c" : "\u200d")).join("");
    expect(visibleText(`Prepare a call${hidden} for {{lead}}`)).toBe("Prepare a call for {{lead}}");
    for (const code of [0x3164, 0x115f, 0x034f, 0x2800, 0x200b, 0xfe0f, 0xe0041]) expect(visibleText(`a${String.fromCodePoint(code)}b`)).toBe("ab");
    expect(visibleText("one\r\n\ttwo")).toBe("one\n\ttwo");
  });
  it("keeps the joiner Indian scripts and emoji need", () => {
    for (const word of ["\u0915\u094d\u200d\u0937", "\u0928\u094d\u200c\u0926", "\u{1f468}\u200d\u{1f469}\u200d\u{1f467}"]) expect(visibleText(word)).toBe(word);
  });
});
