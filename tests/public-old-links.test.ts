import { beforeEach, describe, expect, it, vi } from "vitest";

// ATK-14 (audit of January 2027): the old links in messages that are already sent, to unsubscribe and to answer one
// question after a solved case. Real routes on a stand-in for Redis and the database; real ones: scripts/unsubscribe-smoke.ts and case-survey-smoke.ts.
const redis = vi.hoisted(() => ({ keys: new Map<string, number>() }));
const database = vi.hoisted(() => ({ lookups: 0, writes: [] as Array<[string, unknown[]]>, survey: null as Record<string, any> | null }));
vi.mock("ioredis", () => ({
  default: class {
    on() {}
    async get(key: string) { return redis.keys.has(key) ? String(redis.keys.get(key)) : null; }
    async ttl() { return 60; }
    async decr(key: string) { redis.keys.set(key, (redis.keys.get(key) ?? 0) - 1); return redis.keys.get(key); }
    async eval(_script: string, _count: number, key: string) { redis.keys.set(key, Math.max(0, (redis.keys.get(key) ?? 0) - 1)); return 1; }
    multi() {
      const steps: unknown[] = [], chain = {
        incr: (key: string) => { redis.keys.set(key, (redis.keys.get(key) ?? 0) + 1); steps.push([null, redis.keys.get(key)]); return chain; }, get: (key: string) => { steps.push([null, redis.keys.has(key) ? String(redis.keys.get(key)) : null]); return chain; },
        expire: () => { steps.push([null, 1]); return chain; }, ttl: () => { steps.push([null, 60]); return chain; }, exec: async () => steps,
      };
      return chain;
    }
  },
}));
vi.mock("@/lib/server/comm-preferences", () => ({ mirrorLegacyConsent: async () => null, mirrorLegacySuppression: async () => null }));
vi.mock("@/lib/server/marketing-journeys", () => ({ setPreferenceForRecord: async () => undefined, cancelPendingJourneyStepsForRecord: async () => undefined }));
vi.mock("@/lib/server/module-entitlements", () => ({ isModuleEnabledForTenant: async () => true, assertModuleEnabled: async () => undefined }));
vi.mock("@/lib/server/notifications", () => ({ createUserNotification: async () => undefined }));
vi.mock("@/lib/repositories/automations-postgres", () => ({ runAutomationsForEvent: async () => undefined }));
vi.mock("@/lib/db/query", () => ({
  query: async () => [], queryAsSystem: async () => [],
  // The workspace of a survey, before anything of it is read.
  queryOneAsSystem: async (_sql: string, values: any[]) => { database.lookups += 1; return database.survey?.id === values[0] ? { tenantId: database.survey!.tenantId } : null; },
  queryOne: async (sql: string, values: any[]) => {
    database.lookups += 1;
    if (sql.includes('"CommunicationOutbox"')) return String(values[0]).startsWith("known") ? { id: values[0], tenantId: "tenant-1", channel: "EMAIL", recipient: "someone@example.invalid", entityType: "LEAD", entityId: "lead-1" } : null;
    if (sql.startsWith('update "CaseSurveyResponse"')) { if (!database.survey || database.survey.respondedAt) return null; Object.assign(database.survey, { respondedAt: values[0], score: values[1], comment: values[2] }); return { ...database.survey }; }
    if (sql.includes('"CaseSurveyResponse"')) return database.survey?.id === values[0] ? { ...database.survey } : null;
    return null;
  },
  execute: async (sql: string, values: unknown[]) => { database.writes.push([sql, values]); return 1; },
}));
import { GET as loadLink, POST as unsubscribe } from "@/app/api/public/unsubscribe/[outboxId]/route";
import { GET as loadSurvey, POST as answerSurvey } from "@/app/api/public/case-surveys/[id]/route";

const ask = (address: string, body?: string) => new Request("https://crm.example.com/api/public/x", { headers: { "x-forwarded-for": address }, ...(body === undefined ? {} : { method: "POST", body }) });
const optOuts = () => database.writes.filter(([sql]) => sql.includes('insert into "CommunicationConsentHistory"')).length;
const SURVEY = "3f0c1f3e-6a34-4c53-9d3b-0a4b6a8f1c11", DAY = 86_400_000;
const sent = (daysAgo: number, more: object = {}) => { database.survey = { id: SURVEY, tenantId: "tenant-1", caseId: "case-1", caseNumber: 12, subject: "Hostel room", channel: "EMAIL", sentAt: new Date(Date.now() - daysAgo * DAY).toISOString(), respondedAt: null, score: null, comment: null, ...more }; };
beforeEach(() => { redis.keys.clear(); process.env.REDIS_URL = "redis://127.0.0.1:1/0"; Object.assign(database, { lookups: 0, writes: [], survey: null }); });

