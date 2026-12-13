import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api", () => ({ apiFetch: vi.fn() }));
vi.mock("next/link", () => ({ default: () => null }));

import { feedItemToRow, groupRowsByDay } from "@/components/detail-shell/record-activity-feed";

const base = {
  entity: "ACTIVITY" as const, icon: "Phone", color: "#3b82f6", title: "Call", outcome: { label: "Successful", tone: "success" },
  excerpt: "Asked about fees", addedBy: { text: "Priya", href: null, kind: "USER" as const, isPerson: true },
  details: [], links: [], lastModified: null, history: [],
};

describe("Activity tab helpers", () => {
  it("maps a feed item to a row, muting deleted items", () => {
    expect(feedItemToRow({ ...base, id: "a1", kind: "activity", at: "2026-12-03T08:30:00.000Z" })).toMatchObject({ id: "a1", title: "Call", meta: "Successful", excerpt: "Asked about fees", by: { text: "Priya" }, muted: false });
    expect(feedItemToRow({ ...base, id: "d1", kind: "deleted", title: "Note deleted", outcome: null, at: "2026-12-03T08:30:00.000Z" })).toMatchObject({ muted: true, meta: null });
  });

  it("groups by workspace day, keeping order", () => {
    const today = new Date("2026-12-03T10:00:00.000Z");
    const groups = groupRowsByDay([
      { ...base, id: "a", kind: "activity", at: "2026-12-03T08:30:00.000Z" },
      { ...base, id: "b", kind: "note", at: "2026-12-03T04:00:00.000Z" },
      { ...base, id: "c", kind: "activity", at: "2026-12-02T08:00:00.000Z" },
      { ...base, id: "d", kind: "activity", at: "2026-11-20T08:00:00.000Z" },
    ], today);
    expect(groups.map((group) => [group.label, group.items.map((item) => item.id).join("")])).toEqual([["Today", "ab"], ["Yesterday", "c"], ["20/11/2026", "d"]]);
  });
});
