import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { columnIdInWords, columnPickerLabel } from "@/components/ui/data-table";

// The column picker of every table shows readable names (UI review 23 Dec 2026): a column whose
// heading is drawn rather than plain text is named by its own label, else by its id put into words.
describe("columnIdInWords", () => {
  it.each([
    // camelCase
    ["attemptsMade", "Attempts made"],
    ["lastActivityAt", "Last activity at"],
    ["amount", "Amount"],
    ["step2Name", "Step2 name"],
    // snake_case and kebab-case
    ["next_task_due", "Next task due"],
    ["failed-at", "Failed at"],
    ["__private__", "Private"],
    // dotted ids (a value inside another)
    ["lead.name", "Lead name"],
    ["owner.team.displayName", "Owner team display name"],
    ["_count.users", "Count users"],
    // already words: kept as written
    ["Attempts", "Attempts"],
    ["Users", "Users"],
    ["Last activity", "Last activity"],
    ["Lead Owner", "Lead Owner"],
    ["last activity", "Last activity"],
    ["  Sent  ", "Sent"],
    // words in capitals stay in capitals
    ["leadID", "Lead ID"],
    ["API key", "API key"],
    ["SLA", "SLA"],
    ["HTMLBody", "HTML body"],
    ["utm_source_URL", "Utm source URL"],
  ])("%s reads %s", (id, words) => {
    expect(columnIdInWords(id)).toBe(words);
  });

  it("never returns nothing", () => {
    expect(columnIdInWords("")).toBe("");
    expect(columnIdInWords("_")).toBe("_");
    expect(columnIdInWords("a")).toBe("A");
  });
});

describe("columnPickerLabel", () => {
  const drawn = () => null;

  it("uses a plain-text heading as it is", () => {
    expect(columnPickerLabel("jobName", { header: "Job" })).toBe("Job");
  });

  it("puts the id into words when the heading is drawn", () => {
    expect(columnPickerLabel("attemptsMade", { header: drawn })).toBe("Attempts made");
    expect(columnPickerLabel("Attempts", { header: drawn })).toBe("Attempts");
    expect(columnPickerLabel("sent", {})).toBe("Sent");
  });

  it("prefers the name the column gives itself", () => {
    expect(columnPickerLabel("amount", { header: drawn, meta: { label: "Value" } })).toBe("Value");
    expect(columnPickerLabel("done", { header: drawn, meta: { label: " Complete " } })).toBe("Complete");
    expect(columnPickerLabel("amount", { header: "Amount", meta: { label: "Value" } })).toBe("Value");
  });

  it("ignores an empty name or heading", () => {
    expect(columnPickerLabel("amount", { header: drawn, meta: { label: "  " } })).toBe("Amount");
    expect(columnPickerLabel("amount", { header: " ", meta: {} })).toBe("Amount");
  });

  it("is what the picker shows", () => {
    const source = readFileSync("src/components/ui/data-table.tsx", "utf8");
    expect(source).toContain("{columnPickerLabel(column.id, column.columnDef)}");
  });
});
