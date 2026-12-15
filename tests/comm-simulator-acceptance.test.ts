import type { PoolClient } from "pg";
import { describe, expect, it } from "vitest";
import {
  SIM_CONFIRM_VALUE,
  SIM_EXPECTATIONS,
  SIM_RECIPIENTS,
  SIM_SCENARIOS,
  SIM_TIMEOUT_DEFAULT_MS,
  SimAcceptanceError,
  acceptLatency,
  assertSimulatorRecipient,
  createSimulatorIntents,
  evaluateScenario,
  finalizeResults,
  invocationRefusals,
  newRunId,
  parseDuration,
  parseSimArgs,
  preflight,
  renderPlan,
  renderReport,
  runSimulatorAcceptance,
  simIdempotencyKey,
  timingsOf,
  type SimEventObs,
  type SimObservation,
  type SimScenario,
} from "../scripts/lib/comm-simulator-acceptance";

// Communications P1-3.6 (runbook Phase H, gap G-1): unit tests for the simulator acceptance script.
// The native check (real PostgreSQL 16, the real claim/outcome/projection code) is
// tests/comm-simulator-acceptance-native.test.ts.

const SUBJECT = "user_admin_1";
const SET = "unnatify-prod-platform-test";
const T0 = new Date("2026-12-13T10:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return (error as SimAcceptanceError).code;
  }
  return null;
};

describe("argument parsing", () => {
  it("defaults to a full run of all five scenarios with a 5 minute timeout", () => {
    expect(parseSimArgs(["--confirm", "simulator-only", "--subject-user-id", SUBJECT])).toEqual({
      mode: "run", confirm: "simulator-only", subjectUserId: SUBJECT, timeoutMs: SIM_TIMEOUT_DEFAULT_MS, scenarios: [...SIM_SCENARIOS], strictLatency: false,
    });
    expect(SIM_TIMEOUT_DEFAULT_MS).toBe(300_000);
  });

  it("parses modes, flags, timeouts and a scenario subset (kept in canonical order)", () => {
    expect(parseSimArgs(["--dry-run", "--subject-user-id", SUBJECT]).mode).toBe("dry-run");
    expect(parseSimArgs(["--cleanup", "--confirm", "simulator-only"]).mode).toBe("cleanup");
    expect(parseSimArgs(["--help"]).mode).toBe("help");
    expect(parseSimArgs(["--strict-latency", "--subject-user-id", SUBJECT]).strictLatency).toBe(true);
    expect(parseSimArgs(["--scenarios", "bounce, success", "--subject-user-id", SUBJECT]).scenarios).toEqual(["success", "bounce"]);
    expect(parseDuration("300")).toBe(300_000);
    expect(parseDuration("45s")).toBe(45_000);
    expect(parseDuration("2m")).toBe(120_000);
  });

  it("rejects malformed input as a usage error", () => {
    expect(codeOf(() => parseSimArgs(["--recipient", "person@example.com"]))).toBe("USAGE");
    expect(codeOf(() => parseSimArgs(["positional"]))).toBe("USAGE");
    expect(codeOf(() => parseSimArgs(["--dry-run", "--cleanup"]))).toBe("USAGE");
    expect(codeOf(() => parseSimArgs(["--scenarios", "success,person@example.com"]))).toBe("USAGE");
    expect(codeOf(() => parseSimArgs(["--scenarios", " , "]))).toBe("USAGE");
    expect(codeOf(() => parseSimArgs(["--subject-user-id", "bad id; drop"]))).toBe("USAGE");
    expect(codeOf(() => parseDuration("4s"))).toBe("USAGE");
    expect(codeOf(() => parseDuration("21m"))).toBe("USAGE");
    expect(codeOf(() => parseDuration("5h"))).toBe("USAGE");
  });

  it("builds run ids and idempotency keys of the fixed shape", () => {
    const runId = newRunId(T0, "a1b2c3");
    expect(runId).toBe("20261213T100000Z-a1b2c3");
    expect(simIdempotencyKey(runId, "bounce")).toBe("sim:20261213T100000Z-a1b2c3:bounce");
    expect(codeOf(() => simIdempotencyKey("anything", "bounce"))).toBe("RUN_ID_INVALID");
  });
});

