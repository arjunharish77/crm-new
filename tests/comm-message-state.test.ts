import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import {
  applyAttemptOutcome,
  canTransition,
  COMM_ATTEMPT_OUTCOMES,
  COMM_BOUNCE_TYPES,
  COMM_DELIVERY_STATES,
  COMM_MESSAGE_STATUSES,
  COMM_PROVIDER_EVENT_TYPES,
  deliveryRank,
  deliveryStateForEvent,
  isAccepted,
  isDelivered,
  isSimulatorAddress,
  isSimulatorRecipientDomain,
  isTerminalStatus,
  joinDeliveryState,
  projectProviderEvent,
  suppressionForEvent,
  type CommBounceType,
  type CommDeliveryState,
  type CommMessageStatus,
  type CommNormalizedEvent,
  type CommProjectionState,
  type CommProviderEventType,
} from "@/lib/server/comm-message-state";

const ROOT = join(__dirname, "..");
const lifecycleSql = readFileSync(join(ROOT, "migrations/0171_communication_lifecycle_platform_intents.sql"), "utf8");
const commSql = readFileSync(join(ROOT, "migrations/0172_comm_service_schema.sql"), "utf8");

const t = (minute: number) => new Date(Date.UTC(2026, 11, 13, 10, minute, 0));
const ev = (eventType: CommProviderEventType, minute: number, extra: Partial<CommNormalizedEvent> = {}): CommNormalizedEvent => ({
  eventType,
  bounceType: eventType === "BOUNCE" ? "PERMANENT" : null,
  occurredAt: t(minute),
  isSimulator: false,
  ...extra,
});
const sent = (over: Partial<CommProjectionState> = {}): CommProjectionState => ({
  status: "SENT", deliveryState: "NONE", acceptedAt: t(0), latestEventAt: null, latestEventType: null, ...over,
});
function fold(start: CommProjectionState, events: CommNormalizedEvent[]) {
  return events.reduce((state, event) => {
    const result = projectProviderEvent(state, event, { alreadyProjected: false });
    if (result.kind !== "APPLIED") throw new Error(`unexpected ${result.kind}`);
    return result.state;
  }, start);
}
function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]));
}
// Values of a `col in ('A', 'B')` CHECK in a migration.
function sqlList(sql: string, pattern: RegExp): string[] {
  const match = sql.match(pattern);
  if (!match) throw new Error(`pattern not found: ${pattern}`);
  return [...match[1].matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]);
}

describe("lists match the database CHECK constraints (migrations 0171/0172)", () => {
  it("event types", () => {
    expect(sqlList(commSql, /"eventType" text not null check \("eventType" in \(([^)]*)\)\)/)).toEqual([...COMM_PROVIDER_EVENT_TYPES]);
    expect(sqlList(lifecycleSql, /"latestEventType" is null or "latestEventType" in \(([^)]*)\)/)).toEqual([...COMM_PROVIDER_EVENT_TYPES]);
    expect(sqlList(lifecycleSql, /"latestEventType" text check \("latestEventType" in \(([^)]*)\)\)/)).toEqual([...COMM_PROVIDER_EVENT_TYPES]);
  });
  it("bounce types, delivery states, platform statuses and attempt outcomes", () => {
    expect(sqlList(commSql, /"bounceType" text check \("bounceType" in \(([^)]*)\)\)/)).toEqual([...COMM_BOUNCE_TYPES]);
    expect(sqlList(lifecycleSql, /"deliveryState" is null or "deliveryState" in \(([^)]*)\)/)).toEqual([...COMM_DELIVERY_STATES]);
    expect(sqlList(lifecycleSql, /"deliveryState" text not null default 'NONE' check \("deliveryState" in \(([^)]*)\)\)/)).toEqual([...COMM_DELIVERY_STATES]);
    expect(new Set(sqlList(lifecycleSql, /check \(status in \(('QUEUED'[^)]*)\)\)/))).toEqual(new Set(COMM_MESSAGE_STATUSES));
    expect(sqlList(commSql, /outcome text not null check \(outcome in \(([^)]*)\)\)/)).toEqual([...COMM_ATTEMPT_OUTCOMES]);
  });
  it("the outbox status check gains exactly UNKNOWN_ACCEPTANCE and EXPIRED on top of the legacy six", () => {
    expect(lifecycleSql).toMatch(/allowed := allowed \|\| 'UNKNOWN_ACCEPTANCE'::text/);
    expect(lifecycleSql).toMatch(/allowed := allowed \|\| 'EXPIRED'::text/);
    expect(new Set([...COMM_MESSAGE_STATUSES].filter((s) => !["UNKNOWN_ACCEPTANCE", "EXPIRED"].includes(s)))).toEqual(
      new Set(["QUEUED", "SENDING", "SENT", "FAILED", "SUPPRESSED", "CANCELLED"]),
    );
  });
  it("the database recognises the simulator domain the same way", () => {
    expect(commSql).toContain(`"isSimulator" = ("recipientDomain" = 'simulator.amazonses.com')`);
  });
});

