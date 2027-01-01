import { beforeEach, describe, expect, it, vi } from "vitest";

const queryOneMock = vi.fn(), queryOneAsSystemMock = vi.fn(), executeAsSystemMock = vi.fn();
vi.mock("@/lib/db/pool", () => ({ getCountingPool: () => ({}) }));
vi.mock("@/lib/db/query", () => ({ queryOne: queryOneMock, queryOneAsSystem: queryOneAsSystemMock, executeAsSystem: executeAsSystemMock, query: vi.fn(async () => []), execute: vi.fn(), jsonbParam: (value: unknown) => value }));

const { currentEntryOrigin, entryAuditMark, entryMark, entryOriginOf, entryOriginOfRecord, readEntryOrigin, withEntryOrigin } = await import("@/lib/server/entry-origin");
const { entryKindOf, giveBackEntry, takeEntry } = await import("@/lib/server/entry-hold");

const origin = { source: "FORM" as const, sourceId: "form-1" };
const later = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

// What an entry without a code sets off (audit of January 2027, ATK-03): where it came from, and counting it.
describe("the public entry behind a message or call", () => {
  beforeEach(() => { queryOneMock.mockReset(); queryOneAsSystemMock.mockReset(); executeAsSystemMock.mockReset(); });

  it("is only one that nobody proved with a code", () => {
    expect(entryOriginOf({ ...origin, provenBy: null })).toEqual(origin);
    expect(entryOriginOf({ ...origin, provenBy: "EMAIL" })).toBeNull();
    expect(entryOriginOf(undefined)).toBeNull();
    expect(currentEntryOrigin({ publicEntry: { ...origin, provenBy: null } })).toEqual(origin);
    expect(currentEntryOrigin({ publicEntry: { ...origin, provenBy: "SMS" } })).toBeNull();
    expect(currentEntryOrigin({})).toBeNull();
  });

  it("stays with work nobody waits for, and with nothing else", async () => {
    let seen: unknown = "not run";
    let background: Promise<void> | undefined;
    await withEntryOrigin(origin, async () => { background = later().then(() => { seen = currentEntryOrigin()?.sourceId; }); });
    expect(currentEntryOrigin()).toBeNull();
    await background;
    expect(seen).toBe("form-1");
  });

  it("reads back only what was stored as one", () => {
    expect(readEntryOrigin({ ...origin, run: "r1", only: true, waits: true, held: true, extra: "x" })).toEqual({ ...origin, run: "r1", only: true, waits: true });
    for (const wrong of [null, "x", {}, { source: "API", sourceId: "x" }, { source: "FORM" }]) expect(readEntryOrigin(wrong)).toBeNull();
  });

  it("is kept with a task and in the history without the run", async () => {
    expect(entryMark()).toEqual({});
    expect(entryAuditMark()).toBeNull();
    await withEntryOrigin({ ...origin, run: "r1", only: true }, async () => {
      expect(entryMark()).toEqual({ entryOrigin: origin });
      expect(entryAuditMark()).toEqual({ entry: origin });
    });
  });

  it("ends with a person's change of the record", async () => {
    queryOneMock.mockResolvedValueOnce({ metadata: { entry: origin } });
    expect(await entryOriginOfRecord("t1", "CASE", "c1")).toEqual(origin);
    queryOneMock.mockResolvedValueOnce({ metadata: null });
    expect(await entryOriginOfRecord("t1", "CASE", "c1", origin)).toBeNull();
    queryOneMock.mockResolvedValueOnce(null);
    expect(await entryOriginOfRecord("t1", "TASK", "x1", origin)).toEqual(origin);
  });
});

describe("the day's count", () => {
  beforeEach(() => { queryOneMock.mockReset(); queryOneAsSystemMock.mockReset(); executeAsSystemMock.mockReset(); queryOneMock.mockResolvedValue(null); executeAsSystemMock.mockResolvedValue(1); });

  it("calls are calls, everything else is a message", () => {
    expect(entryKindOf("call_with_voice_bot")).toBe("CALL");
    expect(entryKindOf("send_email")).toBe("MESSAGE");
    expect(entryKindOf("close_case")).toBe("MESSAGE");
  });

  it("takes one in a statement of its own, and says no when nothing came back", async () => {
    queryOneAsSystemMock.mockResolvedValueOnce({ used: 1 });
    const taken = await takeEntry("t1", "MESSAGE");
    expect(taken).toMatchObject({ tenantId: "t1", kind: "MESSAGE" });
    expect(taken!.day).toMatch(/^\d{4}-\d\d-\d\d$/);
    queryOneAsSystemMock.mockResolvedValueOnce(null);
    expect(await takeEntry("t1", "CALL")).toBeNull();
  });

  it("lets one go out uncounted when counting fails, and then gives nothing back", async () => {
    queryOneAsSystemMock.mockRejectedValueOnce(new Error("too many connections"));
    const taken = await takeEntry("t1", "MESSAGE");
    expect(taken).toMatchObject({ tenantId: "t1", kind: "MESSAGE", isUncounted: true });
    await giveBackEntry(taken!);
    expect(executeAsSystemMock).not.toHaveBeenCalled();
  });

  it("gives one back on the day it was taken, and never throws", async () => {
    await giveBackEntry({ tenantId: "t1", kind: "CALL", day: "2027-01-01" });
    expect(executeAsSystemMock.mock.calls[0]![1]).toEqual(["t1", "2027-01-01", "CALL"]);
    executeAsSystemMock.mockRejectedValueOnce(new Error("gone"));
    await expect(giveBackEntry({ tenantId: "t1", kind: "CALL", day: "2027-01-01" })).resolves.toBeUndefined();
  });
});