describe("refusals", () => {
  it("needs --confirm simulator-only to write, and a subject to run", () => {
    const base = parseSimArgs(["--subject-user-id", SUBJECT]);
    expect(invocationRefusals(base)).toEqual(["CONFIRM_REQUIRED"]);
    expect(invocationRefusals({ ...base, confirm: "yes" })).toEqual(["CONFIRM_REQUIRED"]);
    expect(invocationRefusals({ ...base, confirm: SIM_CONFIRM_VALUE })).toEqual([]);
    expect(invocationRefusals({ ...base, mode: "dry-run" })).toEqual([]);
    expect(invocationRefusals({ ...base, subjectUserId: null, confirm: SIM_CONFIRM_VALUE })).toEqual(["SUBJECT_REQUIRED"]);
    expect(invocationRefusals(parseSimArgs(["--cleanup"]))).toEqual(["CONFIRM_REQUIRED"]);
    expect(invocationRefusals(parseSimArgs(["--cleanup", "--confirm", SIM_CONFIRM_VALUE]))).toEqual([]);
  });

  type World = { route: "SMTP" | "SES_CANARY" | "SES"; canary: string[]; userExists: boolean; admin: boolean; suppressed: boolean };
  // A fake read-only client answering the preflight's queries (and recording that nothing writes).
  function fakeDb(world: World) {
    const statements: string[] = [];
    const client = {
      async query(sql: string) {
        statements.push(sql);
        if (/from "PlatformCommunicationSettings"/.test(sql)) return { rows: [{ systemEmailRoute: world.route, canaryUserIds: world.canary }], rowCount: 1 };
        if (/from "User" where id/.test(sql)) return world.userExists ? { rows: [{ id: SUBJECT }], rowCount: 1 } : { rows: [], rowCount: 0 };
        if (/from "PlatformAdmin"/.test(sql)) return world.admin ? { rows: [{ "?column?": 1 }], rowCount: 1 } : { rows: [], rowCount: 0 };
        if (/from "PlatformEmailSuppression"/.test(sql)) return world.suppressed ? { rows: [{}], rowCount: 1 } : { rows: [], rowCount: 0 };
        if (/comm\.service_heartbeat/.test(sql)) return { rows: [{ age: "4.2" }], rowCount: 1 };
        if (/clock_timestamp\(\) as now/.test(sql)) return { rows: [{ now: T0 }], rowCount: 1 };
        throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
      },
    };
    return { client: client as never, statements };
  }
  const ok: World = { route: "SES_CANARY", canary: [], userExists: true, admin: true, suppressed: false };
  const args = parseSimArgs(["--subject-user-id", SUBJECT, "--confirm", SIM_CONFIRM_VALUE]);

  it("passes for an active platform admin while the route is SES_CANARY", async () => {
    const result = await preflight(fakeDb(ok).client, args, {});
    expect(result).toMatchObject({ refusals: [], route: "SES_CANARY", subjectKind: "PLATFORM_ADMIN", expectedConfigurationSet: SET, heartbeatAgeSeconds: 4 });
    expect((await preflight(fakeDb({ ...ok, admin: false, canary: [SUBJECT] }).client, args, {})).subjectKind).toBe("CANARY_LIST");
  });

  it("refuses when the route doesn't send the subject's mail through SES (and never changes it)", async () => {
    const db = fakeDb({ ...ok, route: "SMTP" });
    expect((await preflight(db.client, args, {})).refusals).toEqual(["ROUTE_NOT_SES"]);
    expect(db.statements.some(sql => /^\s*(update|insert|delete)/i.test(sql))).toBe(false);
  });

  it("refuses a missing subject, a subject who is not admin/canary, a suppressed simulator address, bad settings", async () => {
    expect((await preflight(fakeDb({ ...ok, userExists: false }).client, args, {})).refusals).toEqual(["SUBJECT_NOT_FOUND"]);
    expect((await preflight(fakeDb({ ...ok, admin: false }).client, args, {})).refusals).toEqual(["SUBJECT_NOT_CANARY", "ROUTE_NOT_SES"]);
    // Route SES sends everyone through SES, but the subject must still be an admin or canary user.
    expect((await preflight(fakeDb({ ...ok, route: "SES", admin: false }).client, args, {})).refusals).toEqual(["SUBJECT_NOT_CANARY"]);
    expect((await preflight(fakeDb({ ...ok, suppressed: true }).client, args, {})).refusals).toEqual(["SIMULATOR_RECIPIENT_SUPPRESSED"]);
    expect((await preflight(fakeDb(ok).client, args, { COMM_PLATFORM_CONFIGURATION_SET_TEST: "bad set!" })).refusals).toEqual(["SETTINGS_INVALID"]);
  });

  it("runSimulatorAcceptance exits 2 on refusal and writes nothing; a dry run exits 0 and writes nothing", async () => {
    const lines: string[] = [];
    const smtp = fakeDb({ ...ok, route: "SMTP" });
    const connect = async () => { throw new Error("must not connect for writes"); };
    expect(await runSimulatorAcceptance(args, { connect, query: smtp.client, print: l => lines.push(l), env: {} })).toBe(2);
    expect(lines.join("\n")).toContain("REFUSED ROUTE_NOT_SES");
    expect(await runSimulatorAcceptance(parseSimArgs(["--subject-user-id", SUBJECT]), { connect, query: smtp.client, print: () => undefined, env: {} })).toBe(2);
    const good = fakeDb(ok);
    const dry: string[] = [];
    expect(await runSimulatorAcceptance(parseSimArgs(["--dry-run", "--subject-user-id", SUBJECT]), { connect, query: good.client, print: l => dry.push(l), env: {} })).toBe(0);
    expect(dry.join("\n")).toContain("DRY RUN: all checks passed; nothing was written.");
    expect(dry.join("\n")).toContain("sim:20261213T100000Z-");
    expect(good.statements.some(sql => /^\s*(update|insert|delete|begin)/i.test(sql))).toBe(false);
  });
});

