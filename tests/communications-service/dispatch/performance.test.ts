import { describe, expect, it } from "vitest";
import { DEFAULT_LATENCY_TARGETS as T } from "../../../apps/communications/src/limits/settings";
import { formatPerf, runPerf, type PerfReport } from "./harness";

// WP-6 performance harness (p1-2 Task P1-2.8). Simulation only, with fakes (no AWS, no CRM): shared
// traffic saturates the 11/s shared bucket (quota 14/s, auth reserve 3/s) while auth arrives as a
// Poisson process averaging 3/s. Measures auth queue wait (intent → claim), processing (claim → SES
// call) and end-to-end (intent → accepted) against the PROPOSED targets in the P1_PLAN amendment
// block. The fake SES latency is 60–250 ms, so SES acceptance and end-to-end numbers say nothing
// about real SES; real T28 evidence needs group 4 measurements.
//
//   inline mode: always runs (hermetic, in-process queue), short.
//   bullmq mode: real BullMQ + Lua limiter when COMM_TEST_REDIS_URL is set.
//   COMM_PERF_SECONDS lengthens both (default 10 s inline, 20 s bullmq).

const REDIS_URL = process.env.COMM_TEST_REDIS_URL;
const SECONDS = Number(process.env.COMM_PERF_SECONDS || 0);
const sesLatency = () => 60 + Math.random() * 190;

function check(report: PerfReport, saturated: boolean) {
  console.log(formatPerf(report));
  expect(report.authNotSent).toBe(0); // zero auth messages dropped
  expect(report.authMeasured).toBeGreaterThan(5);
  const waitP95 = saturated ? T.authQueueWaitSaturatedP95Ms : T.authQueueWaitP95Ms;
  expect(report.queueWait.p95).toBeLessThanOrEqual(waitP95);
  if (!saturated) expect(report.queueWait.p99).toBeLessThanOrEqual(T.authQueueWaitP99Ms);
  expect(report.processing.p95).toBeLessThanOrEqual(T.authProcessingP95Ms);
  expect(report.endToEnd.p95).toBeLessThanOrEqual(saturated ? T.authEndToEndSaturatedP95Ms : T.authEndToEndP95Ms);
  // Token bucket bound: over a window of W seconds at most 14·W + one bucket (3 + 11 tokens) of
  // burst, plus a small slack for grants made just before the window whose call starts inside it.
  expect(report.totalSentPerS).toBeLessThanOrEqual(14 + 14 / report.windowS + 0.5);
  // In any sliding second: at most one full bucket plus one second of refill (2 × 14).
  expect(report.maxSendsInAnySecond).toBeLessThanOrEqual(28);
  if (saturated) expect(report.sharedSentPerS).toBeGreaterThan(9);
}

describe("dispatcher performance (simulation, PROPOSED targets)", () => {
  it(
    "inline: shared saturating 11/s with auth bursts averaging 3/s",
    async () => {
      const durationMs = (SECONDS || 10) * 1000;
      const report = await runPerf({
        name: "saturated",
        mode: "inline",
        durationMs,
        warmupMs: 2_000,
        authRate: 3,
        sharedRate: 30,
        sharedBacklog: 300,
        sesLatency,
        crmLatencyMs: 5,
      });
      check(report, true);
    },
    120_000,
  );

  it(
    "inline: normal load (shared 4/s, auth 3/s)",
    async () => {
      const report = await runPerf({
        name: "normal",
        mode: "inline",
        durationMs: (SECONDS || 6) * 1000,
        warmupMs: 1_000,
        authRate: 3,
        sharedRate: 4,
        sharedBacklog: 0,
        sesLatency,
        crmLatencyMs: 5,
      });
      check(report, false);
    },
    120_000,
  );

  it.skipIf(!REDIS_URL)(
    "bullmq + Lua limiter: shared saturating 11/s with auth bursts averaging 3/s",
    async () => {
      const report = await runPerf({
        name: "saturated",
        mode: "bullmq",
        redisUrl: REDIS_URL,
        durationMs: (SECONDS || 20) * 1000,
        warmupMs: 3_000,
        authRate: 3,
        sharedRate: 30,
        sharedBacklog: 400,
        sesLatency,
        crmLatencyMs: 5,
      });
      check(report, true);
    },
    300_000,
  );
});
