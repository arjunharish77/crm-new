import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkFormValues, formFieldsPatternProblem, formPatternProblem } from "@/lib/forms/form-schema";

describe("safe patterns", () => {
  it.each([
    "[A-Z]{5}[0-9]{4}[A-Z]",
    "^[A-Z]{2}[0-9]{4}$",
    "^\\d{6}$",
    "\\d{6}",
    "(Mr|Mrs|Ms)\\.? .+",
    "[a-z]+(-[a-z][a-z])?",
    "\\d{3}-\\d{3}-\\d{4}",
    "(ab){3}c",
    "[^@\\s]+@school\\.edu",
    "a*b*",
  ])("accepts %j", (pattern) => {
    expect(formPatternProblem(pattern)).toBeNull();
  });

  it.each([
    ["(a+)+", "A repeated group can only hold plain characters: no repeat (*, +, ?, {n,m}) or choice (|) inside it."],
    ["(a|aa)*", "A repeated group can only hold plain characters: no repeat (*, +, ?, {n,m}) or choice (|) inside it."],
    ["(\\d{1,3})+", "A repeated group can only hold plain characters: no repeat (*, +, ?, {n,m}) or choice (|) inside it."],
    ["(.*a){5}", "A repeated group can only hold plain characters: no repeat (*, +, ?, {n,m}) or choice (|) inside it."],
    ["((a|b)c)+", "A repeated group can only hold plain characters: no repeat (*, +, ?, {n,m}) or choice (|) inside it."],
    ["(a)\\1", "Back-references (\\1, \\k<name>) aren't allowed."],
    ["(?=a)a", "Look-aheads and look-behinds aren't allowed."],
    ["(?<!a)b", "Look-aheads and look-behinds aren't allowed."],
    ["a*b*c*", "Use at most 2 open-ended repeats (*, + or {n,})."],
    ["a{1,1000}", "A repeat count can be at most 50."],
    ["a{51}", "A repeat count can be at most 50."],
    ["a{51,}", "A repeat count can be at most 50."],
    ["[a-", "This isn't a valid pattern."],
    ["x".repeat(201), "Use a pattern of 200 characters or fewer."],
  ])("refuses %j", (pattern, problem) => {
    expect(formPatternProblem(pattern)).toBe(problem);
  });

  it("treats an empty pattern as none", () => {
    expect(formPatternProblem("")).toBeNull();
    expect(formPatternProblem(undefined)).toBeNull();
  });

  it("names the question with a bad pattern or an over-long message", () => {
    expect(formFieldsPatternProblem([{ id: "a", label: "PAN", validation: { pattern: "(a+)+" } }])).toEqual({
      fieldId: "a", label: "PAN", problem: "A repeated group can only hold plain characters: no repeat (*, +, ?, {n,m}) or choice (|) inside it.",
    });
    expect(formFieldsPatternProblem([{ id: "a", label: "PAN", validation: { pattern: "\\d+", patternMessage: "x".repeat(151) } }])).toEqual({
      fieldId: "a", label: "PAN", problem: "Keep the pattern's message to 150 characters or fewer.",
    });
    expect(formFieldsPatternProblem([{ id: "a", label: "PAN", validation: { pattern: "\\d+" } }])).toBeNull();
  });
});

