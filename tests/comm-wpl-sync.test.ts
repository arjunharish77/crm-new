import { beforeEach, describe, expect, it, vi } from "vitest";

// Communications P2 WP-L: syncMessageTimeline / projectTenantMessageEvent against an in-memory
// stand-in for the tables they touch (the real SQL runs natively in
// scripts/comm-wpl-timeline-native-check.ts). Covers: one activity per message, history rows once
// per status / per provider event (a replay adds nothing), monotonic latest event and sort key,
// sender notification rules (once per message and rule, cooldown, settings off, workflow sends,
// simulator), realtime invalidation only on change, and the savepoint around the projection hook.

const notify = vi.hoisted(() => ({ createUserNotification: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/notifications", () => notify);
vi.mock("@/lib/repositories/activities-postgres", () => ({
  ensureSystemActivityType: vi.fn(async () => "type-email"),
  getObjectId: vi.fn(async () => "obj-activity"),
}));
vi.mock("@/lib/server/logger", () => ({ logEvent: vi.fn() }));

import { projectTenantMessageEvent, syncMessageTimeline } from "@/lib/server/comm-timeline";

type Ev = { id: string; source: string; type: string; bounceType: string | null; simulator: boolean; at: Date; inboxId: string | null };
type Activity = { id: string; createdAt: Date; activitySortAt: Date | null; latestEventAt: Date | null; latestEventType: string | null; outcome: string | null };

function world(over: Partial<Record<string, unknown>> = {}) {
  const state = {
    outbox: {
      id: "m1", tenantId: "t1", status: "QUEUED", deliveryState: "NONE", acceptedAt: null as Date | null, sentAt: null, createdAt: new Date("2026-12-08T10:30:00Z"),
      updatedAt: new Date("2026-12-08T10:30:00Z"), error: null as string | null, entityType: "LEAD", entityId: "lead-1", createdBy: "u-sender", actorKind: "USER",
      entryPoint: "INDIVIDUAL", sourceId: null, activityId: null as string | null, ...over,
    },
    events: [] as Ev[],
    activity: null as Activity | null,
    settings: null as Record<string, unknown> | null,
    recentNotification: false,
    notifies: [] as string[],
    savepoints: [] as string[],
    failOn: null as RegExp | null,
  };
  let n = 0;
  const query = vi.fn(async (sql: string, values: any[] = []) => {
    const text = String(sql);
    if (state.failOn?.test(text)) throw Object.assign(new Error("boom"), { code: "XX000" });
    if (/^(savepoint|release savepoint|rollback to savepoint)/.test(text)) { state.savepoints.push(text); return { rows: [], rowCount: 0 }; }
    if (text.includes('from public."CommunicationOutbox" where "tenantId" = $1 and id = $2')) return { rows: values[0] === state.outbox.tenantId && values[1] === state.outbox.id ? [state.outbox] : [] };
    if (text.includes("'LIFECYCLE', $4")) {
      if (state.events.some(e => e.source === "LIFECYCLE" && e.type === values[3])) return { rows: [] };
      state.events.push({ id: values[0], source: "LIFECYCLE", type: values[3], bounceType: null, simulator: false, at: values[5], inboxId: null });
      return { rows: [{ id: values[0] }] };
    }
    if (text.includes("'PROVIDER', $4")) {
      if (state.events.some(e => e.inboxId === values[6])) return { rows: [] };
      state.events.push({ id: values[0], source: "PROVIDER", type: values[3], bounceType: values[4], simulator: values[7], at: values[5], inboxId: values[6] });
      return { rows: [{ id: values[0] }] };
    }
    if (text.includes('from public."Activity" where id = $1')) return { rows: state.activity && state.activity.id === values[0] ? [state.activity] : [] };
    if (text.includes('from public."Lead" r')) return { rows: [{ recordId: "lead-1", userId: values[2] || "u-owner" }] };
    if (text.includes('insert into public."Activity"')) {
      state.activity = { id: values[0], createdAt: values[7], activitySortAt: null, latestEventAt: null, latestEventType: null, outcome: values[6] };
      return { rows: [state.activity] };
    }
    if (text.includes('update public."CommunicationOutbox" set "activityId"')) { state.outbox.activityId = values[0]; return { rows: [], rowCount: 1 }; }
    if (text.includes('select e."eventType" as type, e."occurredAt" as at')) {
      // 22 Dec 2026: automatic-looking opens/clicks never become the latest activity.
      if (!text.includes('t."suspectedAutomated"')) throw new Error("the latest-activity query must skip automatic opens/clicks");
      return { rows: state.events.filter(e => values[2].includes(e.type)).map(e => ({ type: e.type, at: e.at })) };
    }
    if (text.includes('update public."Activity" set outcome')) {
      const a = state.activity!;
      a.outcome = values[2]; a.latestEventAt = values[3]; a.latestEventType = values[4];
      if (values[5]) a.activitySortAt = new Date(Math.max((a.activitySortAt ?? a.createdAt).getTime(), new Date(values[5]).getTime()));
      return { rows: [], rowCount: 1 };
    }
    if (text.includes('from public."CommunicationNotificationSetting"')) return { rows: state.settings ? [state.settings] : [] };
    if (text.includes("select count(*)::int as n from public.\"CommunicationMessageEvent\"")) {
      const others = state.events.filter(e => e.id !== values[2]);
      const matches = text.includes("'COMPLAINT'") && !text.includes("'BOUNCE'") ? others.filter(e => e.type === "COMPLAINT" && !e.simulator)
        : text.includes("\"bounceType\" = 'PERMANENT'") ? others.filter(e => e.type === "BOUNCE" && e.bounceType === "PERMANENT" && !e.simulator)
          : others.filter(e => (e.source === "LIFECYCLE" && e.type === "FAILED") || (e.source === "PROVIDER" && ["REJECT", "RENDERING_FAILURE"].includes(e.type)));
      return { rows: [{ n: matches.length }] };
    }
    if (text.includes('from public."Notification"')) return { rows: state.recentNotification ? [{ "?column?": 1 }] : [] };
    if (text.includes("pg_notify")) { state.notifies.push(values[1]); return { rows: [], rowCount: 1 }; }
    n++;
    throw new Error(`unexpected SQL ${n}: ${text.slice(0, 80)}`);
  });
  return { state, client: { query } as never };
}

const bounce = (inboxId = "inbox000000000000001", bounceType: "PERMANENT" | "TRANSIENT" = "PERMANENT", at = "2026-12-08T10:32:00Z", isSimulator = false) =>
  ({ inboxId, eventType: "BOUNCE" as const, bounceType, occurredAt: new Date(at), isSimulator });

beforeEach(() => notify.createUserNotification.mockClear());

describe("syncMessageTimeline", () => {
  it("first sight: Queued history, one Email activity at the send time, a realtime signal; a rerun changes nothing", async () => {
    const { state, client } = world();
    const first = await syncMessageTimeline(client, { tenantId: "t1", outboxId: "m1" });
    expect(first).toMatchObject({ found: true, lifecycleAdded: 1, activityCreated: true });
    expect(state.activity).toMatchObject({ outcome: "QUEUED", createdAt: state.outbox.createdAt });
    expect(state.outbox.activityId).toBe(state.activity!.id);
    expect(state.notifies).toHaveLength(1);
    expect(JSON.parse(state.notifies[0])).toEqual({ t: "t1", e: "LEAD", i: "lead-1" }); // ids only, never content
    const again = await syncMessageTimeline(client, { tenantId: "t1", outboxId: "m1" });
    expect(again).toMatchObject({ lifecycleAdded: 0, activityCreated: false, activityChanged: false, providerAdded: false });
    expect(state.notifies).toHaveLength(1);
  });

  it("another workspace's message is not found", async () => {
    const { client } = world();
    expect((await syncMessageTimeline(client, { tenantId: "t2", outboxId: "m1" })).found).toBe(false);
  });

  it("a hard bounce on a user's own send: history row, BOUNCED outcome, latest event and sort key move, the sender is told once", async () => {
    const { state, client } = world({ status: "SENT", deliveryState: "BOUNCED", acceptedAt: new Date("2026-12-08T10:31:00Z") });
    const result = await syncMessageTimeline(client, { tenantId: "t1", outboxId: "m1", providerEvent: bounce() });
    expect(result.notified).toEqual(["SENDER_BOUNCE"]);
    expect(notify.createUserNotification).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: "t1", userId: "u-sender", category: "COMMUNICATIONS",
      data: expect.objectContaining({ rule: "SENDER_BOUNCE", messageRef: "m1", entityType: "LEAD", entityId: "lead-1" }),
    }), client);
    const payload = JSON.stringify((notify.createUserNotification.mock.calls[0] as unknown[])[0]);
    expect(payload).not.toMatch(/@|lead@/); // no address in the notification
    expect(state.activity).toMatchObject({ outcome: "BOUNCED", latestEventType: "BOUNCE" });
    expect(state.activity!.activitySortAt!.toISOString()).toBe("2026-12-08T10:32:00.000Z");
    expect(state.events.map(e => e.type)).toEqual(["QUEUED", "SENT", "BOUNCE"]);
    // A second permanent bounce for the same message (another inbox row): kept in history, no second notification.
    const second = await syncMessageTimeline(client, { tenantId: "t1", outboxId: "m1", providerEvent: bounce("inbox000000000000002", "PERMANENT", "2026-12-08T10:33:00Z") });
    expect(second.providerAdded).toBe(true);
    expect(second.notified).toEqual([]);
    // The same inbox row again (a replay): nothing at all.
    const replay = await syncMessageTimeline(client, { tenantId: "t1", outboxId: "m1", providerEvent: bounce("inbox000000000000002", "PERMANENT", "2026-12-08T10:33:00Z") });
    expect(replay).toMatchObject({ providerAdded: false, lifecycleAdded: 0, activityChanged: false, notified: [] });
    expect(notify.createUserNotification).toHaveBeenCalledTimes(1);
  });

  it("an older event arriving late never moves the card back", async () => {
    const { state, client } = world({ status: "SENT", deliveryState: "DELIVERED", acceptedAt: new Date("2026-12-08T10:31:00Z") });
    await syncMessageTimeline(client, { tenantId: "t1", outboxId: "m1", providerEvent: { inboxId: "inbox000000000000010", eventType: "DELIVERY", bounceType: null, occurredAt: new Date("2026-12-09T00:30:00Z"), isSimulator: false } });
    const sortAfterLatest = state.activity!.activitySortAt!.getTime();
    await syncMessageTimeline(client, { tenantId: "t1", outboxId: "m1", providerEvent: { inboxId: "inbox000000000000011", eventType: "DELIVERY", bounceType: null, occurredAt: new Date("2026-12-08T10:35:00Z"), isSimulator: false } });
    expect(state.activity!.activitySortAt!.getTime()).toBe(sortAfterLatest);
    expect(state.activity!.latestEventAt!.toISOString()).toBe("2026-12-09T00:30:00.000Z");
    expect(state.events.filter(e => e.type === "DELIVERY")).toHaveLength(2); // genuine repeats kept
  });

  it("no notification: soft bounce, simulator, workflow send, rule switched off, or within the cooldown", async () => {
    const soft = world({ status: "SENT" });
    expect((await syncMessageTimeline(soft.client, { tenantId: "t1", outboxId: "m1", providerEvent: bounce("inbox000000000000020", "TRANSIENT") })).notified).toEqual([]);
    const sim = world({ status: "SENT" });
    expect((await syncMessageTimeline(sim.client, { tenantId: "t1", outboxId: "m1", providerEvent: bounce("inbox000000000000021", "PERMANENT", "2026-12-08T10:32:00Z", true) })).notified).toEqual([]);
    const workflow = world({ status: "SENT", actorKind: "WORKFLOW", createdBy: null, entryPoint: "WORKFLOW" });
    expect((await syncMessageTimeline(workflow.client, { tenantId: "t1", outboxId: "m1", providerEvent: bounce("inbox000000000000022") })).notified).toEqual([]);
    const off = world({ status: "SENT" });
    off.state.settings = { notifySenderOnBounce: false, notifySenderOnComplaint: true, notifySenderOnFailure: true, lowCreditAlertsEnabled: true, lowCreditThreshold: 100 };
    expect((await syncMessageTimeline(off.client, { tenantId: "t1", outboxId: "m1", providerEvent: bounce("inbox000000000000023") })).notified).toEqual([]);
    const cooled = world({ status: "SENT" });
    cooled.state.recentNotification = true;
    expect((await syncMessageTimeline(cooled.client, { tenantId: "t1", outboxId: "m1", providerEvent: bounce("inbox000000000000024") })).notified).toEqual([]);
    expect(notify.createUserNotification).not.toHaveBeenCalled();
  });

  it("a failure the CRM records (FAILED) notifies the sender once, with the reason in the history", async () => {
    const { state, client } = world({ status: "FAILED", error: "CONSENT_REQUIRED" });
    expect((await syncMessageTimeline(client, { tenantId: "t1", outboxId: "m1" })).notified).toEqual(["SENDER_FAILURE"]);
    expect(state.activity!.outcome).toBe("FAILED");
    expect(state.activity!.latestEventType).toBe("FAILED");
    expect((await syncMessageTimeline(client, { tenantId: "t1", outboxId: "m1" })).notified).toEqual([]);
  });

  it("a message without a lead or opportunity gets history but no activity", async () => {
    const { state, client } = world({ entityType: null, entityId: null });
    const result = await syncMessageTimeline(client, { tenantId: "t1", outboxId: "m1" });
    expect(result).toMatchObject({ lifecycleAdded: 1, activityCreated: false });
    expect(state.activity).toBeNull();
    expect(state.notifies).toHaveLength(0);
  });
});

