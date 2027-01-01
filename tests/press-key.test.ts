import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// BE-116 (audit of January 2027): a second press of a button that creates or sends something, and a press after an answer
// that was lost, carry the key of the first press, so that the server does the work once (lib/press-key.ts).
vi.hoisted(() => { (globalThis as any).window = { location: { pathname: "/dashboard" } }; });
import { apiFetch } from "@/lib/api";
import { ONCE_PATHS } from "@/lib/press-key";
import { resetSessionCaches } from "@/lib/session-cache-registry";

type Sent = { url: string; key: string | null; body: unknown };
let sent: Sent[], answers: Array<() => Promise<Response> | Response>;
const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const lost = () => Promise.reject(new TypeError("Failed to fetch"));
const create = (body: unknown = { title: "Call" }, path = "/tasks") => apiFetch(path, { method: "POST", body: JSON.stringify(body) });
const keys = () => sent.map(({ key }) => key);
const failed = (work: Promise<unknown>) => work.then(() => { throw new Error("it didn't fail"); }, (error) => error);

beforeEach(() => {
  resetSessionCaches();
  sent = []; answers = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    sent.push({ url, key: new Headers(init.headers).get("idempotency-key"), body: init.body });
    return (answers.shift() ?? json({ id: "1" }))();
  }));
});
afterEach(() => { vi.useRealTimers(); });

describe("the key of a press", () => {
  it("goes along with a request that creates something, and is a new one after an answer", async () => {
    await create(); await create();
    expect(keys()).toEqual([expect.stringMatching(/^[0-9a-f-]{36}$/), expect.stringMatching(/^[0-9a-f-]{36}$/)]);
    expect(sent[0].key).not.toBe(sent[1].key);
  });
  it("a second press while the first is running sends nothing of its own and gets the same answer", async () => {
    let answer = (_: Response) => {};
    answers = [() => new Promise<Response>((done) => { answer = done; })];
    const presses = [create(), create()];
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    answer(json({ id: "7" })());
    const [first, second] = await Promise.all(presses);
    expect([first, second, sent.length]).toEqual([{ id: "7" }, { id: "7" }, 1]);
    expect(first).not.toBe(second);
  });
  it.each([["the answer is lost", lost], ["the server had a fault", json({ message: "x" }, 500)], ["the answer is cut off", () => new Response("{\"id\":", { status: 200, headers: { "content-type": "application/json" } })], ["there were too many requests", json({ message: "x" }, 429)]])("is used again when %s", async (_what, answer) => {
    answers = [answer, json({ id: "1" })];
    await failed(create());
    expect(await create()).toEqual({ id: "1" });
    expect(sent[0].key).toBeTruthy();
    expect(sent[1].key).toBe(sent[0].key);
  });
  it("is used again after the 30 seconds were over", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => new Promise((_done, fail) => {
      sent.push({ url: _url, key: new Headers(init.headers).get("idempotency-key"), body: init.body });
      init.signal!.addEventListener("abort", () => fail(Object.assign(new Error("aborted"), { name: "AbortError" })));
    })));
    for (let press = 0; press < 2; press += 1) { const late = failed(create()); await vi.advanceTimersByTimeAsync(30_000); expect((await late).status).toBe(408); }
    expect(sent[0].key).toBeTruthy(); expect(sent[1].key).toBe(sent[0].key);
  });
  it("is forgotten when the server says what has to be corrected, and ten minutes after the last try", async () => {
    answers = [json({ code: "USER_MESSAGE", message: "Enter a title." }, 400)];
    await failed(create()); await create();
    expect(sent[1].key).not.toBe(sent[0].key);
    vi.useFakeTimers();
    answers = [lost]; await failed(create());
    vi.advanceTimersByTime(11 * 60_000);
    await create();
    expect(sent[3].key).not.toBe(sent[2].key);
  });
  it("belongs to one address and one content", async () => {
    answers = [lost, lost, lost];
    await failed(create({ title: "A" })); await failed(create({ title: "B" })); await failed(create({ title: "A" }, "/opportunities"));
    expect(new Set(keys()).size).toBe(3);
  });
  it("a body that says at what moment it was written is the same content, and is sent as it was the first time", async () => {
    vi.useFakeTimers({ now: new Date("2027-01-02T10:00:00.000Z") });
    const body = () => ({ title: "Call", dueAt: "2027-02-01T10:00:00.000Z", metadata: { comments: [{ body: "x", createdAt: new Date().toISOString() }] } });
    answers = [lost];
    await failed(create(body()));
    vi.setSystemTime(new Date("2027-01-02T10:00:40.000Z"));
    await create(body());
    expect(sent[1]).toEqual(sent[0]);
  });
  it("waits for the first press when the server is still busy with it, without a word to the person", async () => {
    vi.useFakeTimers();
    answers = [json({ code: "USER_MESSAGE", errorCode: "STILL_WORKING", message: "This is still being worked on." }, 409), json({ id: "9" })];
    const press = create();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await press).toEqual({ id: "9" });
    expect(sent[1].key).toBe(sent[0].key);
  });
  it("says something a person understands when the key can't be used", async () => {
    answers = [json({ message: "This Idempotency-Key was already used with a different request body" }, 409)];
    expect((await failed(create())).message).toBe("This may have been saved already. Check before you try again.");
  });
  it("another 409 keeps its own words", async () => {
    answers = [json({ code: "USER_MESSAGE", message: "This task is already done." }, 409)];
    expect((await failed(create())).message).toBe("This task is already done.");
    expect(sent).toHaveLength(1);
  });
});

describe("requests that are left as they are", () => {
  it.each([
    ["a read", "/tasks", {}], ["a change", "/tasks/1", { method: "PATCH", body: "{}" }], ["a route that doesn't know the key", "/tasks/1/claim", { method: "POST", body: "{}" }], ["a preview", "/communications/compose/email/preview", { method: "POST", body: "{}" }],
    ["a file", "/notes", { method: "POST", body: new FormData() }], ["a public form", "/public/forms/f1/submit", { method: "POST", body: "{}" }], ["a PATCH of a list", "/tasks", { method: "PATCH", body: "{}" }],
  ])("%s", async (_what, path, options) => {
    await apiFetch(path, options as RequestInit);
    expect(keys()).toEqual([null]);
  });
  it("a request with a key of its own keeps it", async () => {
    await apiFetch("/leads", { method: "POST", body: "{}", headers: { "Idempotency-Key": "mine" } });
    expect(keys()).toEqual(["mine"]);
  });
});

it("the browser's list and the routes that take a key are the same", () => {
  const api = join(process.cwd(), "src/app/api");
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? files(join(dir, entry.name)) : entry.name === "route.ts" ? [join(dir, entry.name)] : []));
  const found = files(api).flatMap((file) => {
    const names = [...readFileSync(file, "utf8").matchAll(/^export const POST = route\([\s\S]*?\bonce: "([A-Z_]+)"/gm)].map((match) => match[1]);
    return names.map((name) => ({ name, path: `/${relative(api, join(file, ".."))}`.replace(/\[\w+\]/g, "1") }));
  });
  const known = found.map(({ path }) => path).concat("/leads");
  expect(known.filter((path) => !ONCE_PATHS.some((pattern) => pattern.test(path)))).toEqual([]);
  expect(ONCE_PATHS.filter((pattern) => !known.some((path) => pattern.test(path)))).toEqual([]);
  expect(new Set(found.map(({ name }) => name)).size).toBe(found.length);
});