describe("delivery state lattice", () => {
  it("ranks ascend in the documented order", () => {
    expect(COMM_DELIVERY_STATES.map(deliveryRank)).toEqual([0, 1, 2, 3, 4, 5]);
  });
  it("join is idempotent, commutative and associative for every pair and triple", () => {
    for (const a of COMM_DELIVERY_STATES) {
      expect(joinDeliveryState(a, a)).toBe(a);
      for (const b of COMM_DELIVERY_STATES) {
        expect(joinDeliveryState(a, b)).toBe(joinDeliveryState(b, a));
        expect(deliveryRank(joinDeliveryState(a, b))).toBe(Math.max(deliveryRank(a), deliveryRank(b)));
        for (const c of COMM_DELIVERY_STATES) {
          expect(joinDeliveryState(joinDeliveryState(a, b), c)).toBe(joinDeliveryState(a, joinDeliveryState(b, c)));
        }
      }
    }
  });
  it("maps every event type", () => {
    const expected: Record<CommProviderEventType, CommDeliveryState> = {
      SEND: "NONE", DELIVERY_DELAY: "DELAYED", REJECT: "REJECTED", RENDERING_FAILURE: "REJECTED", BOUNCE: "BOUNCED", DELIVERY: "DELIVERED", COMPLAINT: "COMPLAINED",
    };
    for (const type of COMM_PROVIDER_EVENT_TYPES) expect(deliveryStateForEvent(type)).toBe(expected[type]);
  });
  it("delivered means DELIVERED or COMPLAINED only", () => {
    expect(COMM_DELIVERY_STATES.filter(isDelivered)).toEqual(["DELIVERED", "COMPLAINED"]);
  });
});

describe("lifecycle transitions", () => {
  it("terminal statuses have no exits", () => {
    for (const from of COMM_MESSAGE_STATUSES) {
      if (!isTerminalStatus(from)) continue;
      for (const to of COMM_MESSAGE_STATUSES) expect(canTransition(from, to)).toBe(false);
    }
    expect(COMM_MESSAGE_STATUSES.filter(isTerminalStatus)).toEqual(["SENT", "FAILED", "SUPPRESSED", "CANCELLED", "EXPIRED"]);
  });
  it("UNKNOWN_ACCEPTANCE is never re-queued or re-sent", () => {
    expect(canTransition("UNKNOWN_ACCEPTANCE", "QUEUED")).toBe(false);
    expect(canTransition("UNKNOWN_ACCEPTANCE", "SENDING")).toBe(false);
    expect(["SENT", "FAILED", "EXPIRED"].every((to) => canTransition("UNKNOWN_ACCEPTANCE", to as CommMessageStatus))).toBe(true);
  });
  it("only a claimed message reaches the provider-side states", () => {
    for (const to of ["SENT", "UNKNOWN_ACCEPTANCE"] as const) {
      expect(COMM_MESSAGE_STATUSES.filter((from) => canTransition(from, to))).toEqual(to === "SENT" ? ["SENDING", "UNKNOWN_ACCEPTANCE"] : ["SENDING"]);
    }
    expect(canTransition("QUEUED", "SENT")).toBe(false);
  });
  it("no self-transitions", () => {
    for (const status of COMM_MESSAGE_STATUSES) expect(canTransition(status, status)).toBe(false);
  });
});

