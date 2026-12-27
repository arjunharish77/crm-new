import { describe, expect, it } from "vitest";
import { canUndoImport, importCreatedIds, undoNotes, type UndoPlan } from "@/lib/import-undo";

const plan = (over: Partial<UndoPlan>): UndoPlan => ({ module: "LEAD", fileName: "fair.csv", createdAt: "2026-12-27T00:00:00Z", created: 10, remove: 10, kept: { worked: 0, linked: 0 }, gone: 0, updated: 0, unlisted: 0, ...over });

describe("undo an import", () => {
  it("takes only the records the import created, once each", () => {
    expect(importCreatedIds({ version: 1, entries: [[1, "C", "a", null, null], [2, "U", "b", null, null], [3, "S", "c", null, null], [4, "F", null, "x", null], [5, "C", null, null, null], [6, "C", "a", null, null], [7, "C", "d", null, null]] })).toEqual(["a", "d"]);
    for (const report of [null, undefined, "x", {}, { entries: "x" }]) expect(importCreatedIds(report)).toEqual([]);
  });

  it("offers Undo only where something can be undone", () => {
    const job = { module: "LEAD", status: "COMPLETED", stats: { created: 3 } };
    expect(canUndoImport(job)).toBe(true);
    expect(canUndoImport({ ...job, status: "CANCELLED" })).toBe(true);
    expect(canUndoImport({ ...job, module: "OPPORTUNITY" })).toBe(true);
    expect(canUndoImport({ ...job, module: "ACTIVITY" })).toBe(false);
    for (const status of ["QUEUED", "PROCESSING", "PENDING_APPROVAL", "REJECTED"]) expect(canUndoImport({ ...job, status })).toBe(false);
    expect(canUndoImport({ ...job, stats: { created: 0 } })).toBe(false);
    expect(canUndoImport({ ...job, stats: { created: 3, undone: 3 } })).toBe(false);
    expect(canUndoImport({ ...job, stats: { created: 3, undone: 2 } })).toBe(true);
  });

  it("says what stays and why, and nothing that doesn't apply", () => {
    expect(undoNotes(plan({}))).toEqual([]);
    expect(undoNotes(plan({ kept: { worked: 1, linked: 2 }, gone: 1, updated: 3, unlisted: 1 }))).toEqual([
      "1 lead stays, because somebody has worked on it since the import.",
      "2 leads stay, because opportunities are linked to them.",
      "1 lead was already deleted or merged.",
      "3 leads that were here before keep their new details. Undo doesn't bring the old ones back.",
      "1 lead isn't on this import's list and has to be deleted by hand.",
    ]);
    expect(undoNotes(plan({ module: "OPPORTUNITY", kept: { worked: 0, linked: 1 } }))).toEqual(["1 opportunity stays, because commission entries are linked to it."]);
  });
});
