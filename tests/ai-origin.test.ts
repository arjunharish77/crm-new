import { beforeEach, describe, expect, it, vi } from "vitest";

const queryOneMock = vi.fn();
vi.mock("@/lib/db/query", () => ({ queryOne: queryOneMock, query: vi.fn(async () => []), execute: vi.fn() }));

const { aiAuditMark, aiOriginOfRecord, asConfirmedByPerson, contactWaitsFor, currentAiOrigin, keptOrigin, readAiOrigin, withAiOrigin } = await import("@/lib/server/ai-origin");

const origin = { ref: "call-1", kind: "AI_APP" as const, id: "claude", label: "Claude", userId: "u1", agentId: null, connectionId: "c1" };
const later = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

// Contact after an AI change (audit Jan 2027, SVC-10): who set something off, and when that has to wait for a person.
describe("the AI app behind a change", () => {
  beforeEach(() => { queryOneMock.mockReset(); queryOneMock.mockResolvedValue({ on: false }); });

  it("stays with work nobody waits for, and with nothing else", async () => {
    let seen: unknown = "not run";
    let background: Promise<void> | undefined;
    await withAiOrigin(origin, async () => { background = later().then(() => { seen = currentAiOrigin()?.ref; }); });
    expect(currentAiOrigin()).toBeNull();
    await background;
    expect(seen).toBe("call-1");
  });

  it("counts a change marked as an AI app's wherever it comes from, and never a person's", () => {
    expect(currentAiOrigin({ id: "u1", changeSource: { kind: "AI_AGENT", id: "a1", label: "Night desk" } })).toMatchObject({ kind: "AI_AGENT", agentId: "a1", userId: "u1" });
    expect(currentAiOrigin({ id: "u1" })).toBeNull();
    expect(currentAiOrigin({ id: "u1", changeSource: { kind: "WEB_FORM" } })).toBeNull();
  });

  it("is a person's once they pressed Confirm, also where the history names the AI app", async () => {
    await asConfirmedByPerson(async () => {
      const source = { kind: "AI_APP" as const, id: "claude" };
      expect(currentAiOrigin({ id: "u1", changeSource: source })).toBeNull();
      expect(aiAuditMark(source)).toEqual({ confirmed: true });
    });
    await withAiOrigin(origin, async () => expect(aiAuditMark({ kind: "AUTOMATION" })).toEqual({ ai: { ref: "call-1", kind: "AI_APP", id: "claude", label: "Claude", userId: "u1", agentId: null } }));
    expect(aiAuditMark({ kind: "AI_APP" })).toBeNull();
  });

  it("makes contact wait while the setting is off, and not for a run a person confirmed", async () => {
    await withAiOrigin(origin, async () => expect(await contactWaitsFor("t1")).toMatchObject({ ref: "call-1" }));
    await withAiOrigin({ ...origin, released: true }, async () => expect(await contactWaitsFor("t1")).toBeNull());
    expect(await contactWaitsFor("t1", { id: "u1" })).toBeNull();
    // No settings row at all reads as off.
    queryOneMock.mockResolvedValue(null);
    await withAiOrigin(origin, async () => expect(await contactWaitsFor("t1")).not.toBeNull());
    queryOneMock.mockResolvedValue({ on: true });
    await withAiOrigin(origin, async () => expect(await contactWaitsFor("t1")).toBeNull());
  });

  it("reads back only what was stored as an origin", () => {
    // "Confirmed" is for one step while it is done; stored work asks the request itself.
    expect(readAiOrigin({ ...origin, run: "r1", only: true, waits: true, released: true, extra: "x" })).toEqual({ ...origin, run: "r1", only: true, waits: true });
    // What a task keeps says nothing about a run or a connection.
    expect(readAiOrigin(keptOrigin({ ...origin, run: "r1", released: true }))).toEqual({ ...origin, connectionId: null });
    for (const wrong of [null, "x", {}, { ref: "r" }, { ...origin, kind: "USER" }, { ...origin, userId: 5 }]) expect(readAiOrigin(wrong)).toBeNull();
  });

  it("finds it again in a record's latest change", async () => {
    const row = (metadata: unknown) => queryOneMock.mockResolvedValueOnce({ id: "log-1", userId: "u1", metadata });
    row({ source: { kind: "AI_APP", id: "claude", label: "Claude" } });
    expect(await aiOriginOfRecord("t1", "TASK", "x")).toMatchObject({ ref: "audit:log-1", label: "Claude" });
    row({ source: { kind: "AUTOMATION" }, ai: { ...origin, released: true } });
    const marked = await aiOriginOfRecord("t1", "TASK", "x");
    expect(marked).toMatchObject({ ref: "call-1" });
    expect(marked?.released).toBeUndefined();
    for (const metadata of [null, { source: { kind: "AI_APP" }, confirmed: true }, { source: { kind: "WEB_FORM" } }]) {
      row(metadata);
      expect(await aiOriginOfRecord("t1", "TASK", "x", origin)).toBeNull();
    }
    // No history of its own: what the record keeps.
    queryOneMock.mockResolvedValueOnce(null);
    expect(await aiOriginOfRecord("t1", "TASK", "x", origin)).toBe(origin);
  });
});
