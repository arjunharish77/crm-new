import { describe, expect, it, vi } from "vitest";

// The pure parts of the AI spend limits (owner decision 9, 25 Dec 2026). The lock and the real sums
// are checked on a database by scripts/owner-answers-smoke.ts.
vi.mock("@/lib/db/query", () => ({ execute: vi.fn(), queryOne: vi.fn() }));
vi.mock("@/lib/db/transaction", () => ({ withTransaction: vi.fn() }));

import {
  aiSpendBlockedCode, aiSpendBlockedMessage, aiSpendTestBlockedMessage, aiSpendWindows, decideAiSpend, estimateAiInputTokens, failedRequestCost,
} from "@/lib/server/ai-spend";
import { AI_REQUEST_STATUS_WORDS, limitAlert, monthlyAiLimit, spendOfLimit, usd } from "@/lib/ai-spend-words";

const none = { limitUsd: null, settledUsd: 0, inFlightUsd: 0 };

describe("the workspace's own day and month", () => {
  it("starts the day at the workspace's midnight, not at UTC midnight", () => {
    // 25 Dec 2026 20:00 UTC is already 26 Dec, 01:30 in India.
    const india = aiSpendWindows(new Date("2026-12-25T20:00:00.000Z"), "Asia/Kolkata");
    expect(india.dayStart.toISOString()).toBe("2026-12-25T18:30:00.000Z");
    expect(india.nextDayStart.toISOString()).toBe("2026-12-26T18:30:00.000Z");
    expect(india.monthStart.toISOString()).toBe("2026-11-30T18:30:00.000Z");
    // The same instant is still the morning of the 25th in Los Angeles.
    const la = aiSpendWindows(new Date("2026-12-25T20:00:00.000Z"), "America/Los_Angeles");
    expect(la.dayStart.toISOString()).toBe("2026-12-25T08:00:00.000Z");
    expect(la.monthStart.toISOString()).toBe("2026-12-01T08:00:00.000Z");
  });

  it("a second before midnight and a second after are different days", () => {
    const before = aiSpendWindows(new Date("2026-12-25T18:29:59.000Z"), "Asia/Kolkata");
    const after = aiSpendWindows(new Date("2026-12-25T18:30:01.000Z"), "Asia/Kolkata");
    expect(before.dayStart.toISOString()).toBe("2026-12-24T18:30:00.000Z");
    expect(before.nextDayStart.toISOString()).toBe(after.dayStart.toISOString());
  });

  it("the month turns at the workspace's midnight too", () => {
    const lastEvening = aiSpendWindows(new Date("2026-12-31T18:29:00.000Z"), "Asia/Kolkata");
    const newYear = aiSpendWindows(new Date("2026-12-31T18:31:00.000Z"), "Asia/Kolkata");
    expect(lastEvening.monthStart.toISOString()).toBe("2026-11-30T18:30:00.000Z");
    expect(newYear.monthStart.toISOString()).toBe("2026-12-31T18:30:00.000Z");
  });

  it("keeps a day with a clock change whole (23 hours in New York on 8 Mar 2026)", () => {
    const day = aiSpendWindows(new Date("2026-03-08T15:00:00.000Z"), "America/New_York");
    expect(day.dayStart.toISOString()).toBe("2026-03-08T05:00:00.000Z");
    expect(day.nextDayStart.toISOString()).toBe("2026-03-09T04:00:00.000Z");
  });
});