describe("the old unsubscribe link", () => {
  const link = (outboxId: string) => ({ params: Promise.resolve({ outboxId }) }), ONE_CLICK = "List-Unsubscribe=One-Click";
  it("never refuses a real one, however many a mail provider sends from one address", async () => {
    for (let turn = 0; turn < 320; turn += 1) await unsubscribe(ask("192.0.2.1", ONE_CLICK), link(`missing-${turn}`));
    for (let turn = 0; turn < 400; turn += 1) expect((await unsubscribe(ask("192.0.2.1", ONE_CLICK), link(`known-${turn}`))).status).toBe(200);
    expect(optOuts()).toBe(400);
  });
  it("counts the ids that don't exist, for the connection", async () => {
    let last = 0;
    for (let turn = 0; turn < 301; turn += 1) last = (await unsubscribe(ask("192.0.2.2", ONE_CLICK), link(`missing-${turn}`))).status;
    expect(last).toBe(429); expect((await unsubscribe(ask("192.0.2.3", ONE_CLICK), link("missing"))).status).toBe(404);
    expect([...redis.keys.keys()].join()).not.toMatch(/missing|known-/);
  });
  it("counts opening the page", async () => {
    let last = 0;
    for (let turn = 0; turn < 301; turn += 1) last = (await loadLink(ask("192.0.2.4"), link("known-1"))).status;
    expect(last).toBe(429); expect((await loadLink(ask("192.0.2.5"), link("known-1"))).status).toBe(200);
  });
  it("looks up nothing that isn't shaped like an id", async () => {
    for (const id of ["a b", "x'--", "a".repeat(65), "a\u0000b", ""]) { expect((await unsubscribe(ask("192.0.2.6", ONE_CLICK), link(id))).status).toBe(404); expect((await loadLink(ask("192.0.2.6"), link(id))).status).toBe(404); }
    expect(database.lookups).toBe(0);
  });
  it("isn't lost when much more is sent with it than needed", async () => {
    expect((await unsubscribe(ask("192.0.2.7", `${ONE_CLICK}&x=${"y".repeat(10_000)}`), link("known-1"))).status).toBe(200);
    expect(optOuts()).toBe(1);
  });
  it("says yes to the same one again and again, without writing each time", async () => {
    for (let turn = 0; turn < 50; turn += 1) expect((await unsubscribe(ask(`192.0.2.${turn}`, ONE_CLICK), link("known-1"))).status).toBe(200);
    expect(optOuts()).toBe(5);
    // Everything is more than one channel, so it is another wish.
    expect(await (await unsubscribe(ask("192.0.2.8", JSON.stringify({ scope: "ALL" })), link("known-1"))).json()).toEqual({ success: true, scope: "ALL" });
    expect(optOuts()).toBe(8);
  });
});

describe("the question after a solved case", () => {
  const link = (id = SURVEY) => ({ params: Promise.resolve({ id }) }), answer = (body: unknown, address = "192.0.2.1") => answerSurvey(ask(address, JSON.stringify(body)), link());
  it("is answered once, and gives back nothing of the workspace", async () => {
    sent(2);
    const shown = await (await loadSurvey(ask("192.0.2.1"), link())).json();
    expect(shown).toMatchObject({ caseNumber: 12, subject: "Hostel room" }); expect(shown).not.toHaveProperty("tenantId");
    const response = await answer({ score: 4, comment: "  Quick\u0000 help  " });
    expect(response.status).toBe(200); expect(Object.keys(await response.json()).sort()).toEqual(["respondedAt", "score"]);
    expect(database.survey).toMatchObject({ score: 4, comment: "Quick help" });
    const again = await answer({ score: 1 });
    expect(again.status).toBe(409); expect((await again.json()).message).toBe("This survey was answered already. Thank you."); expect(database.survey!.score).toBe(4);
  });
  it("counts once when two come at the same moment", async () => {
    sent(0);
    expect((await Promise.all([answer({ score: 5 }), answer({ score: 1 })])).map(({ status }) => status).sort()).toEqual([200, 409]);
  });
  it("takes a comment of 2,000 characters and not one more", async () => {
    sent(0);
    const long = await answer({ score: 3, comment: "a".repeat(2001) });
    expect(long.status).toBe(400); expect(await long.json()).toMatchObject({ code: "USER_MESSAGE", message: "A comment can have at most 2,000 characters. Please make it shorter." });
    expect((await answer({ score: 3, comment: `${"a".repeat(2000)}  ` })).status).toBe(200);
  });
  it("refuses what isn't an answer, and a large body", async () => {
    sent(0);
    for (const body of [null, {}, { score: 0 }, { score: 6 }, { score: "4" }, { score: 4, comment: { a: 1 } }]) expect((await answer(body)).status).toBe(400);
    expect((await answer({ score: 4, comment: "a".repeat(20_000) })).status).toBe(413);
  });
  it("closes 30 days after it was sent; an answer given before stays", async () => {
    sent(31);
    const closed = await loadSurvey(ask("192.0.2.1"), link());
    expect(closed.status).toBe(410); expect(JSON.stringify(await closed.json())).not.toContain("Hostel");
    const late = await answer({ score: 4 });
    expect(late.status).toBe(410); expect(await late.json()).toMatchObject({ errorCode: "CASE_SURVEY_ENDED", message: "This survey is closed. It could be answered for 30 days after it was sent." }); expect(database.survey!.respondedAt).toBeNull();
    sent(29); expect((await loadSurvey(ask("192.0.2.1"), link())).status).toBe(200);
    sent(90, { respondedAt: new Date().toISOString(), score: 5 }); expect((await loadSurvey(ask("192.0.2.1"), link())).status).toBe(200);
  });
  it("looks up nothing that isn't shaped like its id", async () => {
    for (const id of ["survey", "1 or 1=1", `${SURVEY}0`, "a\u0000"]) { expect((await loadSurvey(ask("192.0.2.1"), link(id))).status).toBe(404); expect((await answerSurvey(ask("192.0.2.1", '{"score":4}'), link(id))).status).toBe(404); }
    expect(database.lookups).toBe(0);
  });
  it("has a limit for a connection, apart for opening and answering", async () => {
    sent(0);
    let last = 0;
    for (let turn = 0; turn < 121; turn += 1) last = (await loadSurvey(ask("192.0.2.9"), link())).status;
    expect(last).toBe(429);
    for (let turn = 0; turn < 30; turn += 1) last = (await answer({}, "192.0.2.9")).status;
    expect(last).toBe(400); expect((await answer({ score: 4 }, "192.0.2.9")).status).toBe(429); expect((await answer({ score: 4 }, "192.0.2.10")).status).toBe(200);
  });
});