describe("attempt outcomes", () => {
  const base = { status: "SENDING" as CommMessageStatus, attempts: 1, maxAttempts: 5, retryAt: t(5), expiresAt: t(30) };
  it("acceptance is SENT, which is not delivery", () => {
    const result = applyAttemptOutcome({ ...base, outcome: "ACCEPTED" });
    expect(result).toEqual({ kind: "APPLIED", status: "SENT", accepted: true, retryAt: null });
    expect(isAccepted("SENT")).toBe(true);
    expect(isDelivered(sent().deliveryState)).toBe(false);
  });
  it("permanent rejection fails, unknown acceptance is held", () => {
    expect(applyAttemptOutcome({ ...base, outcome: "REJECTED" })).toMatchObject({ status: "FAILED", accepted: false });
    expect(applyAttemptOutcome({ ...base, outcome: "UNKNOWN_ACCEPTANCE" })).toMatchObject({ status: "UNKNOWN_ACCEPTANCE", retryAt: null });
  });
  it("transient retries only before expiry and within the attempt budget", () => {
    expect(applyAttemptOutcome({ ...base, outcome: "TRANSIENT" })).toEqual({ kind: "APPLIED", status: "QUEUED", accepted: false, retryAt: t(5) });
    expect(applyAttemptOutcome({ ...base, outcome: "TRANSIENT", retryAt: t(30) })).toMatchObject({ status: "EXPIRED" });
    expect(applyAttemptOutcome({ ...base, outcome: "TRANSIENT", attempts: 5 })).toMatchObject({ status: "FAILED" });
    expect(applyAttemptOutcome({ ...base, outcome: "TRANSIENT", expiresAt: null })).toMatchObject({ status: "QUEUED" });
  });
  it("is refused unless the message is SENDING (stale or duplicate report)", () => {
    for (const status of COMM_MESSAGE_STATUSES.filter((s) => s !== "SENDING")) {
      for (const outcome of COMM_ATTEMPT_OUTCOMES) expect(applyAttemptOutcome({ ...base, status, outcome })).toEqual({ kind: "REFUSED", reason: "NOT_SENDING" });
    }
  });
  it("every applied status is a permitted transition from SENDING", () => {
    for (const outcome of COMM_ATTEMPT_OUTCOMES) {
      for (const variant of [base, { ...base, attempts: 5 }, { ...base, retryAt: t(40) }]) {
        const result = applyAttemptOutcome({ ...variant, outcome });
        if (result.kind === "APPLIED") expect(canTransition("SENDING", result.status)).toBe(true);
      }
    }
  });
});

