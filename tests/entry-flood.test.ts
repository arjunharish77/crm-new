import { beforeEach, describe, expect, it, vi } from "vitest";

// When a form is in a flood (ATK-03): more than 30 entries in ten minutes and five times the usual, one alert, an hour.
const redis = vi.hoisted(() => ({ count: 0 as number | null, marked: false, marks: [] as Array<[string, number]>, down: false }));
const db = vi.hoisted(() => ({ usual: 0, days: 10, asked: 0, admins: [{ id: "admin-1" }, { id: "admin-2" }], fail: false, sql: "" }));
const told = vi.hoisted(() => ({ messages: [] as Array<Record<string, any>> }));
vi.mock("@/lib/server/rate-limit", () => ({
  countInLastMinutes: async () => (redis.down ? null : redis.count), hasMark: async () => (redis.down ? null : redis.marked),
  setMark: async (key: string, seconds: number) => { if (redis.down) return null; redis.marks.push([key, seconds]); const isNew = !redis.marked; redis.marked = true; return isNew; },
}));
vi.mock("@/lib/db/query", () => ({ queryOne: async (sql: string) => { db.asked += 1; db.sql = sql; if (db.fail) throw new Error("gone"); return { usual: db.usual, days: db.days }; }, query: async () => db.admins }));
vi.mock("@/lib/server/notifications", () => ({ createUserNotification: async (input: Record<string, any>) => { told.messages.push(input); } }));
vi.mock("@/lib/server/logger", () => ({ logEvent: () => undefined }));
import { countEntry, forgetUsualForTests, isFlooded } from "@/lib/server/entry-flood";

const form = { kind: "FORM" as const, tenantId: "workspace", id: "form-1", name: "Enquiry" }, can = async () => null;
beforeEach(() => { Object.assign(redis, { count: 0, marked: false, marks: [], down: false }); Object.assign(db, { usual: 0, days: 10, asked: 0, fail: false }); told.messages = []; forgetUsualForTests(); });

describe("a flood of entries", () => {
  it("is more than 30 in ten minutes on a form that has no usual yet", async () => {
    redis.count = 30; expect(await countEntry(form, can)).toBe(false); expect(db.asked).toBe(0);
    redis.count = 31; expect(await countEntry(form, can)).toBe(true); expect(redis.marks).toEqual([["entry-flood:form:form-1", 3600]]);
  });
  it("is at least five times what the form usually gets", async () => {
    db.usual = 20; redis.count = 99; expect(await countEntry(form, can)).toBe(false);
    redis.count = 100; expect(await countEntry(form, can)).toBe(true);
    // Looked up once an hour, not for each entry.
    expect(db.asked).toBe(1);
  });
  it("takes a form with entries on one or two days for a new one", async () => { db.usual = 20; db.days = 2; redis.count = 31; expect(await countEntry(form, can)).toBe(true); });
  it("is told once to every admin, and goes on as long as it lasts", async () => {
    redis.count = 40; await countEntry(form, can); await countEntry(form, can); await countEntry(form, can);
    expect(told.messages.map(({ userId }) => userId)).toEqual(["admin-1", "admin-2"]); expect(redis.marks).toHaveLength(3);
    expect(told.messages[0]).toMatchObject({ category: "SECURITY", data: { href: "/dashboard/forms/form-1", asksForCode: true } }); expect(told.messages[0].message).toMatch(/asks every visitor for a code/);
  });
  it("says so when the form can't ask for a code", async () => {
    redis.count = 40; await countEntry(form, async () => "NO_QUESTION");
    expect(told.messages[0].message).toMatch(/can't ask visitors for a code/); expect(told.messages[0].data.asksForCode).toBe(false);
  });
  it("goes on for the rest of its hour when fewer come in", async () => { redis.marked = true; redis.count = 2; expect(await countEntry(form, can)).toBe(true); expect(redis.marks).toHaveLength(0); });
  it("never stops an entry when Redis or the database is down", async () => {
    redis.down = true; expect(await countEntry(form, can)).toBe(false); expect(await isFlooded(form)).toBe(false);
    redis.down = false; redis.count = 40; db.fail = true; expect(await countEntry(form, can)).toBe(false); expect(told.messages).toHaveLength(0);
    // The next one looks again.
    db.fail = false; expect(await countEntry(form, can)).toBe(true);
  });
});