describe("recipient allowlist", () => {
  it("is exactly the five SES mailbox simulator addresses, frozen", () => {
    expect(Object.values(SIM_RECIPIENTS)).toEqual([
      "success@simulator.amazonses.com", "bounce@simulator.amazonses.com", "complaint@simulator.amazonses.com",
      "suppressionlist@simulator.amazonses.com", "ooto@simulator.amazonses.com",
    ]);
    expect(Object.isFrozen(SIM_RECIPIENTS)).toBe(true);
    for (const address of Object.values(SIM_RECIPIENTS)) expect(assertSimulatorRecipient(address)).toBe(address);
  });

  it("refuses anything else, including look-alikes", () => {
    for (const address of [
      "person@example.com", "admin@unnatividya.com", "SUCCESS@simulator.amazonses.com", "success+x@simulator.amazonses.com",
      "other@simulator.amazonses.com", "success@simulator.amazonses.com.evil.test", "success@simulator.amazonses.co",
      " success@simulator.amazonses.com", "success@simulator.amazonses.com\n", "Sim <success@simulator.amazonses.com>", "",
    ]) expect(codeOf(() => assertSimulatorRecipient(address))).toBe("RECIPIENT_NOT_ALLOWED");
  });

  it("only ever hands simulator addresses to createPlatformMessageIntent, and rolls back a non-SES route", async () => {
    const inserts: unknown[][] = [];
    const calls: string[] = [];
    const fake = (route: "SES_CANARY" | "SMTP") => ({
      async query(sql: string, params: unknown[] = []) {
        calls.push(sql.trim().split(/\s+/)[0].toLowerCase());
        if (/from "PlatformCommunicationSettings"/.test(sql)) return { rows: [{ systemEmailRoute: route, canaryUserIds: [] }], rowCount: 1 };
        if (/from "PlatformAdmin"/.test(sql)) return { rows: [{}], rowCount: 1 };
        if (/from "PlatformEmailSuppression"/.test(sql)) return { rows: [], rowCount: 0 };
        if (/from "PlatformMessageIntent" where "idempotencyKey"/.test(sql)) return { rows: [], rowCount: 0 };
        if (/insert into "PlatformMessageIntent"/.test(sql)) {
          inserts.push(params);
          return { rows: [{ id: params[0] }], rowCount: 1 };
        }
        if (/^(begin|commit|rollback)$/.test(sql)) return { rows: [], rowCount: null, command: sql.toUpperCase() };
        throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
      },
      release() {},
    }) as unknown as PoolClient;
    const created = await createSimulatorIntents(fake("SES_CANARY"), { runId: "20261213T100000Z-a1b2c3", subjectUserId: SUBJECT, scenarios: SIM_SCENARIOS, now: T0 });
    expect(created.map(c => c.idempotencyKey)).toEqual(SIM_SCENARIOS.map(s => `sim:20261213T100000Z-a1b2c3:${s}`));
    // insert params: [id, purpose, category, subject, tenant, recipient, route, status, ...]
    expect(inserts.map(p => p[5])).toEqual(Object.values(SIM_RECIPIENTS));
    expect(inserts.every(p => p[1] === "SYSTEM_SECURITY_NOTICE" && p[6] === "SES" && p[7] === "QUEUED" && p[10] === "system.mfa_change")).toBe(true);
    expect(calls.at(-1)).toBe("commit");

    inserts.length = 0;
    calls.length = 0;
    await expect(createSimulatorIntents(fake("SMTP"), { runId: "20261213T100000Z-a1b2c3", subjectUserId: SUBJECT, scenarios: ["success"], now: T0 })).rejects.toMatchObject({ code: "ROUTE_NOT_SES" });
    expect(inserts).toHaveLength(0);
    expect(calls.at(-1)).toBe("rollback");
  });
});