describe("provider event projection", () => {
  it("every event type x every status: acceptance evidence or a conflict, never a silent change", () => {
    for (const status of COMM_MESSAGE_STATUSES) {
      for (const type of COMM_PROVIDER_EVENT_TYPES) {
        const current: CommProjectionState = { status, deliveryState: "NONE", acceptedAt: status === "SENT" ? t(0) : null, latestEventAt: null, latestEventType: null };
        const result = projectProviderEvent(current, ev(type, 3), { alreadyProjected: false });
        if (["SENT", "SENDING", "UNKNOWN_ACCEPTANCE"].includes(status)) {
          expect(result.kind).toBe("APPLIED");
          expect(result.state.status).toBe("SENT");
          expect(result.state.deliveryState).toBe(deliveryStateForEvent(type));
          expect(result.state.acceptedAt).toEqual(status === "SENT" ? t(0) : t(3));
          if (result.kind === "APPLIED") expect(result.acceptedNow).toBe(status !== "SENT");
          if (status !== "SENT") expect(canTransition(status, "SENT")).toBe(true);
        } else {
          expect(result).toEqual({ kind: "CONFLICT", reason: "STATUS_NOT_ACCEPTABLE", state: current, effects: { suppression: null, history: false, analytics: false, billing: false } });
        }
      }
    }
  });

  it("is order independent: all 120 arrival orders of a realistic event set give one final state", () => {
    const events = [ev("SEND", 1), ev("DELIVERY_DELAY", 2), ev("DELIVERY", 3), ev("BOUNCE", 4), ev("COMPLAINT", 9)];
    const results = new Set(permutations(events).map((order) => JSON.stringify(fold(sent(), order))));
    expect(results.size).toBe(1);
    expect(fold(sent(), events)).toEqual({ status: "SENT", deliveryState: "COMPLAINED", acceptedAt: t(0), latestEventAt: t(9), latestEventType: "COMPLAINT" });
  });

  it("is order independent for every pair of event types, including equal timestamps", () => {
    for (const a of COMM_PROVIDER_EVENT_TYPES) {
      for (const b of COMM_PROVIDER_EVENT_TYPES) {
        for (const [ma, mb] of [[1, 2], [2, 1], [5, 5]]) {
          const x = ev(a, ma), y = ev(b, mb);
          expect(fold(sent(), [x, y])).toEqual(fold(sent(), [y, x]));
        }
      }
    }
  });

  it("a bounce after delivery never erases DELIVERED; a later DELIVERY lifts a delay", () => {
    expect(fold(sent(), [ev("DELIVERY", 1), ev("BOUNCE", 2)]).deliveryState).toBe("DELIVERED");
    expect(fold(sent(), [ev("BOUNCE", 2), ev("DELIVERY", 1)]).deliveryState).toBe("DELIVERED");
    expect(fold(sent(), [ev("DELIVERY_DELAY", 1), ev("DELIVERY", 2)]).deliveryState).toBe("DELIVERED");
    expect(fold(sent(), [ev("DELIVERY", 2), ev("DELIVERY_DELAY", 3)]).deliveryState).toBe("DELIVERED");
  });

  it("latest event time never regresses", () => {
    const after = fold(sent(), [ev("DELIVERY", 10), ev("SEND", 1), ev("DELIVERY_DELAY", 5)]);
    expect(after.latestEventAt).toEqual(t(10));
    expect(after.latestEventType).toBe("DELIVERY");
  });

  it("acceptance is captured once and never moved", () => {
    const unknown: CommProjectionState = { status: "UNKNOWN_ACCEPTANCE", deliveryState: "NONE", acceptedAt: null, latestEventAt: null, latestEventType: null };
    const first = projectProviderEvent(unknown, ev("DELIVERY", 7), { alreadyProjected: false });
    expect(first).toMatchObject({ kind: "APPLIED", acceptedNow: true, state: { status: "SENT", acceptedAt: t(7) } });
    const second = projectProviderEvent(first.state, ev("SEND", 2), { alreadyProjected: false });
    expect(second).toMatchObject({ kind: "APPLIED", acceptedNow: false, state: { acceptedAt: t(7) } });
  });

  it("a transport duplicate is a no-op with no effects; re-applying an event leaves the state unchanged", () => {
    const state = fold(sent(), [ev("BOUNCE", 3)]);
    const duplicate = projectProviderEvent(state, ev("BOUNCE", 3), { alreadyProjected: true });
    expect(duplicate).toEqual({ kind: "DUPLICATE", state, effects: { suppression: null, history: false, analytics: false, billing: false } });
    const again = projectProviderEvent(state, ev("BOUNCE", 3), { alreadyProjected: false });
    expect(again).toMatchObject({ kind: "APPLIED", changed: false, state });
  });

  it("a genuine repeat (a second delay with a new time) is projected and counted", () => {
    const state = fold(sent(), [ev("DELIVERY_DELAY", 2)]);
    const repeat = projectProviderEvent(state, ev("DELIVERY_DELAY", 6), { alreadyProjected: false });
    expect(repeat).toMatchObject({ kind: "APPLIED", changed: true, effects: { history: true, analytics: true } });
  });
});

