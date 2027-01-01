import { beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { z } from "zod";

// CQ-06 (audit of January 2027): one frame for a route. Guard, workspace, module, body limit, schema, repeated requests,
// no-store, the slow-request line and the answer to an error are here once.
type Row = { requestHash: string; responseSnapshot: any; createdAt: Date };
const db = vi.hoisted(() => ({ rows: new Map<string, any>(), failOn: null as RegExp | null }));
vi.mock("@/lib/db/transaction", () => ({
  withTransaction: async (_user: unknown, work: (tx: unknown) => Promise<unknown>) => work({
    query: async (sql: string, values: any[]) => {
      if (db.failOn?.test(sql)) throw new Error("the database is away");
      const key = /^\s*insert/i.test(sql) ? [values[1], values[2], values[3]].join("|") : [values[0], values[1], values[2]].join("|"), row = db.rows.get(key) as Row | undefined;
      if (/^\s*insert/i.test(sql)) {
        const [id, , , , requestHash, entityId, snapshot] = values;
        const expired = row && row.responseSnapshot.state === "WORKING" && Date.now() - row.createdAt.getTime() > 5 * 60_000;
        if (row && !expired) return { rows: [] };
        db.rows.set(key, { id, requestHash, entityId, responseSnapshot: JSON.parse(snapshot), createdAt: new Date() });
        return { rows: [{ id }] };
      }
      if (/^\s*select/i.test(sql)) return { rows: row ? [row] : [] };
      const mine = row && (row as any).id === values[3];
      if (/^\s*update/i.test(sql)) { if (mine) row.responseSnapshot = JSON.parse(values[4]); return { rows: [] }; }
      if (/^\s*delete/i.test(sql)) { if (mine) db.rows.delete(key); return { rows: [] }; }
      throw new Error(`unexpected: ${sql}`);
    },
  }),
}));
vi.mock("@/lib/server/module-entitlements", () => ({ assertTenantModule: vi.fn(async (_user: unknown, key: string) => { if (key === "PAYOUTS") throw new Error("MODULE_DISABLED:PAYOUTS"); }) }));

import { getTenantContext } from "@/lib/db/tenant-context";
import { Answered, route } from "@/lib/server/route";
import { tooManyRequests } from "@/lib/server/http";
import { UserError } from "@/lib/user-error";

const user = { id: "u1", tenantId: "t1" as string | null, role: "REP" };
const guard = async () => user;
const at = "http://crm.test/api/things/cmb3k2x9q0001s8l4?secret=1";
const post = (body: unknown, headers: Record<string, string> = {}) => new Request(at, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), headers });
const told = async (response: Response) => [response.status, await response.json()];
let warned: string[];
beforeEach(() => {
  db.rows.clear(); db.failOn = null; warned = [];
  vi.useRealTimers();
  vi.spyOn(console, "warn").mockImplementation((line) => { warned.push(String(line)); });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("route()", () => {
  it("hands over the user, the params and the checked body, and isn't kept by the browser", async () => {
    const POST = route({ guard, params: ["id"], body: z.object({ name: z.string().trim() }), failed: "Failed" }, async ({ user: who, params, body, request }) => {
      expectTypeOf(who).toEqualTypeOf<typeof user>(); expectTypeOf(params.id).toEqualTypeOf<string>(); expectTypeOf(body).toEqualTypeOf<{ name: string }>();
      return { who: who.id, id: params.id, name: body.name, method: request.method };
    });
    const response = await POST(post({ name: " Asha " }), { params: Promise.resolve({ id: "7" }) });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await told(response)).toEqual([200, { who: "u1", id: "7", name: "Asha", method: "POST" }]);
  });
  it("answers { ok: true } when there is nothing to say, and leaves an answer of the handler's own alone", async () => {
    expect(await told(await route({ guard, failed: "Failed" }, async () => undefined)(new Request(at)))).toEqual([200, { ok: true }]);
    const own = await route({ guard, failed: "Failed" }, async () => new Response("x", { status: 201, headers: { "Cache-Control": "private, max-age=300" } }))(new Request(at));
    expect([own.status, own.headers.get("cache-control"), await own.text()]).toEqual([201, "private, max-age=300", "x"]);
    const moved = await route({ failed: "Failed" }, async () => Response.redirect("http://crm.test/x", 302))(new Request(at));
    expect([moved.status, moved.headers.get("location"), moved.headers.get("cache-control")]).toEqual([302, "http://crm.test/x", "no-store"]);
  });
  it("opens the request's context before the guard, so the log lines and the error reference carry the request's id", async () => {
    let id: unknown;
    await route({ guard: async () => { id = getTenantContext()?.requestId; return user; }, failed: "Failed" }, async () => null)(new Request(at, { headers: { "x-request-id": "r-1" } }));
    expect(id).toBe("r-1");
  });

  describe("refuses", () => {
    const handler = vi.fn(async () => ({ done: true }));
    beforeEach(() => { handler.mockClear(); });
    const never = () => expect(handler).not.toHaveBeenCalled();
    it("who isn't signed in or may not do this, before the body is read", async () => {
      const as = (code: string) => route({ guard: async (): Promise<typeof user> => { throw new Error(code); }, body: z.object({}), failed: "Failed" }, handler);
      const request = post({});
      expect(await told(await as("UNAUTHORIZED")(request))).toEqual([401, { message: "Unauthorized" }]);
      expect(request.bodyUsed).toBe(false);
      expect(await told(await as("FORBIDDEN")(post({})))).toEqual([403, { message: "Forbidden" }]);
      never();
    });
    it("with the guard's own answer, when it has one", async () => {
      const response = await route({ guard: async () => { throw new Answered(tooManyRequests("Wait a minute.", 9)); }, failed: "Failed" }, handler)(new Request(at));
      expect(response.headers.get("retry-after")).toBe("9");
      expect(await told(response)).toEqual([429, { message: "Wait a minute." }]);
      never();
    });
    it("who has no workspace open", async () => {
      const nobody = async () => ({ ...user, tenantId: null });
      expect(await told(await route({ guard: nobody, workspace: true, failed: "Failed" }, handler)(new Request(at)))).toEqual([403, { message: "Open a workspace first." }]);
      expect(await told(await route({ guard: nobody, workspace: "Select a workspace first", failed: "Failed" }, handler)(new Request(at)))).toEqual([403, { message: "Select a workspace first" }]);
      route({ guard, workspace: true, failed: "Failed" }, async ({ user: who }) => { expectTypeOf(who.tenantId).toEqualTypeOf<string>(); });
      never();
    });
    it("when the module is off", async () => {
      const [status, body] = await told(await route({ guard, module: "PAYOUTS", failed: "Failed" }, handler)(new Request(at)));
      expect([status, body]).toEqual([403, { code: "MODULE_DISABLED", module: "PAYOUTS", message: "Payouts is not enabled for this workspace" }]);
      never();
      await route({ guard, module: "TELEPHONY", failed: "Failed" }, handler)(new Request(at));
      expect(handler).toHaveBeenCalledOnce();
    });
    it("a body that is too large, or isn't JSON", async () => {
      const small = route({ guard, body: z.object({ text: z.string() }), maxBytes: 50, failed: "Failed" }, handler);
      expect(await told(await small(post({ text: "x".repeat(60) })))).toEqual([413, { code: "USER_MESSAGE", message: "This is too large to send. Make it smaller and try again." }]);
      expect(await told(await small(post("{")))).toEqual([400, { code: "USER_MESSAGE", message: "This can't be read." }]);
      const own = route({ guard, body: "json", maxBytes: 5, words: { tooLarge: "Too big.", unreadable: "Not clear." }, failed: "Failed" }, handler);
      expect((await told(await own(post("123456"))))[1].message).toBe("Too big.");
      expect((await told(await own(post("{"))))[1].message).toBe("Not clear.");
      expect((await told(await route({ guard, body: "json", failed: "Failed" }, handler)(post("x".repeat(257 * 1024)))))[0]).toBe(413);
      never();
    });
    it("a body that breaks the schema, with the field and a sentence", async () => {
      const POST = route({ guard, body: z.object({ name: z.string().min(1) }), labels: { name: "Student's name" }, failed: "Failed" }, handler);
      expect(await told(await POST(post({})))).toEqual([400, { code: "USER_MESSAGE", errorCode: "INVALID_INPUT", message: "Student's name is missing.", fieldErrors: { name: "Student's name is missing." } }]);
      expect((await told(await POST(post(""))))[1].message).toBe("Nothing was sent. Try again.");
      never();
    });
  });

  it("answers a UserError as it was written, and an unknown error with the route's own words and a reference", async () => {
    const fails = (error: unknown) => route({ guard, failed: "Failed to save the thing" }, async () => { throw error; })(new Request(at)).then(told);
    expect(await fails(new UserError("TAKEN", "This name is taken.", 409))).toEqual([409, { code: "USER_MESSAGE", errorCode: "TAKEN", message: "This name is taken." }]);
    expect(await fails(new Error("boom"))).toEqual([500, { message: "Failed to save the thing", reference: expect.any(String) }]);
  });
  it("lets a module answer its own errors, and no others", async () => {
    const onError = (error: unknown) => (error instanceof RangeError ? Response.json({ message: "Out of range" }, { status: 422 }) : null);
    const fails = (error: unknown) => route({ guard, onError, failed: "Failed" }, async () => { throw error; })(new Request(at)).then(told);
    expect(await fails(new RangeError())).toEqual([422, { message: "Out of range" }]);
    expect(await fails(new Error("FORBIDDEN"))).toEqual([403, { message: "Forbidden" }]);
  });

  it("writes a line for a request over two seconds, without the query or the record's id", async () => {
    let now = 1000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const takes = (ms: number) => route({ guard, failed: "Failed to load" }, async () => { now += ms; return {}; })(new Request(at));
    await takes(1999);
    expect(warned).toEqual([]);
    await takes(2000);
    expect(warned).toHaveLength(1);
    expect(JSON.parse(warned[0])).toMatchObject({ msg: "SLOW_REQUEST", method: "GET", path: "/api/things/[id]", status: 200, durationMs: 2000 });
    expect(warned[0]).not.toContain("secret");
    vi.mocked(performance.now).mockRestore();
  });
});

describe("route() with `once`", () => {
  let count = 0;
  const work = vi.fn(async ({ body }: { body: { name: string } }) => Response.json({ made: body.name, number: ++count }, { status: 201 }));
  const POST = route({ guard, body: z.object({ name: z.string() }), once: "THING_CREATE", failed: "Failed" }, work);
  const key = (value = "k1") => ({ "Idempotency-Key": value });
  beforeEach(() => { work.mockClear(); count = 0; });

  it("does the work once and repeats the same answer", async () => {
    expect(await told(await POST(post({ name: "A" }, key())))).toEqual([201, { made: "A", number: 1 }]);
    const again = await POST(post({ name: "A" }, key()));
    expect(again.headers.get("cache-control")).toBe("no-store");
    expect(await told(again)).toEqual([201, { made: "A", number: 1 }]);
    expect(work).toHaveBeenCalledTimes(1);
    expect([...db.rows.keys()]).toEqual(["t1|route:THING_CREATE:u1|k1"]);
  });
  it("without a key, or with another one, does it again", async () => {
    await POST(post({ name: "A" })); await POST(post({ name: "A" })); await POST(post({ name: "A" }, key("k2")));
    expect(work).toHaveBeenCalledTimes(3);
  });
  it("refuses the key with another body, and a key that can't be one", async () => {
    await POST(post({ name: "A" }, key()));
    expect(await told(await POST(post({ name: "B" }, key())))).toEqual([409, { message: "This Idempotency-Key was already used with a different request body" }]);
    expect(await told(await POST(post({ name: "A" }, key("x".repeat(201)))))).toEqual([400, { message: "Invalid Idempotency-Key (maximum 200 printable characters)" }]);
    expect(work).toHaveBeenCalledTimes(1);
  });
  it("keeps the key of one record apart from another's", async () => {
    const PATCH = route({ guard, params: ["id"], body: "json", once: "THING_SAVE", failed: "Failed" }, async ({ params }) => ({ saved: params.id }));
    const of = (id: string) => PATCH(post({ a: 1 }, key()), { params: Promise.resolve({ id }) });
    expect(await told(await of("1"))).toEqual([200, { saved: "1" }]);
    expect((await of("2")).status).toBe(409);
  });
  it("says so while the first is still working, and does the work only once", async () => {
    let finish = () => {};
    const slow = vi.fn(() => new Promise((done) => { finish = () => done({ made: true }); }));
    const SLOW = route({ guard, body: "json", once: "SLOW", failed: "Failed" }, slow);
    const first = SLOW(post({}, key()));
    await vi.waitFor(() => expect(slow).toHaveBeenCalled());
    const second = await told(await SLOW(post({}, key())));
    expect(second).toEqual([409, { code: "USER_MESSAGE", errorCode: "STILL_WORKING", message: "This is still being worked on. Wait a moment, then try again." }]);
    finish();
    expect(await told(await first)).toEqual([200, { made: true }]);
    expect(slow).toHaveBeenCalledTimes(1);
  });
  it("frees the key when the work failed or was refused, so it can be tried again", async () => {
    let bad: unknown = new Error("boom");
    const TRY = route({ guard, body: "json", once: "TRY", failed: "Failed" }, async () => { if (bad instanceof Response) return bad; if (bad) throw bad; return { ok: 1 }; });
    expect((await TRY(post({}, key()))).status).toBe(500);
    bad = Response.json({ message: "No" }, { status: 400 });
    expect((await TRY(post({}, key()))).status).toBe(400);
    expect(db.rows.size).toBe(0);
    bad = null;
    expect((await TRY(post({}, key()))).status).toBe(200);
  });
  it("still tells the person it is done when the answer can't be kept", async () => {
    db.failOn = /^\s*update/i;
    expect((await POST(post({ name: "A" }, key()))).status).toBe(201);
  });
  it("repeats only the record's id once the person's rights have changed: a field may be hidden from them by now", async () => {
    const roles = (phone: string) => ({ ...user, permissionTemplates: [{ id: "p1", permissions: { fieldPermissions: { lead: { phone } } } }] });
    let who = roles("editable");
    const SAVED = route({ guard: async () => who, body: "json", once: "SAVED", failed: "Failed" }, async () => Response.json({ id: "l1", phone: "+919800000101", notes: "x", success: true }, { status: 201 }));
    await SAVED(post({}, key()));
    expect(await told(await SAVED(post({}, key())))).toEqual([201, { id: "l1", phone: "+919800000101", notes: "x", success: true }]);
    who = roles("hidden");
    expect(await told(await SAVED(post({}, key())))).toEqual([201, { id: "l1", success: true }]);
  });
  it("never repeats an answer to somebody the guard now refuses, and doesn't look at the key before that", async () => {
    let allowed = true;
    const GUARDED = route({ guard: async () => { if (!allowed) throw new Error("FORBIDDEN"); return user; }, body: "json", once: "G", failed: "Failed" }, async () => ({ secret: 1 }));
    await GUARDED(post({}, key()));
    allowed = false;
    expect((await GUARDED(post({}, key()))).status).toBe(403);
  });
});