// ---------------------------------------------------------------------------------------------
function event(type: SimEventObs["eventType"], over: Partial<SimEventObs> = {}): SimEventObs {
  return {
    inboxId: `inb_${type.toLowerCase()}`, eventType: type, bounceType: type === "BOUNCE" ? "PERMANENT" : null, isSimulator: true, configurationSet: SET,
    receivedAt: at(3_000), projectionStatus: "IGNORED_SIMULATOR", projectionError: null, projectionRetrying: false, projectedAt: at(4_000), ...over,
  };
}
const FINAL: Record<SimScenario, { delivery: SimObservation["deliveryState"]; events: SimEventObs["eventType"][] }> = {
  success: { delivery: "DELIVERED", events: ["SEND", "DELIVERY"] },
  bounce: { delivery: "BOUNCED", events: ["SEND", "BOUNCE"] },
  complaint: { delivery: "COMPLAINED", events: ["SEND", "DELIVERY", "COMPLAINT"] },
  suppressionlist: { delivery: "BOUNCED", events: ["BOUNCE"] },
  ooto: { delivery: "DELIVERED", events: ["SEND", "DELIVERY"] },
};
function observation(scenario: SimScenario, over: Partial<SimObservation> = {}): SimObservation {
  return {
    scenario, intentId: `pmi_${scenario}`, route: "SES", status: "SENT", deliveryState: FINAL[scenario].delivery, errorCode: null,
    createdAt: T0, acceptedAt: at(1_200), providerMessageId: `0109-${scenario}`,
    attempts: [{ id: `att_${scenario}`, startedAt: at(400), configurationSet: SET, outcome: "ACCEPTED", finishedAt: at(1_100), errorCode: null }],
    events: FINAL[scenario].events.map(type => event(type)), suppressions: 0, suppressionAudits: 0, ...over,
  };
}
const ctx = { expectedConfigurationSet: SET };
const verdict = (obs: SimObservation) => evaluateScenario(SIM_EXPECTATIONS[obs.scenario], obs, ctx);

