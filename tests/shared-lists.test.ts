import { beforeEach, describe, expect, it, vi } from "vitest";

// Lists that rarely change are shared by one person's tabs for a minute (28 Dec 2026).
const store = vi.hoisted(() => {
  const values = new Map<string, string>();
  const localStorage = {
    get length() { return values.size; },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
  (globalThis as any).window = { localStorage, location: { pathname: "/dashboard" } };
  return values;
});

import { apiFetch } from "@/lib/api";
import { resetSessionCaches, setSessionCacheScope } from "@/lib/session-cache-registry";
import { setSharedListAccess } from "@/lib/shared-list-store";
import { sharedGet } from "@/lib/shared-lists";

const PATH = "/lead-statuses";
let answer: unknown;
const fetchMock = vi.fn(async () => new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-28T10:00:00Z"));
  store.clear();
  setSessionCacheScope({ tenantId: "t-1", userId: "u-1" });
  setSharedListAccess({ id: "u-1", role: { permissions: { leads: "read" } } });
  answer = ["New"];
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
});

describe("sharedGet", () => {
  it("asks once for all tabs within a minute, then again", async () => {
    expect(await sharedGet(PATH)).toEqual(["New"]);
    vi.advanceTimersByTime(59_000);
    expect(await sharedGet(PATH)).toEqual(["New"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    answer = ["New", "Hot"];
    vi.advanceTimersByTime(1_000);
    expect(await sharedGet(PATH)).toEqual(["New", "Hot"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("never gives one person's or workspace's answer to another, nor to someone signed out", async () => {
    await sharedGet(PATH);
    for (const [index, person] of [{ tenantId: "t-1", userId: "u-2" }, { tenantId: "t-2", userId: "u-1" }, { tenantId: "t-1", userId: "u-1", impersonating: true }].entries()) {
      setSessionCacheScope(person);
      answer = [`theirs ${index}`];
      expect(await sharedGet(PATH)).toEqual([`theirs ${index}`]);
    }
    setSessionCacheScope({});
    store.clear();
    await sharedGet(PATH);
    expect([...store.keys()].filter((key) => key.startsWith("crm.list|"))).toEqual([]);
  });

  it("asks again at once when the person's access changed", async () => {
    await sharedGet(PATH);
    setSharedListAccess({ id: "u-1", role: { permissions: { leads: "none" } } });
    answer = [];
    expect(await sharedGet(PATH)).toEqual([]);
  });

  it("drops everything after a change is sent, and an answer that was already on its way", async () => {
    await sharedGet(PATH);
    let release: (value: Response) => void = () => undefined;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve; }));
    const slow = sharedGet("/custom-fields?objectType=LEAD");
    vi.advanceTimersByTime(5);
    await apiFetch("/lead-statuses", { method: "POST", body: "{}" });
    expect([...store.keys()].filter((key) => key.startsWith("crm.list|"))).toEqual([]);
    release(new Response(JSON.stringify(["old"]), { status: 200, headers: { "content-type": "application/json" } }));
    expect(await slow).toEqual(["old"]);
    vi.advanceTimersByTime(5);
    answer = ["changed"];
    expect(await sharedGet("/custom-fields?objectType=LEAD")).toEqual(["changed"]);
    expect(await sharedGet(PATH)).toEqual(["changed"]);
  });

  it("is emptied on sign-out, and `fresh` always asks", async () => {
    await sharedGet(PATH);
    resetSessionCaches();
    vi.advanceTimersByTime(1);
    await sharedGet(PATH);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    answer = ["after saving"];
    vi.advanceTimersByTime(1_500);
    expect(await sharedGet(PATH, { fresh: true })).toEqual(["after saving"]);
    expect(await sharedGet(PATH)).toEqual(["after saving"]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
