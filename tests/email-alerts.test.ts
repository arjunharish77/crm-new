import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ rows: vi.fn(), tell: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ queryAsSystem: mocks.rows }));
vi.mock("@/lib/server/notifications", () => ({ createPlatformAdminNotification: mocks.tell }));
vi.mock("@/lib/server/comm-platform-health", () => ({ getCommunicationsPlatformHealth: vi.fn() }));
vi.mock("@/lib/server/job-queue", () => ({ getQueueByClass: vi.fn() }));

import { resolveNotificationLink } from "@/components/layout/notification-bell";
import { emailProblems, nextEmailAlerts, urgentEmailReasons, type EmailAlertState, type EmailHealthNumbers } from "@/lib/communication-reports/problems";
import { processEmailAlerts, type EmailAlertStore } from "@/lib/server/email-alerts";
import { evaluateOpsThresholds } from "@/lib/server/ops-thresholds";

const MINUTE = 60_000;
const health = (over: Partial<EmailHealthNumbers> = {}): EmailHealthNumbers => ({
  emergencyStop: false,
  service: { readable: true, heartbeats: [{ worker: "comm-sender", status: "FRESH" }, { worker: "comm-events", status: "STALE" }] },
  queues: [], quota: { usagePercent: 10, accountPaused: false },
  quarantine: { projectionQuarantined: 0, projectionFailed: 0 }, stuck: { tenant: null, platform: null }, reconciliation: null, ...over,
});
const codes = (over: Partial<EmailHealthNumbers>) => emailProblems(health(over)).map((problem) => problem.code);
const waiting = (key: string, age: number, count = 3) => ({ queues: [{ key, count, oldestAgeMs: age * MINUTE }] });

describe("what counts as an email problem", () => {
  it("finds nothing when email runs, or was never set up", () => {
    expect(codes({})).toEqual([]);
    expect(codes({ service: { readable: true, heartbeats: [] }, quota: null })).toEqual([]);
  });

  it("tells a service that stopped from one part that stopped", () => {
    expect(codes({ service: { readable: true, heartbeats: [{ worker: "comm-sender", status: "DOWN" }] } })).toEqual(["SERVICE_SILENT"]);
    const part = (worker: string) => emailProblems(health({ service: { readable: true, heartbeats: [{ worker, status: "DOWN" }, { worker: "other", status: "FRESH" }] } }))[0];
    expect(part("comm-sender")).toMatchObject({ code: "PART_SILENT", urgent: true, message: "Not reporting in for more than 5 minutes: the part that sends email." });
    expect(part("comm-events").urgent).toBe(false);
  });

  it("waits a quarter of an hour before it calls email late", () => {
    expect(codes(waiting("platformIntents", 14))).toEqual([]);
    expect(emailProblems(health(waiting("platformIntents", 15, 1)))[0]).toMatchObject({ code: "SIGN_IN_WAITING", urgent: true, message: expect.stringContaining("1 sign-in or system email waits, the oldest for 15 minutes") });
    expect(emailProblems(health(waiting("tenantIntents", 180)))[0].message).toBe("3 emails wait for the email service, the oldest for 3 hours.");
  });

  it("counts sign-in email that ran out of time, once when some is waiting as well", () => {
    expect(emailProblems(health({ signInExpired: 2 }))).toMatchObject([{ code: "SIGN_IN_WAITING", urgent: true, message: expect.stringContaining("2 sign-in and system emails ran out of time") }]);
    expect(codes({ signInExpired: 2, ...waiting("platformIntents", 20) })).toEqual(["SIGN_IN_WAITING"]);
  });

  it("doesn't call email late that waits because of the emergency stop, except sign-in email", () => {
    expect(codes({ emergencyStop: true, ...waiting("tenantIntents", 60) })).toEqual([]);
    expect(codes({ emergencyStop: true, ...waiting("legacyOutbox", 60) })).toEqual([]);
    expect(codes({ emergencyStop: true, ...waiting("platformIntents", 60) })).toEqual(["SIGN_IN_WAITING"]);
  });

  it("warns from 90% of the daily limit and is urgent from 95%", () => {
    const limit = (usagePercent: number | null) => emailProblems(health({ quota: { usagePercent, accountPaused: false } })).map((problem) => problem.urgent);
    expect([limit(null), limit(89.9), limit(90), limit(95)]).toEqual([[], [], [false], [true]]);
  });

  it("names the rest without urgency", () => {
    const rest = emailProblems(health({
      quarantine: { projectionQuarantined: 1, projectionFailed: 1 }, reconciliation: { mismatchCount: 1 },
      stuck: { tenant: { unknownAcceptanceOverAnHour: 1, needsManualDecision: 2 }, platform: { unknownAcceptanceOverAnHour: 0, needsManualDecision: 1 } },
    }));
    expect(rest.map((problem) => problem.code)).toEqual(["NEEDS_DECISION", "NO_ANSWER", "REPORTS_SET_ASIDE", "CREDITS_DIFFER"]);
    expect(rest.some((problem) => problem.urgent)).toBe(false);
    expect(rest[0].message).toContain("3 emails were sent");
  });

  it("gives the server check only the urgent ones, in the form its script lets through", () => {
    const bad = health({ ...waiting("platformIntents", 20), quota: { usagePercent: 91, accountPaused: true } });
    expect(urgentEmailReasons(bad)).toEqual(["email:sending-paused", "email:sign-in-waiting"]);
    for (const reason of urgentEmailReasons(bad)) expect(reason).toMatch(/^[A-Za-z0-9:._>%/-]+$/);
    const metrics = { worker: "ok", queues: {}, deadLetters24h: 0, outboxOverdue: 0, webhookOutboxOverdue: 0, platformAlertBacklog: 0 };
    expect(evaluateOpsThresholds({ ...metrics, emailProblems: [] }).ok).toBe(true);
    expect(evaluateOpsThresholds({ ...metrics, emailProblems: ["email:sending-paused"] }).breaches).toEqual(["email:sending-paused"]);
    expect(evaluateOpsThresholds({ ...metrics, emailProblems: null }).breaches).toEqual(["metric:emailProblems:unreadable"]);
  });
});