describe("expectation mapping (WP-9: simulator events move the intent, never suppress)", () => {
  it("maps each scenario to its end state", () => {
    expect(Object.fromEntries(SIM_SCENARIOS.map(s => [s, [SIM_EXPECTATIONS[s].deliveryState, SIM_EXPECTATIONS[s].required.join(",")]]))).toEqual({
      success: ["DELIVERED", "SEND,DELIVERY"], bounce: ["BOUNCED", "SEND,BOUNCE"], complaint: ["COMPLAINED", "SEND,DELIVERY,COMPLAINT"],
      suppressionlist: ["BOUNCED", "BOUNCE"], ooto: ["DELIVERED", "SEND,DELIVERY"],
    });
    for (const s of SIM_SCENARIOS) expect(verdict(observation(s))).toEqual({ state: "PASS", reasons: [] });
    // Tolerated extras: SEND before a suppression-list bounce; a DELIVERY_DELAY anywhere.
    expect(verdict(observation("suppressionlist", { events: [event("SEND"), event("BOUNCE")] })).state).toBe("PASS");
    expect(verdict(observation("success", { events: [event("SEND"), event("DELIVERY_DELAY"), event("DELIVERY")] })).state).toBe("PASS");
  });

  it("waits while acceptance, events, projection or the delivery state are still missing", () => {
    expect(verdict(observation("success", { status: "QUEUED", attempts: [], acceptedAt: null, events: [], deliveryState: "NONE" })).reasons)
      .toEqual(["AWAITING_ACCEPTANCE:QUEUED", "AWAITING_EVENT:SEND", "AWAITING_EVENT:DELIVERY", "AWAITING_DELIVERY_STATE:DELIVERED"]);
    expect(verdict(observation("bounce", { events: [event("SEND")], deliveryState: "NONE" })).state).toBe("PENDING");
    expect(verdict(observation("bounce", { events: [event("SEND"), event("BOUNCE", { projectionStatus: null, projectedAt: null })] })).reasons).toEqual(["AWAITING_PROJECTION:BOUNCE"]);
    // A quarantine that is still retrying (event before the acceptance committed) is not final.
    expect(verdict(observation("success", { events: [event("SEND"), event("DELIVERY", { projectionStatus: "QUARANTINED", projectionError: "UNMATCHED_RETRYING", projectionRetrying: true })] })).state).toBe("PENDING");
  });

  it("fails on suppression, a real-projected row, an unexpected event, unknown acceptance and the other stop conditions", () => {
    expect(verdict(observation("bounce", { suppressions: 1 })).reasons).toEqual(["SUPPRESSION_CREATED"]);
    expect(verdict(observation("complaint", { suppressionAudits: 1 })).reasons).toEqual(["SUPPRESSION_AUDITED"]);
    expect(verdict(observation("bounce", { events: [event("SEND"), event("BOUNCE", { projectionStatus: "PROJECTED" })] })).reasons).toEqual(["PROJECTED_AS_REAL"]);
    expect(verdict(observation("success", { events: [event("SEND"), event("DELIVERY"), event("BOUNCE")] })).reasons).toEqual(["UNEXPECTED_EVENT:BOUNCE"]);
    expect(verdict(observation("bounce", { events: [event("SEND"), event("BOUNCE", { bounceType: "TRANSIENT" })] })).reasons).toEqual(["BOUNCE_TYPE:TRANSIENT"]);
    expect(verdict(observation("bounce", { deliveryState: "DELIVERED" })).reasons).toEqual(["DELIVERY_STATE:DELIVERED"]);
    expect(verdict(observation("success", { status: "UNKNOWN_ACCEPTANCE", acceptedAt: null })).reasons).toContain("UNKNOWN_ACCEPTANCE");
    expect(verdict(observation("success", { status: "FAILED", errorCode: "PROVIDER_UNSUPPORTED" })).reasons).toContain("STATUS_FAILED:PROVIDER_UNSUPPORTED");
    expect(verdict(observation("success", { route: "SMTP" })).reasons).toEqual(["ROUTE_NOT_SES"]);
    expect(verdict(observation("success", { attempts: [{ id: "a", startedAt: at(1), configurationSet: "unnatify-prod-platform-system", outcome: "ACCEPTED", finishedAt: at(2), errorCode: null }] })).reasons).toEqual(["ATTEMPT_CONFIGURATION_SET_MISMATCH"]);
    expect(verdict(observation("success", { events: [event("SEND"), event("DELIVERY", { isSimulator: false })] })).reasons).toEqual(["EVENT_NOT_SIMULATOR"]);
    expect(verdict(observation("success", { events: [event("SEND"), event("DELIVERY", { projectionStatus: "QUARANTINED", projectionError: "RECIPIENT_MISMATCH" })] })).reasons).toEqual(["QUARANTINED:RECIPIENT_MISMATCH"]);
    expect(verdict(observation("success", { attempts: [{ id: "a", startedAt: at(1), configurationSet: SET, outcome: "UNKNOWN_ACCEPTANCE", finishedAt: at(2), errorCode: "SES_TIMEOUT" }] })).reasons).toEqual(["ATTEMPT_UNKNOWN_ACCEPTANCE"]);
  });

  it("turns PENDING into FAIL at the deadline, and enforces latency only with --strict-latency", () => {
    const waiting = observation("success", { events: [event("SEND")], deliveryState: "NONE" });
    expect(finalizeResults([waiting], { ...ctx, strictLatency: false, timedOut: true })[0].verdict.reasons[0]).toBe("TIMEOUT");
    const slow = observation("success", { acceptedAt: at(7_000) });
    expect(finalizeResults([slow], { ...ctx, strictLatency: false, timedOut: false })[0].verdict.state).toBe("PASS");
    expect(finalizeResults([slow], { ...ctx, strictLatency: true, timedOut: false })[0].verdict.reasons).toEqual(["LATENCY_ACCEPT_OVER_5S"]);
    const lagging = observation("success", { events: [event("SEND"), event("DELIVERY", { projectedAt: at(15_000) })] });
    expect(finalizeResults([lagging], { ...ctx, strictLatency: true, timedOut: false })[0].verdict.reasons).toEqual(["LATENCY_PROJECTION_OVER_10S"]);
  });

  it("computes timings from the intent's creation", () => {
    expect(timingsOf(observation("success"))).toEqual({ claimMs: 400, acceptMs: 1_200, firstEventMs: 3_000, projectionMs: 1_000 });
    expect(timingsOf(observation("success", { attempts: [], acceptedAt: null, events: [] }))).toEqual({ claimMs: null, acceptMs: null, firstEventMs: null, projectionMs: null });
    expect([acceptLatency(5_000), acceptLatency(5_001), acceptLatency(10_001), acceptLatency(null)]).toEqual(["OK", "SLOW", "OVER", "N/A"]);
  });
});