describe("a refused connection test", () => {
  it("always says first that nothing was tested, whichever limit refused it and why", () => {
    for (const window of ["DAY", "MONTH"] as const) for (const [reason, busy] of [["REACHED", false], ["NOT_ENOUGH_LEFT", false], ["NOT_ENOUGH_LEFT", true]] as const) {
      const words = aiSpendTestBlockedMessage({ allowed: false, window, reason, busy });
      expect(words).toMatch(/^The connection wasn't tested: /);
      expect(words).toContain(`AI spend limit for ${window === "DAY" ? "today" : "this month"}`);
      expect(words).toContain(busy ? "Try again in a moment." : "raise it under Limits on this page.");
    }
  });
});

describe("may a request start?", () => {
  it("is allowed with no limits, whatever was spent", () => {
    expect(decideAiSpend(5, { ...none, settledUsd: 1000 }, none)).toEqual({ allowed: true });
  });

  it("is allowed when what is left covers its expected cost exactly", () => {
    expect(decideAiSpend(0.25, { limitUsd: 1, settledUsd: 0.5, inFlightUsd: 0.25 }, none)).toEqual({ allowed: true });
  });

  it("is refused when the limit is already used up", () => {
    expect(decideAiSpend(0.01, { limitUsd: 1, settledUsd: 1, inFlightUsd: 0 }, none)).toEqual({ allowed: false, window: "DAY", reason: "REACHED", busy: false });
    expect(decideAiSpend(0.01, { limitUsd: 0, settledUsd: 0, inFlightUsd: 0 }, none)).toMatchObject({ allowed: false, reason: "REACHED" });
  });

  it("is refused when what is left doesn't cover it, so requests can't go over together", () => {
    expect(decideAiSpend(0.3, { limitUsd: 1, settledUsd: 0.8, inFlightUsd: 0 }, none)).toEqual({ allowed: false, window: "DAY", reason: "NOT_ENOUGH_LEFT", busy: false });
  });

  it("says so when only the requests running now stand in the way", () => {
    expect(decideAiSpend(0.3, { limitUsd: 1, settledUsd: 0.5, inFlightUsd: 0.3 }, none)).toEqual({ allowed: false, window: "DAY", reason: "NOT_ENOUGH_LEFT", busy: true });
  });

  it("checks the month after the day", () => {
    expect(decideAiSpend(0.1, { limitUsd: 1, settledUsd: 0, inFlightUsd: 0 }, { limitUsd: 10, settledUsd: 10, inFlightUsd: 0 })).toEqual({ allowed: false, window: "MONTH", reason: "REACHED", busy: false });
    expect(decideAiSpend(0.1, { limitUsd: 1, settledUsd: 1, inFlightUsd: 0 }, { limitUsd: 10, settledUsd: 10, inFlightUsd: 0 })).toMatchObject({ window: "DAY" });
  });

  it("three parallel requests of 0.4 against a limit of 1: the third is refused", () => {
    let inFlightUsd = 0;
    const answers = [0.4, 0.4, 0.4].map((expected) => {
      const decision = decideAiSpend(expected, { limitUsd: 1, settledUsd: 0, inFlightUsd }, none);
      if (decision.allowed) inFlightUsd += expected;
      return decision.allowed;
    });
    expect(answers).toEqual([true, true, false]);
    expect(inFlightUsd).toBeLessThanOrEqual(1);
  });
});

describe("words", () => {
  it("has a sentence for each refusal", () => {
    expect(aiSpendBlockedMessage({ allowed: false, window: "DAY", reason: "REACHED", busy: false })).toMatch(/used up its AI spend limit for today.*midnight/);
    expect(aiSpendBlockedMessage({ allowed: false, window: "MONTH", reason: "REACHED", busy: false })).toMatch(/for this month.*on the 1st/);
    expect(aiSpendBlockedMessage({ allowed: false, window: "DAY", reason: "NOT_ENOUGH_LEFT", busy: false })).toMatch(/doesn't cover this request/);
    expect(aiSpendBlockedMessage({ allowed: false, window: "DAY", reason: "NOT_ENOUGH_LEFT", busy: true })).toMatch(/Try again in a moment/);
    for (const window of ["DAY", "MONTH"] as const) {
      for (const reason of ["REACHED", "NOT_ENOUGH_LEFT"] as const) {
        expect(aiSpendBlockedMessage({ allowed: false, window, reason, busy: false })).not.toMatch(/tenant/i);
      }
    }
    expect(aiSpendBlockedCode({ allowed: false, window: "MONTH", reason: "NOT_ENOUGH_LEFT", busy: false })).toBe("AI_BUDGET_MONTH_NOT_ENOUGH_LEFT");
  });

  it("the usage page's figures and alert", () => {
    expect(usd("0.4")).toBe("$0.40");
    expect(usd(undefined)).toBe("$0.00");
    expect(spendOfLimit(0.42, 1)).toBe("$0.42 of $1.00");
    expect(spendOfLimit(0.42, null)).toBe("$0.42 (no limit)");
    // An empty monthly limit, or one that isn't an amount, is the one every workspace starts with (SVC-13).
    expect([null, undefined, "", "NaN", -1, 0, "12.50"].map(monthlyAiLimit)).toEqual([25, 25, 25, 25, 25, 0, 12.5]);
    expect(limitAlert("Today's", 1.2, 1, "daily")).toBe("Today's AI spend ($1.20) has reached the daily limit of $1.00.");
    expect(limitAlert("This month's", 9.97, 10, "monthly")).toBe("This month's AI spend is $9.97 of the monthly limit of $10.00, and what is left didn't cover the newest request.");
    expect(AI_REQUEST_STATUS_WORDS.IN_PROGRESS).toBe("Running");
    expect(AI_REQUEST_STATUS_WORDS.BLOCKED_BUDGET).toMatch(/spend limit/);
  });
});

describe("what a request costs", () => {
  it("expects more tokens for a longer prompt, and for scripts that take more bytes", () => {
    const short = estimateAiInputTokens([{ role: "user", content: "Hello" }]);
    const long = estimateAiInputTokens([{ role: "user", content: "Hello".repeat(300) }]);
    expect(long).toBeGreaterThan(short);
    expect(long).toBeGreaterThanOrEqual(500);
    expect(estimateAiInputTokens([{ role: "user", content: "नमस्ते दुनिया" }])).toBeGreaterThan(estimateAiInputTokens([{ role: "user", content: "hello world.." }]));
    expect(estimateAiInputTokens([])).toBeGreaterThan(0);
  });

  it("a failed request costs nothing, what the provider reported, or what was set aside", () => {
    const price = (tokensIn: number, tokensOut: number) => tokensIn * 1 + tokensOut * 2;
    expect(failedRequestCost("NONE", 0.5, price)).toEqual({ tokensIn: null, tokensOut: null, costUsd: null });
    expect(failedRequestCost("UNKNOWN", 0.5, price)).toEqual({ tokensIn: null, tokensOut: null, costUsd: 0.5 });
    expect(failedRequestCost({ tokensIn: 3, tokensOut: 4 }, 0.5, price)).toEqual({ tokensIn: 3, tokensOut: 4, costUsd: 11 });
  });
});
