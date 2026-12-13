import { beforeEach, describe, expect, it, vi } from "vitest";

const queryOneMock = vi.hoisted(() => vi.fn());
const auditMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/db/query", () => ({ query: vi.fn(async () => []), queryOne: queryOneMock, execute: vi.fn(async () => 1) }));
vi.mock("@/lib/db/transaction", () => ({ withTransaction: (_user: unknown, fn: (client: unknown) => unknown) => fn({ tx: true }) }));
vi.mock("@/lib/repositories/leads-postgres", () => ({ createAuditLog: auditMock }));

import { deleteNote, setNotePinned, updateNoteContent } from "@/lib/repositories/notes-postgres";

const note = { id: "n1", tenantId: "t1", entityType: "LEAD", entityId: "lead-1", content: "Wants hostel info", authorId: "priya", isPinned: false, createdAt: "2026-12-01T09:00:00.000Z", updatedAt: "2026-12-01T09:00:00.000Z", updatedBy: null, updatedSource: null };
const priya = { id: "priya", tenantId: "t1" };

beforeEach(() => {
  queryOneMock.mockReset();
  auditMock.mockReset().mockResolvedValue(undefined);
});

describe("note audit ", () => {
  it("audits an edit with before/after on the transaction and records who changed it", async () => {
    queryOneMock.mockImplementation(async (sql: string) => (String(sql).startsWith('update "Note"') ? { ...note, content: "Wants hostel and fee info", updatedBy: "priya" } : note));
    await updateNoteContent(priya, "n1", "Wants hostel and fee info");
    expect(String(queryOneMock.mock.calls[0][0])).toContain("for update");
    const update = queryOneMock.mock.calls.find((call) => String(call[0]).startsWith('update "Note"'))!;
    expect(String(update[0])).toContain('"updatedBy" = $');
    expect(update[1]).toContain("priya");
    expect(auditMock).toHaveBeenCalledWith(priya, "UPDATE", "NOTE", "n1", note, expect.objectContaining({ content: "Wants hostel and fee info" }), { content: { before: "Wants hostel info", after: "Wants hostel and fee info" } }, { tx: true });
  });

  it("does not write when the content is unchanged", async () => {
    queryOneMock.mockResolvedValue(note);
    await updateNoteContent(priya, "n1", "Wants hostel info");
    expect(queryOneMock.mock.calls.some((call) => String(call[0]).startsWith('update "Note"'))).toBe(false);
    expect(auditMock).not.toHaveBeenCalled();
  });

  it("refuses someone else's note", async () => {
    queryOneMock.mockResolvedValue(null);
    await expect(updateNoteContent(priya, "n1", "x")).rejects.toThrow("NOTE_NOT_FOUND");
    await expect(deleteNote(priya, "n1")).rejects.toThrow("NOTE_NOT_FOUND");
    expect(auditMock).not.toHaveBeenCalled();
  });

  it("leaves a tombstone with the full last values", async () => {
    queryOneMock.mockResolvedValue(note);
    await deleteNote(priya, "n1");
    expect(String(queryOneMock.mock.calls[0][0])).toMatch(/^delete from "Note"[\s\S]*returning/);
    expect(auditMock).toHaveBeenCalledWith(priya, "DELETE", "NOTE", "n1", note, null, null, { tx: true });
  });

  it("audits pin and unpin", async () => {
    queryOneMock.mockImplementation(async (sql: string) => (String(sql).startsWith('update "Note"') ? { ...note, isPinned: true } : note));
    await setNotePinned(priya, "n1", true);
    expect(auditMock).toHaveBeenCalledWith(priya, "UPDATE", "NOTE", "n1", note, expect.objectContaining({ isPinned: true }), { isPinned: { before: false, after: true } }, { tx: true });
  });
});