describe("table output", () => {
  const results = finalizeResults(SIM_SCENARIOS.map(s => observation(s)), { ...ctx, strictLatency: false, timedOut: false });
  const text = renderReport(results, { runId: "20261213T100000Z-a1b2c3", strictLatency: false, elapsedMs: 9_000 }).join("\n");

  it("prints one row per scenario with timings and the overall result", () => {
    expect(text).toMatch(/scenario\s+status\s+delivery\s+events\s+projection\s+result\s+->claimed\s+->accepted\s+->1st event\s+event->proj\s+accept target/);
    expect(text).toMatch(/success\s+SENT\s+DELIVERED\s+SEND,DELIVERY\s+IGN_SIMx2\s+PASS\s+0\.40s\s+1\.20s\s+3\.00s\s+1\.00s\s+OK/);
    expect(text).toMatch(/bounce\s+SENT\s+BOUNCED\s+SEND,BOUNCE\(P\)\s+IGN_SIMx2\s+PASS/);
    expect(text).toContain("Simulator suppression check: 0 PlatformEmailSuppression row(s) and 0 suppression audit row(s)");
    expect(text).toContain("never suppresses them");
    expect(text).toContain("RESULT: PASS (5/5 scenarios, run 20261213T100000Z-a1b2c3, 9.00s)");
    expect(text).toContain("SES message 0109-bounce");
  });

  it("prints failure reasons and FAIL, and never a payload, a subject or a non-simulator address", () => {
    const failed = finalizeResults([observation("bounce", { suppressions: 1 })], { ...ctx, strictLatency: false, timedOut: false });
    const out = renderReport(failed, { runId: "20261213T100000Z-a1b2c3", strictLatency: false, elapsedMs: 1 }).join("\n");
    expect(out).toContain("  bounce: SUPPRESSION_CREATED");
    expect(out).toContain("RESULT: FAIL (0/1");
    const plan = renderPlan({ runId: "20261213T100000Z-a1b2c3", subjectUserId: SUBJECT, scenarios: SIM_SCENARIOS, preflight: { refusals: [], route: "SES_CANARY", canaryCount: 0, subjectKind: "PLATFORM_ADMIN", expectedConfigurationSet: SET, heartbeatAgeSeconds: 1 } }).join("\n");
    for (const output of [text, out, plan]) {
      for (const match of output.matchAll(/[^\s,;()<>]+@[^\s,;()<>]+/g)) expect(match[0]).toMatch(/^[a-z]+@simulator\.amazonses\.com$/);
      expect(output).not.toMatch(/two-factor|backup codes|<p>|html/i);
    }
  });
});
