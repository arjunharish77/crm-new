import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { QUEUE_WORK_AREAS, pauseErrorText, pauseQuestion, queueWork } from "@/app/platform-admin/jobs/words";
import { PLATFORM_ACTION_LABELS } from "@/lib/display/labels";
import { overallHealth, type SystemHealth } from "@/lib/display/system-health";
import { JOB_REGISTRY } from "@/lib/server/job-registry";
import { evaluateOpsThresholds } from "@/lib/server/ops-thresholds";
import { PLATFORM_AUDIT_ACTIONS, preparePlatformAuditRow } from "@/lib/server/platform-audit";

// Pause and resume a job queue (old checklist item 160): the rules that need no Redis and no database.
// The real thing runs in scripts/queue-pause-smoke.ts.

const mocks = vi.hoisted(() => ({
  requirePlatformAdmin: vi.fn(), requireSavedPlatformAdmin: vi.fn(), checkRateLimit: vi.fn(),
  transaction: vi.fn(), audit: vi.fn(), queryAsSystem: vi.fn(),
}));
vi.mock("@/lib/server/auth", () => ({ requirePlatformAdmin: mocks.requirePlatformAdmin }));
vi.mock("@/lib/server/platform-actor", () => ({ requireSavedPlatformAdmin: mocks.requireSavedPlatformAdmin }));
vi.mock("@/lib/server/rate-limit", async (original) => ({ ...(await original<object>()), checkRateLimit: mocks.checkRateLimit }));
vi.mock("@/lib/db/query", async (original) => ({ ...(await original<object>()), queryAsSystem: mocks.queryAsSystem }));
vi.mock("@/lib/server/platform-audit", async (original) => ({ ...(await original<object>()), withPlatformAdminTransaction: mocks.transaction, writePlatformAuditRow: mocks.audit }));

/** A queue that keeps its pause in memory, with BullMQ's method names. */
function fakeQueue(start: { paused?: boolean; held?: number; failOn?: "pause" | "resume" } = {}) {
  const notes = new Map<string, string>();
  const state = { paused: !!start.paused, calls: [] as string[] };
  const queue = {
    client: Promise.resolve({
      hget: async (_key: string, field: string) => notes.get(field) ?? null,
      hset: async (_key: string, values: Record<string, string>) => { state.calls.push("note"); for (const [field, value] of Object.entries(values)) notes.set(field, value); return 1; },
      hdel: async (_key: string, field: string) => { state.calls.push("note-removed"); notes.delete(field); return 1; },
    }),
    isPaused: async () => state.paused,
    getJobCounts: async () => ({ paused: state.paused ? start.held ?? 0 : 0 }),
    pause: async () => { if (start.failOn === "pause") throw new Error("redis down"); state.calls.push("pause"); state.paused = true; },
    resume: async () => { if (start.failOn === "resume") throw new Error("redis down"); state.calls.push("resume"); state.paused = false; },
  };
  return { queue, notes, state, deps: { queueFor: () => queue as never, notesKey: "test:notes" } };
}

const admin = { id: "admin-1", isPlatformAdmin: true };
const pause = { queue: "heavy", paused: true, reason: "Import storm from one workspace", confirmation: "PAUSE" };
const resume = { queue: "heavy", paused: false, confirmation: "RESUME" };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requirePlatformAdmin.mockResolvedValue(admin);
  mocks.requireSavedPlatformAdmin.mockResolvedValue({ id: "admin-1" });
  mocks.checkRateLimit.mockResolvedValue({ allowed: true, remaining: 19, resetSeconds: 600 });
  mocks.transaction.mockImplementation(async (_actor: unknown, _scope: unknown, work: (tx: unknown) => Promise<unknown>) => work({}));
  mocks.audit.mockResolvedValue("audit-1");
  mocks.queryAsSystem.mockResolvedValue([{ id: "admin-1", name: "Asha Admin", email: "asha@example.invalid" }]);
});