describe("projectTenantMessageEvent (the comm-projection hook)", () => {
  it("runs in a savepoint and releases it", async () => {
    const { state, client } = world({ status: "SENT", deliveryState: "COMPLAINED" });
    await projectTenantMessageEvent(client, { tenantId: "t1", outboxId: "m1", inboxId: "inbox000000000000030", eventType: "COMPLAINT", bounceType: null, occurredAt: new Date("2026-12-08T11:00:00Z"), isSimulator: false });
    expect(state.savepoints).toEqual(["savepoint comm_timeline", "release savepoint comm_timeline"]);
    expect(notify.createUserNotification).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ rule: "SENDER_COMPLAINT" }) }), client);
  });

  it("a timeline failure rolls back to the savepoint and never throws into the projection", async () => {
    const { state, client } = world({ status: "SENT" });
    state.failOn = /insert into public."Activity"/;
    await expect(projectTenantMessageEvent(client, { tenantId: "t1", outboxId: "m1", inboxId: "inbox000000000000031", eventType: "DELIVERY", bounceType: null, occurredAt: new Date(), isSimulator: false })).resolves.toBeUndefined();
    expect(state.savepoints).toEqual(["savepoint comm_timeline", "rollback to savepoint comm_timeline"]);
  });

  it("ignores event types it doesn't know", async () => {
    const { state, client } = world();
    await projectTenantMessageEvent(client, { tenantId: "t1", outboxId: "m1", inboxId: "inbox000000000000032", eventType: "SUBSCRIPTION", bounceType: null, occurredAt: new Date(), isSimulator: false });
    expect(state.savepoints).toEqual([]);
  });
});