describe("answers are checked against the pattern (browser and server)", () => {
  const pan = { id: "pan", label: "PAN", type: "TEXT", mapping: "lead.pan", validation: { pattern: "[A-Z]{5}[0-9]{4}[A-Z]", patternMessage: "Enter a PAN like ABCDE1234F." } };

  it("matches the whole answer", () => {
    expect(checkFormValues({ fields: [pan] }, { pan: "ABCDE1234F" }).ok).toBe(true);
    expect(checkFormValues({ fields: [pan] }, { pan: "xABCDE1234Fx" }).fieldErrors).toEqual({ pan: "Enter a PAN like ABCDE1234F." });
  });

  it("uses a plain message when the form gives none", () => {
    const field = { ...pan, validation: { pattern: pan.validation.pattern } };
    expect(checkFormValues({ fields: [field] }, { pan: "abc" }).fieldErrors).toEqual({ pan: "Check the format of PAN." });
  });

  it("caps the answer's length before the pattern runs", () => {
    const field = { id: "t", label: "Code", type: "TEXTAREA", validation: { pattern: "[a-z ]+" } };
    expect(checkFormValues({ fields: [field] }, { t: "a".repeat(257) }).fieldErrors).toEqual({ t: "Use 256 characters or fewer." });
  });

  it("ignores a stored pattern that isn't safe (saved before patterns were checked)", () => {
    const field = { id: "t", label: "Code", type: "TEXT", validation: { pattern: "(a+)+$" } };
    expect(checkFormValues({ fields: [field] }, { t: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!" }).ok).toBe(true);
  });

  it("stays fast on the slowest accepted shape", () => {
    const field = { id: "t", label: "Code", type: "TEXT", validation: { pattern: "a*a*b" } };
    const started = Date.now();
    expect(checkFormValues({ fields: [field] }, { t: "a".repeat(256) }).ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("the builder shows Pattern with help, a message box and a live check", () => {
    const editor = readFileSync(join(process.cwd(), "src/components/forms/form-editor.tsx"), "utf8");
    expect(editor).toContain("field-editor-pattern-input");
    expect(editor).toContain("field-editor-pattern-message-input");
    expect(editor).toMatch(/formPatternProblem\(/);
  });
});

describe("a pattern can't hang the server", () => {
  const catastrophic = ["(a+)+$", "(a|aa){30}", "((a?){10}){10}", "(a|a)*", "(.*a){20}", "([a-z]+)*$", "(\\w+\\s?)*$", "(a?){25}a{25}", "(a|aa)+", "((ab)+)?", "(\\1)", "a?a?a?a?a?a?a?a?a?aaaaaaaaaaaaa"];
  it.each(catastrophic)("refuses %j and never compiles it", (pattern) => {
    expect(formPatternProblem(pattern)).not.toBeNull();
    const field = { id: "t", label: "Code", type: "TEXT", validation: { pattern } };
    const started = Date.now();
    expect(checkFormValues({ fields: [field] }, { t: "a".repeat(100) + "!" }).ok).toBe(true);
    expect(Date.now() - started).toBeLessThan(50);
  });

  it("refuses a pattern over 200 characters", () => {
    expect(formPatternProblem("a".repeat(201))).toMatch(/200 characters/);
  });

  it("runs every accepted shape within 50 ms on a 256-character worst-case answer", () => {
    const accepted = ["^[A-Z]{2}[0-9]{4}$", "^\\d{6}$", "[a-z]+(-[a-z][a-z])?", "a*a*b", "(Mr|Mrs|Ms)\\.? .+", ".*.*b", "a?a?a?a?a?a?a?aaaaaaa", "(a|b|c|d|e|f|g|h)(a|b)", "a{0,50}a{0,50}b", "[a-z]*[a-z]*c"];
    for (const pattern of accepted) {
      expect(formPatternProblem(pattern), pattern).toBeNull();
      const field = { id: "t", label: "Code", type: "TEXT", validation: { pattern } };
      const started = performance.now();
      checkFormValues({ fields: [field] }, { t: "a".repeat(255) + "!" });
      expect(performance.now() - started, pattern).toBeLessThan(50);
    }
  });

  it("refuses the catastrophic pattern and never runs it", () => {
    expect(formPatternProblem("(a+)+$")).not.toBeNull();
    const field = { id: "t", label: "Code", type: "TEXT", validation: { pattern: "(a+)+$" } };
    const started = Date.now();
    expect(checkFormValues({ fields: [field] }, { t: "a".repeat(30) + "!" }).ok).toBe(true);
    expect(checkFormValues({ fields: [field] }, { t: "a".repeat(400) + "!" }).ok).toBe(true);
    expect(Date.now() - started).toBeLessThan(500);
  });
});