describe("when a notice goes out", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 28, 6, minute));
  const run = (steps: Array<{ minute: number; bad: boolean }>, over: Partial<EmailHealthNumbers> = waiting("tenantIntents", 20)) => {
    let state: EmailAlertState = {};
    return steps.map(({ minute, bad }) => {
      const answer = nextEmailAlerts(state, bad ? emailProblems(health(over)) : [], at(minute));
      state = answer.state;
      return answer.notices.map((notice) => notice.title);
    });
  };
  const late = "Workspace emails aren't leaving";

  it("tells nobody about one bad check", () => {
    expect(run([{ minute: 0, bad: true }, { minute: 5, bad: false }, { minute: 10, bad: true }, { minute: 15, bad: false }])).toEqual([[], [], [], []]);
  });

  it("tells once, then once more when two checks didn't find it", () => {
    expect(run([0, 5, 10, 15].map((minute) => ({ minute, bad: true })).concat([20, 25, 30].map((minute) => ({ minute, bad: false })))))
      .toEqual([[], [late], [], [], [], [`No longer the case: ${late}`], []]);
  });

  it("doesn't say it's over because of one good check in between", () => {
    expect(run([{ minute: 0, bad: true }, { minute: 5, bad: true }, { minute: 10, bad: false }, { minute: 15, bad: true }, { minute: 20, bad: false }])).toEqual([[], [late], [], [], []]);
  });

  it("repeats an urgent one after a day, and no other", () => {
    const day = 24 * 60;
    const steps = [0, 5, day, day + 5, day + 10].map((minute) => ({ minute, bad: true }));
    expect(run(steps)).toEqual([[], [late], [], [`Still not solved: ${late}`], []]);
    expect(run(steps, { reconciliation: { mismatchCount: 1 } })).toEqual([[], ["Email credits don't add up"], [], [], []]);
  });
});

describe("the job", () => {
  let saved: EmailAlertState;
  const store: EmailAlertStore = { read: async () => saved, write: async (state) => { saved = state; } };
  const check = (numbers: EmailHealthNumbers) => processEmailAlerts({ store, health: (async () => numbers) as never });
  beforeEach(() => {
    vi.resetAllMocks();
    saved = {};
    mocks.rows.mockResolvedValue([{ id: "a" }, { id: "b" }]);
  });

  it("tells every Super Admin, with a link to Email health", async () => {
    const bad = health(waiting("platformIntents", 20));
    await check(bad);
    expect(mocks.tell).not.toHaveBeenCalled();
    expect(await check(bad)).toEqual({ problems: 1, notices: 1 });
    expect(mocks.tell.mock.calls.map(([input]) => input.userId)).toEqual(["a", "b"]);
    expect(resolveNotificationLink(mocks.tell.mock.calls[0][0].data)).toBe("/platform-admin/communications/health");
  });

  it("uses the same id again when a check is repeated after a crash", async () => {
    const bad = health(waiting("platformIntents", 20));
    await check(bad);
    const before = saved;
    await check(bad);
    saved = before;
    await check(bad);
    const ids = mocks.tell.mock.calls.map((call) => call[2]);
    expect(ids.slice(0, 2)).toEqual(ids.slice(2));
    expect(new Set(ids).size).toBe(2);
  });

  it("says that the state can't be read, and keeps what it can't judge then", async () => {
    const paused = health({ quota: { usagePercent: 10, accountPaused: true } });
    await check(paused);
    await check(paused);
    mocks.tell.mockClear();
    const unreadable = health({ service: { readable: false, installed: true, heartbeats: null }, quota: { usagePercent: null, accountPaused: false } });
    for (let time = 0; time < 3; time += 1) await check(unreadable);
    expect(mocks.tell.mock.calls.map(([input]) => input.title)).toEqual(Array(2).fill("The state of the email service can't be read"));
    expect(saved.SENDING_PAUSED).toMatchObject({ clear: 0 });
  });

  it("still judges the CRM's own waiting email then, and says nothing where the service was never set up", async () => {
    const unreadable = (installed: boolean, over = {}) => health({ service: { readable: false, installed, heartbeats: null }, quota: null, ...over });
    expect(emailProblems(unreadable(true, waiting("platformIntents", 20))).map((problem) => problem.code)).toEqual(["STATE_UNREADABLE", "SIGN_IN_WAITING"]);
    expect(emailProblems(unreadable(false))).toEqual([]);
  });

  it("leaves out the list per workspace, which it doesn't need", async () => {
    const read = vi.fn(async () => health());
    await processEmailAlerts({ store, health: read as never });
    expect(read).toHaveBeenCalledWith({ workspaces: false });
  });
});
