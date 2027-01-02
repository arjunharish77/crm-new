import { beforeEach, describe, expect, it, vi } from "vitest";

// FE-06 (audit of January 2027): going back shows what was read before at once. What was changed here in between is never
// shown as it was, and a saved lead no longer throws the workspace's setup away.
const store = vi.hoisted(() => {
  const values = new Map<string, string>();
  const localStorage = {
    get length() { return values.size; },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
  (globalThis as any).window = { localStorage, location: { pathname: "/dashboard/leads" } };
  return values;
});

import { apiFetch } from "@/lib/api";
import { changedHereSince, isAboutRecords, keep, keptAnswers, keptKey, keptUnchanged, moment, noteOwnChange, readUntouched } from "@/lib/own-changes";
import { resetSessionCaches, setSessionCacheScope } from "@/lib/session-cache-registry";
import { setSharedListAccess } from "@/lib/shared-list-store";
import { sharedGet } from "@/lib/shared-lists";
import { fetchCached } from "@/lib/views-metadata-cache";

const LEAD = "9e99a43b-25cb-404a-b398-087310d0ccbd";
const OTHER = "f0097da3-b377-4aa5-9161-1a67a28d1c83";
const TASK = "dc986522-522b-4111-9c5c-b73dbf1deb01";
const at = (time: string) => vi.setSystemTime(new Date(`2027-01-02T${time}Z`));
const fetchMock = vi.fn(async () => new Response(JSON.stringify(["answer"]), { status: 200, headers: { "content-type": "application/json" } }));
const rows = (list: Array<{ id: string }>) => list;

beforeEach(() => {
  vi.useFakeTimers();
  at("10:00:00");
  setSessionCacheScope({ tenantId: "t-1", userId: "u-1" });
  setSharedListAccess({ id: "u-1" });
  resetSessionCaches();
  store.clear();
  at("10:00:01");
  (globalThis as any).window.location.pathname = "/dashboard/leads";
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});

describe("a change sent from this tab", () => {
  it("to a record leaves the setup; to anything else drops it, also where nobody thought of it", () => {
    for (const address of ["/leads", `/leads/${LEAD}`, "/leads/bulk", "/tasks?x=1", `/tasks/${TASK}/checklist`, "/cases/bulk", "/notes", `/communications/whatsapp/chats/${LEAD}/messages`, "/communications/compose/email", `/applications/${LEAD}/stage`, "/integrations/telephony/click-to-call", `/lead-lists/${LEAD}/members`]) expect(isAboutRecords(address), address).toBe(true);
    for (const address of ["/lead-statuses", "/lead-statuses/reorder", "/custom-fields", "/opportunity-types", "/activity-types", "/users", "/teams", "/settings/general", "/case-statuses", "/task-queues", "/applications/numbering", "/lead-lists", "/integrations/telephony/agent-panel", "/communications/whatsapp/settings", "/something-new"]) expect(isAboutRecords(address), address).toBe(false);
  });

  it("keeps fields, types and people through a saved lead, and asks again after a changed type", async () => {
    const people = vi.fn(async () => ["Asha"]);
    const open = async () => { await sharedGet("/activity-types"); await fetchCached("people", people); };
    await open();
    await apiFetch(`/leads/${LEAD}`, { method: "PATCH", body: "{}" });
    fetchMock.mockClear();
    await open();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(people).toHaveBeenCalledTimes(1);

    at("10:00:05");
    await apiFetch("/activity-types", { method: "POST", body: "{}" });
    at("10:00:06");
    fetchMock.mockClear();
    await open();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(people).toHaveBeenCalledTimes(2);
  });

  it("to a person's own choices (list or board), or to who is signed in, leaves people and types", async () => {
    const people = vi.fn(async () => ["Asha"]);
    await fetchCached("people", people);
    await apiFetch("/settings/personalization", { method: "PATCH", body: "{}" });
    // The page is opened anew after these: nothing is asked again on the old one, by then for somebody else.
    await apiFetch("/platform-admin/exit-impersonation", { method: "POST", body: "{}" });
    await fetchCached("people", people);
    expect(people).toHaveBeenCalledTimes(1);
    await apiFetch("/auth/me", { method: "PATCH", body: "{}" });
    await fetchCached("people", people);
    expect(people).toHaveBeenCalledTimes(2);
  });

  it("marks the records it named, in the address, in what was sent and on the page it was sent from", () => {
    const asked = Date.now();
    noteOwnChange(`/leads/${LEAD}`);
    expect([changedHereSince({ id: LEAD }, asked), changedHereSince({ id: OTHER, leadId: LEAD }, asked), changedHereSince({ id: OTHER }, asked)]).toEqual([true, true, false]);
    noteOwnChange("/leads/bulk", JSON.stringify({ ids: [OTHER.toUpperCase()] }));
    expect(changedHereSince({ id: OTHER }, asked)).toBe(true);
    at("10:00:10");
    const later = Date.now();
    expect(changedHereSince({ id: LEAD }, later)).toBe(false);
    window.location.pathname = `/dashboard/leads/${LEAD}`;
    noteOwnChange(`/tasks/${TASK}`, JSON.stringify({ status: "COMPLETED" }));
    expect(changedHereSince({ id: LEAD }, later)).toBe(true);
  });

  it("marks them also when it failed: it may have been done all the same", async () => {
    const asked = Date.now();
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 500, headers: { "content-type": "application/json" } }));
    await expect(apiFetch(`/leads/${LEAD}`, { method: "PATCH", body: "{}" })).rejects.toThrow();
    expect(changedHereSince({ id: LEAD }, asked)).toBe(true);
  });
});