describe("suppression and simulator isolation", () => {
  it("only permanent bounces and complaints suppress", () => {
    for (const type of COMM_PROVIDER_EVENT_TYPES) {
      const bounces: (CommBounceType | null)[] = type === "BOUNCE" ? [...COMM_BOUNCE_TYPES] : [null];
      for (const bounceType of bounces) {
        const expected = type === "COMPLAINT" ? "COMPLAINT" : type === "BOUNCE" && bounceType === "PERMANENT" ? "HARD_BOUNCE" : null;
        expect(suppressionForEvent(ev(type, 1, { bounceType }))).toBe(expected);
        const result = projectProviderEvent(sent(), ev(type, 1, { bounceType }), { alreadyProjected: false });
        expect(result.effects.suppression).toBe(expected);
        expect(result.effects).toMatchObject({ history: true, analytics: true, billing: false });
      }
    }
  });

  it("simulator events never affect suppression, history, analytics or billing, in any status", () => {
    for (const status of ["SENT", "SENDING", "UNKNOWN_ACCEPTANCE"] as const) {
      for (const type of COMM_PROVIDER_EVENT_TYPES) {
        const bounces: (CommBounceType | null)[] = type === "BOUNCE" ? [...COMM_BOUNCE_TYPES] : [null];
        for (const bounceType of bounces) {
          const current: CommProjectionState = { status, deliveryState: "NONE", acceptedAt: status === "SENT" ? t(0) : null, latestEventAt: null, latestEventType: null };
          const result = projectProviderEvent(current, ev(type, 1, { bounceType, isSimulator: true }), { alreadyProjected: false });
          expect(result.effects).toEqual({ suppression: null, history: false, analytics: false, billing: false });
          expect(suppressionForEvent(ev(type, 1, { bounceType, isSimulator: true }))).toBeNull();
        }
      }
    }
  });

  it("acceptance learned from a real event is billable once; from a simulator event never", () => {
    const unknown: CommProjectionState = { status: "UNKNOWN_ACCEPTANCE", deliveryState: "NONE", acceptedAt: null, latestEventAt: null, latestEventType: null };
    expect(projectProviderEvent(unknown, ev("SEND", 1), { alreadyProjected: false }).effects.billing).toBe(true);
    expect(projectProviderEvent(unknown, ev("SEND", 1, { isSimulator: true }), { alreadyProjected: false }).effects.billing).toBe(false);
    expect(projectProviderEvent(sent(), ev("SEND", 1), { alreadyProjected: false }).effects.billing).toBe(false);
  });

  it("recognises simulator addresses and domains only exactly", () => {
    expect(isSimulatorAddress("bounce@simulator.amazonses.com")).toBe(true);
    expect(isSimulatorAddress("Complaint@SIMULATOR.amazonses.com")).toBe(true);
    expect(isSimulatorAddress("a@simulator.amazonses.com.evil.test")).toBe(false);
    expect(isSimulatorAddress("a@notsimulator.amazonses.com")).toBe(false);
    expect(isSimulatorAddress("simulator.amazonses.com")).toBe(false);
    expect(isSimulatorRecipientDomain(" simulator.amazonses.com ")).toBe(true);
  });
});

describe("event validation", () => {
  it("refuses malformed events", () => {
    const bad: CommNormalizedEvent[] = [
      { ...ev("BOUNCE", 1), bounceType: null },
      { ...ev("DELIVERY", 1), bounceType: "PERMANENT" },
      { ...ev("BOUNCE", 1), bounceType: "SOFT" as CommBounceType },
      { ...ev("DELIVERY", 1), eventType: "OPEN" as CommProviderEventType },
      { ...ev("DELIVERY", 1), occurredAt: new Date("not a date") },
      { ...ev("DELIVERY", 1), isSimulator: "no" as unknown as boolean },
    ];
    for (const event of bad) expect(() => projectProviderEvent(sent(), event, { alreadyProjected: false })).toThrow("COMM_EVENT_INVALID");
  });
});
