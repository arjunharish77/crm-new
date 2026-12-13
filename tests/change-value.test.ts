import { describe, expect, it } from "vitest";
import { describeChange, formatChangeValue, formatDuration, summarizeEntry } from "@/lib/display/change-value";

describe("formatChangeValue", () => {
  it("formats by type with the workspace settings (defaults: Asia/Kolkata, INR)", () => {
    expect(formatChangeValue("TEXT", null)).toBe("Empty");
    expect(formatChangeValue("LIST", [])).toBe("Empty");
    expect(formatChangeValue("BOOLEAN", true)).toBe("Yes");
    expect(formatChangeValue("BOOLEAN", false)).toBe("No");
    expect(formatChangeValue("LIST", ["English", "Hindi"])).toBe("English, Hindi");
    expect(formatChangeValue("MONEY", 120000)).toBe("₹1,20,000");
    expect(formatChangeValue("DATE", "2026-12-10T00:00:00.000Z")).toBe("10/12/2026");
    expect(formatChangeValue("DATETIME", "2026-12-03T09:00:00.000Z")).toBe("03/12/2026, 02:30 PM");
    expect(formatChangeValue("DURATION", 192)).toBe("3m 12s");
    expect(formatChangeValue("TEXT", "MBA")).toBe("MBA");
  });

  it("formats durations", () => {
    expect(formatDuration(45)).toBe("45s");
    expect(formatDuration(3720)).toBe("1h 2m");
    expect(formatDuration(null)).toBe("Empty");
  });
});

describe("summaries", () => {
  const by = { text: "Priya", href: null, kind: "USER" as const, isPerson: true };
  const entry = (changes: any[], action: any = "UPDATE", reason: string | null = null) => ({ id: "e", at: "2026-12-03T09:00:00.000Z", action, by, reason, changes });

  it("names one change in full and counts several", () => {
    expect(summarizeEntry(entry([{ field: "status", label: "Status", type: "TEXT", before: "New", after: "Contacted" }]), "Lead")).toBe("Status changed: New → Contacted");
    expect(summarizeEntry(entry([{ field: "company", label: "Company", type: "TEXT", beforeUnknown: true, after: "Globex" }]), "Lead")).toBe("Company set to Globex");
    expect(summarizeEntry(entry([{ field: "a", label: "A", type: "TEXT", before: 1, after: 2 }, { field: "b", label: "B", type: "TEXT", before: 1, after: 2 }, { field: "c", label: "C", type: "TEXT", before: 1, after: 2 }]), "Lead")).toBe("3 fields changed");
    expect(summarizeEntry(entry([], "CREATE"), "Opportunity")).toBe("Opportunity created");
    expect(summarizeEntry(entry([], "MERGE", "Merged with Asha (old)"), "Lead")).toBe("Merged with Asha (old)");
  });

  it("describes a change as Label: old → new", () => {
    expect(describeChange({ field: "fee", label: "Fee", type: "MONEY", before: null, after: 5000 })).toBe("Fee: Empty → ₹5,000");
  });
});