describe("an answer on its way while something is changed here", () => {
  // A server that answers and saves when it is told to. `stage` is what it holds.
  const server = () => {
    const held = { stage: "old" }, waiting: Array<{ method: string; go: () => void }> = [];
    vi.stubGlobal("fetch", vi.fn((_address: string, options: RequestInit = {}) => new Promise((resolve) => {
      const method = options.method ?? "GET", read = held.stage; // read when it arrived
      waiting.push({ method, go: () => { if (method === "PATCH") held.stage = "new"; resolve(new Response(JSON.stringify({ id: LEAD, stage: method === "GET" ? read : "new" }), { status: 200, headers: { "content-type": "application/json" } })); } });
    })));
    const settle = async () => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve(); };
    return { waiting, next: async (method: string) => { await settle(); const index = waiting.findIndex((one) => one.method === method); expect(index, `a ${method} is on its way`).toBeGreaterThanOrEqual(0); waiting.splice(index, 1)[0].go(); await settle(); } };
  };
  const read = () => readUntouched(() => apiFetch<{ id: string; stage: string }>(`/leads/${LEAD}`, { signal: new AbortController().signal }), (answer) => [answer]);
  const save = () => apiFetch(`/leads/${LEAD}`, { method: "PATCH", body: "{}" });

  it("is asked for again, whether it lands before the save is over or after", async () => {
    vi.useRealTimers();
    for (const order of [["GET", "PATCH", "GET"], ["PATCH", "GET", "GET"]]) {
      const { next, waiting } = server();
      const answer = read(), saved = save();
      for (const method of order) await next(method);
      await saved;
      expect((await answer).answer.stage, order.join()).toBe("new");
      expect(waiting).toHaveLength(0);
    }
  });

  it("is taken as it is when nothing in it was changed, and right after a save", async () => {
    vi.useRealTimers();
    const { next, waiting } = server();
    const other = read(), saved = apiFetch(`/leads/${OTHER}`, { method: "PATCH", body: "{}" });
    await next("GET");
    expect((await other).answer.stage).toBe("old");
    await next("PATCH");
    await saved;
    const own = save();
    await next("PATCH");
    await own;
    const after = read();
    await next("GET");
    expect((await after).answer.stage).toBe("new");
    expect(waiting).toHaveLength(0);
  });

  it("people and types that were on their way when the setup changed come from after the change, not as a failure", async () => {
    vi.useRealTimers();
    const answers: Array<(people: string[]) => void> = [];
    const people = fetchCached("people", () => new Promise<string[]>((resolve) => { answers.push(resolve); }));
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    noteOwnChange("/users");
    await vi.waitFor(() => expect(answers).toHaveLength(2));
    answers[0](["before"]);
    answers[1](["after"]);
    expect(await people).toEqual(["after"]);
  });

  it("but isn't asked for again for the next person", async () => {
    vi.useRealTimers();
    const loader = vi.fn(() => new Promise<string[]>(() => undefined));
    const people = fetchCached("people", loader);
    await vi.waitFor(() => expect(loader).toHaveBeenCalledTimes(1));
    setSessionCacheScope({ tenantId: "t-1", userId: "u-2" });
    resetSessionCaches();
    await expect(people).rejects.toThrow();
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("a change that doesn't say which records it touched may have touched any", () => {
    for (const address of ["/approvals/decide", "/ai-requests/changes/undo", `/leads/bulk/field/changes/${OTHER}/undo`, "/assignment/reassign/bulk", "/recycle-bin/restore"]) {
      const asked = moment();
      expect(changedHereSince({ id: LEAD }, asked)).toBe(false);
      noteOwnChange(address);
      expect(changedHereSince({ id: LEAD }, asked), address).toBe(true);
    }
  });
});

describe("what is kept", () => {
  it("comes back unless a record in it was changed here since", () => {
    keep("board", "type=t", [{ id: LEAD }, { id: OTHER }], Date.now());
    expect(keptUnchanged("board", "type=t", rows)).toHaveLength(2);
    expect(keptUnchanged("board", "type=u", rows)).toBeNull();
    at("10:00:02");
    noteOwnChange(`/opportunities/${OTHER}`);
    expect(keptUnchanged("board", "type=t", rows)).toBeNull();
    keep("board", "type=t", [{ id: OTHER }], Date.now() + 1);
    expect(keptUnchanged("board", "type=t", rows)).toHaveLength(1);
  });

  it("is never another person's, nor theirs with other access, and is gone after signing out and after ten minutes", () => {
    const show = () => keptUnchanged("record", "LEAD:1", rows);
    keep("record", "LEAD:1", [{ id: LEAD }], Date.now());
    for (const person of [{ tenantId: "t-1", userId: "u-2" }, { tenantId: "t-2", userId: "u-1" }, { tenantId: "t-1", userId: "u-1", impersonating: true }, {}]) {
      setSessionCacheScope(person);
      expect(show()).toBeNull();
    }
    setSessionCacheScope({ tenantId: "t-1", userId: "u-1" });
    setSharedListAccess({ id: "u-1", role: "other" });
    expect(show()).toBeNull();
    setSharedListAccess({ id: "u-1" });
    expect(show()).toHaveLength(1);
    vi.advanceTimersByTime(10 * 60_000 + 1);
    expect(show()).toBeNull();

    keep("record", "LEAD:1", [{ id: LEAD }], Date.now());
    resetSessionCaches();
    expect(show()).toBeNull();
    expect(keptAnswers().getQueryCache().getAll()).toHaveLength(0);
  });

  it("is not written to the computer", () => {
    keep("record", "LEAD:1", [{ id: LEAD, name: "Somebody" }], Date.now());
    expect([...store.values()].join()).not.toContain("Somebody");
    expect(keptKey("record", "LEAD:1")[0]).toBe("t-1:u-1");
  });
});