describe("pausing a queue", () => {
  it("writes the audit row first, then the note, then pauses; and says who, when and why", async () => {
    const { setQueuePaused } = await import("@/lib/server/job-queue-pause");
    const fake = fakeQueue();
    mocks.audit.mockImplementationOnce(async () => { fake.state.calls.push("audit"); return "audit-1"; });
    const state = await setQueuePaused(admin, pause, { requestId: "req-1", sourceIp: "203.0.113.9" }, fake.deps);
    expect(fake.state.calls).toEqual(["audit", "note", "pause"]);
    expect(mocks.audit).toHaveBeenCalledWith({}, expect.objectContaining({
      actor: { kind: "PLATFORM_ADMIN", userId: "admin-1" }, action: "JOB_QUEUE_PAUSED", target: { type: "JOB_QUEUE", id: "crm-jobs-heavy" },
      before: { paused: false, heldJobs: 0 }, after: { paused: true }, reason: "Import storm from one workspace", channel: "HTTP", requestId: "req-1", sourceIp: "203.0.113.9",
    }), { authorityClient: {} });
    expect(state).toMatchObject({ queue: "heavy", queueName: "crm-jobs-heavy", paused: true, reason: "Import storm from one workspace", pausedBy: { id: "admin-1", name: "Asha Admin" } });
    expect(Date.parse(state.pausedAt!)).toBeGreaterThan(Date.now() - 5000);
    expect(state.jobs).toContain("exports.process");
  });

  it("needs a platform admin, a known queue, the typed word and a reason", async () => {
    const { setQueuePaused } = await import("@/lib/server/job-queue-pause");
    const fake = fakeQueue();
    const refused = async (actor: typeof admin | { id: string }, body: unknown, code: string) => expect(setQueuePaused(actor as never, body, {}, fake.deps)).rejects.toMatchObject({ code });
    await refused({ id: "user-1" }, pause, "FORBIDDEN");
    await refused(admin, null, "INVALID_INPUT");
    await refused(admin, { ...pause, queue: "crm-jobs-heavy" }, "INVALID_INPUT");
    await refused(admin, { ...pause, extra: true }, "INVALID_INPUT");
    await refused(admin, { ...pause, confirmation: "pause" }, "CONFIRMATION_MISMATCH");
    await refused(admin, { ...pause, confirmation: "RESUME" }, "CONFIRMATION_MISMATCH");
    await refused(admin, { ...pause, reason: "  ok " }, "INVALID_INPUT");
    await refused(admin, { queue: "heavy", paused: true, confirmation: "PAUSE" }, "INVALID_INPUT");
    await refused(admin, { ...pause, reason: "x".repeat(501) }, "INVALID_INPUT");
    expect(fake.state.calls).toEqual([]);
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("refuses a queue that is already in that state", async () => {
    const { setQueuePaused } = await import("@/lib/server/job-queue-pause");
    await expect(setQueuePaused(admin, pause, {}, fakeQueue({ paused: true }).deps)).rejects.toMatchObject({ code: "QUEUE_UNCHANGED", status: 409 });
    await expect(setQueuePaused(admin, resume, {}, fakeQueue().deps)).rejects.toMatchObject({ code: "QUEUE_UNCHANGED" });
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("changes nothing in Redis when the audit row is refused", async () => {
    const { setQueuePaused } = await import("@/lib/server/job-queue-pause");
    const fake = fakeQueue();
    mocks.audit.mockRejectedValueOnce(new Error("FORBIDDEN"));
    await expect(setQueuePaused(admin, pause, {}, fake.deps)).rejects.toThrow("FORBIDDEN");
    expect(fake.state).toMatchObject({ paused: false, calls: [] });
  });

  it("puts the queue back when the transaction fails after the pause", async () => {
    const { setQueuePaused } = await import("@/lib/server/job-queue-pause");
    const fake = fakeQueue();
    mocks.transaction.mockImplementationOnce(async (_actor: unknown, _scope: unknown, work: (tx: unknown) => Promise<unknown>) => { await work({}); throw new Error("commit failed"); });
    await expect(setQueuePaused(admin, pause, {}, fake.deps)).rejects.toThrow("commit failed");
    expect(fake.state.paused).toBe(false);
    expect(fake.notes.size).toBe(0);
  });

  it("says the queue couldn't be changed when Redis fails, and keeps no half pause", async () => {
    const { setQueuePaused } = await import("@/lib/server/job-queue-pause");
    const fake = fakeQueue({ failOn: "pause" });
    await expect(setQueuePaused(admin, pause, {}, fake.deps)).rejects.toMatchObject({ code: "QUEUE_STORE_UNAVAILABLE", status: 503 });
    expect(fake.state.paused).toBe(false);
    expect(fake.notes.size).toBe(0);
  });

  it("resuming needs the typed word, no reason; the audit row names who had paused it", async () => {
    const { setQueuePaused } = await import("@/lib/server/job-queue-pause");
    const fake = fakeQueue({ paused: true, held: 3 });
    fake.notes.set("heavy", JSON.stringify({ by: "admin-2", at: "2026-12-25T10:00:00.000Z", reason: "earlier" }));
    await expect(setQueuePaused(admin, { ...resume, confirmation: "PAUSE" }, {}, fake.deps)).rejects.toMatchObject({ code: "CONFIRMATION_MISMATCH" });
    const state = await setQueuePaused(admin, resume, {}, fake.deps);
    expect(fake.state.calls).toEqual(["resume", "note-removed"]);
    expect(mocks.audit).toHaveBeenCalledWith({}, expect.objectContaining({
      action: "JOB_QUEUE_RESUMED", before: { paused: true, heldJobs: 3 }, after: { paused: false }, reason: null,
      metadata: { queueClass: "heavy", pausedBy: "admin-2", pausedAt: "2026-12-25T10:00:00.000Z" },
    }), { authorityClient: {} });
    expect(state).toMatchObject({ paused: false, pausedAt: null, pausedBy: null, reason: null, held: 0 });
  });

  it("reads every queue; one that can't be read is 'not known', never 'running'", async () => {
    const { getQueuePauseStates, parsePauseNote } = await import("@/lib/server/job-queue-pause");
    const paused = fakeQueue({ paused: true, held: 2 });
    paused.notes.set("ml", "not json");
    const states = await getQueuePauseStates({ queueFor: (queueClass) => { if (queueClass === "realtime") throw new Error("no redis"); return paused.queue as never; }, notesKey: "test:notes" });
    expect(states.map((state) => [state.queue, state.paused, state.held])).toEqual([["realtime", null, null], ["operational", true, 2], ["heavy", true, 2], ["ml", true, 2]]);
    // paused, but the note is missing or unreadable: paused with nobody recorded
    expect(states[3]).toMatchObject({ paused: true, pausedAt: null, pausedBy: null, reason: null });
    expect(parsePauseNote(null)).toBeNull();
    expect(parsePauseNote('{"by":"a","at":"never"}')).toBeNull();
    expect(parsePauseNote('{"by":"a","at":"2026-12-25T10:00:00.000Z"}')).toEqual({ by: "a", at: "2026-12-25T10:00:00.000Z", reason: "" });
  });

  it("without Redis nothing can be paused and every state is 'not known'", async () => {
    const { getQueuePauseStates, setQueuePaused } = await import("@/lib/server/job-queue-pause");
    const before = process.env.REDIS_URL;
    delete process.env.REDIS_URL;
    try {
      expect((await getQueuePauseStates()).map((state) => state.paused)).toEqual([null, null, null, null]);
      await expect(setQueuePaused(admin, pause)).rejects.toMatchObject({ code: "QUEUE_STORE_UNAVAILABLE" });
      expect(mocks.audit).not.toHaveBeenCalled();
    } finally {
      if (before !== undefined) process.env.REDIS_URL = before;
    }
  });
});

describe("POST and GET /api/platform-admin/jobs/queues", () => {
  const call = async (method: "GET" | "POST", body?: unknown) => {
    const route = await import("@/app/api/platform-admin/jobs/queues/route");
    const request = new Request("http://localhost/api/platform-admin/jobs/queues", { method, ...(method === "POST" ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}) });
    return method === "GET" ? route.GET(request) : route.POST(request);
  };

  it("refuses signed-out callers, workspace users and revoked admins before reading the body", async () => {
    for (const method of ["GET", "POST"] as const) {
      mocks.requirePlatformAdmin.mockRejectedValueOnce(new Error("UNAUTHORIZED"));
      expect((await call(method, "not json")).status).toBe(401);
      mocks.requirePlatformAdmin.mockRejectedValueOnce(new Error("FORBIDDEN"));
      expect((await call(method, "not json")).status).toBe(403);
    }
    mocks.requireSavedPlatformAdmin.mockRejectedValueOnce(new Error("FORBIDDEN"));
    expect((await call("POST", pause)).status).toBe(403);
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("answers 400 for a bad body and 429 when changed too often", async () => {
    const before = process.env.REDIS_URL;
    process.env.REDIS_URL = "redis://127.0.0.1:1";
    try {
      const bad = await call("POST", "not json");
      expect([bad.status, await bad.json()]).toEqual([400, { code: "INVALID_INPUT" }]);
      expect((await call("POST", { ...pause, confirmation: "yes" })).status).toBe(400);
    } finally {
      if (before === undefined) delete process.env.REDIS_URL; else process.env.REDIS_URL = before;
    }
    mocks.checkRateLimit.mockResolvedValueOnce({ allowed: false, remaining: 0, resetSeconds: 120 });
    const limited = await call("POST", pause);
    expect([limited.status, limited.headers.get("Retry-After")]).toEqual([429, "120"]);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith({ key: "platform-queue-pause:admin-1", limit: 20, windowSeconds: 600 });
  });

  it("exports only the HTTP handlers and the route setting", () => {
    const source = readFileSync("src/app/api/platform-admin/jobs/queues/route.ts", "utf8");
    expect([...source.matchAll(/^export (?:async function|const) (\w+)/gm)].map((match) => match[1]).sort()).toEqual(["GET", "POST", "dynamic"]);
  });
});

describe("a pause is never silent", () => {
  it("the audit log knows both actions; a pause can't be written without a reason", () => {
    expect(PLATFORM_AUDIT_ACTIONS.JOB_QUEUE_PAUSED).toEqual({ actors: ["PLATFORM_ADMIN"], tenant: "forbidden", reason: true, fields: ["paused", "heldJobs"] });
    expect(PLATFORM_AUDIT_ACTIONS.JOB_QUEUE_RESUMED).toEqual({ actors: ["PLATFORM_ADMIN"], tenant: "forbidden", fields: ["paused", "heldJobs"] });
    const entry = { actor: { kind: "PLATFORM_ADMIN" as const, userId: "admin-1" }, action: "JOB_QUEUE_PAUSED", target: { type: "JOB_QUEUE", id: "crm-jobs-heavy" }, channel: "HTTP" as const, after: { paused: true, secretToken: "x" } };
    expect(() => preparePlatformAuditRow(entry)).toThrow("PLATFORM_AUDIT_REASON_REQUIRED");
    expect(preparePlatformAuditRow({ ...entry, reason: "Import storm" })).toMatchObject({ action: "JOB_QUEUE_PAUSED", targetType: "JOB_QUEUE", targetId: "crm-jobs-heavy", after: { paused: true } });
    expect(PLATFORM_ACTION_LABELS.JOB_QUEUE_PAUSED).toBe("Job queue paused");
    expect(PLATFORM_ACTION_LABELS.JOB_QUEUE_RESUMED).toBe("Job queue resumed");
  });

  it("the ops check reports a paused queue on every run", () => {
    const healthy = {
      worker: "ok",
      queues: { realtime: { waiting: 0 }, operational: { waiting: 0 }, heavy: { waiting: 0 }, ml: { waiting: 0 } },
      deadLetters24h: 0, outboxOverdue: 0, webhookOutboxOverdue: 0, platformAlertBacklog: 0,
    };
    expect(evaluateOpsThresholds({ ...healthy, pausedQueues: { realtime: false, operational: false, heavy: true, ml: null } }).breaches).toEqual(["queue:heavy:paused"]);
    expect(evaluateOpsThresholds({ ...healthy, pausedQueues: { realtime: false, operational: false, heavy: false, ml: false } })).toEqual({ ok: true, breaches: [] });
    expect(evaluateOpsThresholds({ ...healthy, pausedQueues: null })).toEqual({ ok: true, breaches: [] });
    // the host check only passes on reasons made of these characters (deploy/vps/scripts/ops-check.sh)
    expect("queue:heavy:paused").toMatch(/^[A-Za-z0-9:._>%/-]+$/);
    expect(readFileSync("scripts/ops/ops-metrics.ts", "utf8")).toContain("pausedQueues: paused");
  });

  it("the health page never says 'All good' while a queue is paused", () => {
    const good: SystemHealth = {
      status: "ok", database: "ok", redis: "ok", worker: "ok", version: "sha-test",
      heartbeats: { realtime: "2026-12-25T10:00:00Z", operational: "2026-12-25T10:00:00Z", heavy: "2026-12-25T10:00:00Z", ml: "2026-12-25T10:00:00Z" },
      queues: { realtime: {}, operational: {}, heavy: {}, ml: {} }, failedLastDay: 0,
    };
    expect(overallHealth(good).label).toBe("All good");
    expect(overallHealth({ ...good, pausedQueues: [] }).label).toBe("All good");
    expect(overallHealth({ ...good, pausedQueues: ["heavy"] })).toEqual({ label: "Needs attention", tone: "warning", reasons: ["The heavy (exports, imports, reports) queue is paused: its jobs wait until someone resumes it."] });
  });

  it("the public health answer keeps its fields and adds the paused queues last", () => {
    const source = readFileSync("src/lib/server/system-health.ts", "utf8");
    const summary = source.slice(source.indexOf("export async function healthSummary"));
    // the uptime monitor looks for "status":"ok" and the deploy script reads database and redis: a pause changes neither
    expect(summary).toMatch(/status: database !== "ok" \? "down" : ok && worker\.status !== "stale" \? "ok" : "degraded",/);
    expect(summary.indexOf("pausedQueues:")).toBeGreaterThan(summary.indexOf("timestamp:"));
  });
});

describe("the question before a pause", () => {
  it("has words for the work of every job in the registry", () => {
    // A job whose first part has no entry still shows (in its own words); this keeps the list complete.
    for (const name of Object.keys(JOB_REGISTRY)) expect(QUEUE_WORK_AREAS, name).toContain(name.split(".")[0]);
    expect(queueWork(["exports.process", "imports.process", "reports.processSchedules", "exports.processExpiry"])).toEqual(["exports", "imports", "scheduled reports"]);
    expect(queueWork(["brandNew.thing"])).toEqual(["brand new"]);
  });

  it("says what waits, what is special about the queue, and what is never affected", () => {
    const heavy = pauseQuestion("heavy", ["exports.process", "imports.process"]);
    expect(heavy).toContain("Jobs that are running finish.");
    expect(heavy).toContain("Waits meanwhile: exports, imports.");
    expect(heavy).toContain("Sign-in, password and security emails are not affected.");
    expect(heavy).toContain("Monitoring reports the pause until the queue is resumed.");
    expect(pauseQuestion("realtime", ["communications.processDue"])).toContain("also use the Communications emergency stop");
    expect(pauseQuestion("operational", [])).toContain("email reputation guard");
  });

  it("turns the server's codes into sentences", () => {
    expect(pauseErrorText({ body: { code: "QUEUE_STORE_UNAVAILABLE" } })).toContain("Redis isn't answering");
    expect(pauseErrorText({ body: { code: "QUEUE_UNCHANGED" } })).toContain("already in that state");
    expect(pauseErrorText(new Error("boom"))).toBe("Something went wrong. Try again.");
  });

  it("the page asks for a reason and the typed word, and resumes the same way", () => {
    const page = readFileSync("src/app/platform-admin/jobs/page.tsx", "utf8");
    expect(page).toContain('typedConfirmation: pausing ? "PAUSE" : "RESUME"');
    expect(page).toContain("required: pausing");
    expect(page).toContain('"/platform-admin/jobs/queues"');
    expect(page).toContain("useAbortableRequest");
  });
});
