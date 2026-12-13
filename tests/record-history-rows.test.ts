import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api", () => ({ apiFetch: vi.fn() }));
vi.mock("next/link", () => ({ default: () => null }));

import { entryToRow } from "@/components/governance/record-history";

const by = { text: "Automation: Welcome flow", href: "/dashboard/automations-v2/a1", kind: "AUTOMATION" as const, isPerson: false };

describe("History rows", () => {
  it("puts a single change in the summary and doesn't repeat it", () => {
    const row = entryToRow({ id: "e1", at: "2026-12-03T09:00:00.000Z", action: "UPDATE", reason: null, by, changes: [{ field: "status", label: "Status", type: "TEXT", before: "New", after: "Contacted" }] }, "Lead");
    expect(row).toMatchObject({ title: "Status changed: New → Contacted", by, changes: [] });
    expect(row.details).toEqual([{ label: "Changed by", type: "DATETIME", value: "2026-12-03T09:00:00.000Z", actor: by }]);
  });

  it("lists every field when several changed", () => {
    const changes = [
      { field: "status", label: "Status", type: "TEXT" as const, before: "New", after: "Contacted" },
      { field: "ownerId", label: "Owner", type: "TEXT" as const, before: "Priya", after: "Ravi" },
    ];
    const row = entryToRow({ id: "e2", at: "2026-12-03T09:00:00.000Z", action: "UPDATE", reason: "Round robin", by, changes }, "Lead");
    expect(row).toMatchObject({ title: "2 fields changed", reason: "Round robin", changes });
  });

  it("keeps long text in the list even for one change", () => {
    const row = entryToRow({ id: "e3", at: "2026-12-03T09:00:00.000Z", action: "UPDATE", reason: null, by, changes: [{ field: "customFields.bio", label: "Bio", type: "LONG_TEXT", before: "a", after: "b" }] }, "Lead");
    expect(row.changes).toHaveLength(1);
  });

  it("shows a created record's starting values", () => {
    const row = entryToRow({ id: "e4", at: "2026-12-03T09:00:00.000Z", action: "CREATE", reason: null, by, changes: [{ field: "name", label: "Name", type: "TEXT", beforeUnknown: true, after: "Asha" }] }, "Lead");
    expect(row.title).toBe("Lead created");
    expect(row.changes).toHaveLength(1);
  });
});
