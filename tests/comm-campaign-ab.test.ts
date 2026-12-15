import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import path from "path";
import {
  AB_BUCKETS,
  AB_CLICKS_CAVEAT,
  AB_CONVERSIONS_CAVEAT,
  AB_CONVERSIONS_UNAVAILABLE,
  AB_FORBIDDEN_WORDING,
  AB_OPENS_CAVEAT,
  AB_RESULTS_CAVEAT,
  MANUAL_WINNER_LABEL,
  RESEND_CAVEAT,
  RESEND_CLICK_CAVEAT,
  RESEND_MIN_DELAY_HOURS,
  abBucket,
  abDraftErrors,
  abWindow,
  addressHashForBucket,
  assignBucket,
  caveatsFor,
  earliestResendAt,
  engagementEventsFor,
  evenWeights,
  hasRemainderPhase,
  isAbVersion,
  isFollowUpKind,
  pickByRule,
  resendCaveat,
  ruleWinnerLabel,
  variantResults,
  worseOutcome,
  type VariantTally,
} from "@/lib/communication-campaigns/ab-test";
import { campaignContentHash, campaignVersionContent } from "@/lib/communication-campaigns/version";
import { createCampaignSchema, abWinnerSchema, resendSchema } from "@/lib/communication-campaigns/schemas";
import { splitTestIndex, splitTestKey, splitTestRoll } from "@/lib/automation-split-test";

// Communications P3 WP-3I: stable buckets, even split, test / holdout phases, results copy (no significance
// claims), the rule label, resend timing, A/B draft validation, version content, and the automation
// split_test fix. The native proof is scripts/comm-campaign-ab-resend-e2e.ts.

const SEED = "a".repeat(64);
const addresses = (n: number, prefix = "user") => Array.from({ length: n }, (_, i) => `${prefix}${i}@example.org`);

describe("stable randomised buckets (HMAC of run, address hash, seed)", () => {
  it("are deterministic: the same run, address and seed always give the same bucket (re-expansion is stable)", () => {
    const hash = addressHashForBucket("someone@example.org");
    const first = abBucket({ runId: "run-1", addressHash: hash, seed: SEED });
    for (let i = 0; i < 5; i++) expect(abBucket({ runId: "run-1", addressHash: addressHashForBucket("someone@example.org"), seed: SEED })).toBe(first);
    expect(first).toBeGreaterThanOrEqual(0);
    expect(first).toBeLessThan(AB_BUCKETS);
  });
  it("depend on the run and the seed (another run or campaign shuffles independently)", () => {
    const list = addresses(400).map(addressHashForBucket);
    const a = list.map(h => abBucket({ runId: "run-1", addressHash: h, seed: SEED }));
    const b = list.map(h => abBucket({ runId: "run-2", addressHash: h, seed: SEED }));
    const c = list.map(h => abBucket({ runId: "run-1", addressHash: h, seed: "b".repeat(64) }));
    expect(a.filter((x, i) => x === b[i]).length).toBeLessThan(10);
    expect(a.filter((x, i) => x === c[i]).length).toBeLessThan(10);
  });
  it("never put the address itself in the key (SHA-256 of the normalised address)", () => {
    expect(addressHashForBucket("a@example.org")).toMatch(/^[0-9a-f]{64}$/);
    expect(addressHashForBucket("a@example.org")).not.toContain("example");
  });
  it("refuse a missing seed", () => {
    expect(() => abBucket({ runId: "r", addressHash: "h", seed: "" })).toThrow("AB_SEED_REQUIRED");
  });
  it("are uniform enough: 100,000 addresses spread evenly over ten deciles (within 3 %)", () => {
    const counts = new Array(10).fill(0);
    for (const address of addresses(100_000, "u")) counts[Math.floor(abBucket({ runId: "run-even", addressHash: addressHashForBucket(address), seed: SEED }) / 1000)] += 1;
    for (const n of counts) expect(Math.abs(n - 10_000)).toBeLessThan(300);
  });
});

describe("test phase and remainder (holdout)", () => {
  it("test group = buckets below testPercent x 100, split evenly in variant order; the rest are held", () => {
    const plan = { variantKeys: ["A", "B"], testPercent: 20 };
    expect(assignBucket(0, plan)).toEqual({ phase: "TEST", variantKey: "A" });
    expect(assignBucket(999, plan)).toEqual({ phase: "TEST", variantKey: "A" });
    expect(assignBucket(1000, plan)).toEqual({ phase: "TEST", variantKey: "B" });
    expect(assignBucket(1999, plan)).toEqual({ phase: "TEST", variantKey: "B" });
    expect(assignBucket(2000, plan)).toEqual({ phase: "HOLDOUT" });
    expect(assignBucket(9999, plan)).toEqual({ phase: "HOLDOUT" });
  });
  it("splits 1,000 leads at 20 % into ~100 / ~100 test recipients and ~800 held; 100,000 within 1 %", () => {
    const tally = (n: number, keys: string[], pct: number) => {
      const out: Record<string, number> = {};
      for (const address of addresses(n, `t${n}-`)) {
        const a = assignBucket(abBucket({ runId: "run-split", addressHash: addressHashForBucket(address), seed: SEED }), { variantKeys: keys, testPercent: pct });
        const key = a.phase === "TEST" ? a.variantKey : "HOLDOUT";
        out[key] = (out[key] ?? 0) + 1;
      }
      return out;
    };
    const small = tally(1000, ["A", "B"], 20);
    expect(small.A + small.B + small.HOLDOUT).toBe(1000);
    expect(Math.abs(small.A + small.B - 200)).toBeLessThan(40);
    expect(Math.abs(small.A - small.B)).toBeLessThan(40);
    const big = tally(100_000, ["A", "B", "C", "D", "E"], 50);
    for (const key of ["A", "B", "C", "D", "E"]) expect(Math.abs(big[key] - 10_000)).toBeLessThan(400);
    expect(Math.abs(big.HOLDOUT - 50_000)).toBeLessThan(1000);
  });
  it("testPercent 100 splits the whole audience (no holdout, no remainder phase)", () => {
    for (let b = 0; b < AB_BUCKETS; b += 499) expect(assignBucket(b, { variantKeys: ["A", "B", "C"], testPercent: 100 }).phase).toBe("TEST");
    expect(hasRemainderPhase({ testPercent: 100 })).toBe(false);
    expect(hasRemainderPhase({ testPercent: 20 })).toBe(true);
    expect(assignBucket(9999, { variantKeys: ["A", "B", "C"], testPercent: 100 })).toEqual({ phase: "TEST", variantKey: "C" });
  });
  it("refuses out-of-range buckets and clamps a test share to 10-50 %", () => {
    expect(() => assignBucket(10_000, { variantKeys: ["A", "B"], testPercent: 20 })).toThrow();
    expect(assignBucket(4999, { variantKeys: ["A", "B"], testPercent: 90 }).phase).toBe("TEST");
    expect(assignBucket(5000, { variantKeys: ["A", "B"], testPercent: 90 }).phase).toBe("HOLDOUT");
  });
  it("even weights sum to 100", () => {
    for (let n = 1; n <= 5; n++) expect(evenWeights(n).reduce((a, b) => a + b, 0)).toBe(100);
    expect(evenWeights(3)).toEqual([34, 33, 33]);
    expect(evenWeights(1)).toEqual([100]);
  });
});

describe("results: rates with plain caveats, no significance claims", () => {
  const tallies: VariantTally[] = [
    { key: "A", assigned: 100, dispatched: 100, delivered: 98, uniqueOpens: 40, uniqueClicks: 10, conversions: null },
    { key: "B", assigned: 100, dispatched: 100, delivered: 100, uniqueOpens: 35, uniqueClicks: 15, conversions: null },
  ];
  it("rate on each variant's own delivered messages; difference from A in percentage points", () => {
    const rows = variantResults(tallies, "CLICKS");
    expect(rows[0].rate).toBeCloseTo(10 / 98);
    expect(rows[1].rate).toBeCloseTo(0.15);
    expect(rows[0].differenceFromAPoints).toBeNull();
    expect(rows[1].differenceFromAPoints).toBe(4.8);
    expect(variantResults(tallies, "OPENS")[1].differenceFromAPoints).toBe(-5.8);
  });
  it("no denominator, no rate; conversions are N/A until WP-3L", () => {
    expect(variantResults([{ ...tallies[0], delivered: 0 }], "CLICKS")[0].rate).toBeNull();
    const conv = variantResults(tallies, "CONVERSIONS");
    expect(conv.every(r => r.metricCount === null && r.rate === null)).toBe(true);
  });
  it("every caveat and label avoids significance / confidence / proof wording", () => {
    const copy = [AB_RESULTS_CAVEAT, AB_OPENS_CAVEAT, AB_CLICKS_CAVEAT, AB_CONVERSIONS_CAVEAT, AB_CONVERSIONS_UNAVAILABLE, RESEND_CAVEAT, RESEND_CLICK_CAVEAT, MANUAL_WINNER_LABEL,
      ruleWinnerLabel("CLICKS", 24), ruleWinnerLabel("OPENS", 4), ruleWinnerLabel("CONVERSIONS", 168), ...caveatsFor("OPENS"), ...caveatsFor("CLICKS"), ...caveatsFor("CONVERSIONS")];
    for (const text of copy) for (const pattern of AB_FORBIDDEN_WORDING) expect(text).not.toMatch(pattern);
    expect(AB_RESULTS_CAVEAT).toBe("This shows what happened in this send. It does not prove that one version is better; differences of this size can happen by chance.");
  });
  it("the results always carry the fixed caveat; opens are labelled estimates", () => {
    expect(caveatsFor("CLICKS")[0]).toBe(AB_RESULTS_CAVEAT);
    expect(caveatsFor("OPENS")).toContain(AB_OPENS_CAVEAT);
    expect(AB_OPENS_CAVEAT).toMatch(/estimates/);
  });
  it("the user-facing strings of the service, the engine's notifications and the routes never use significance wording", () => {
    const files = ["src/lib/server/communication-campaign-ab.ts", "src/lib/server/communication-campaign-execution.ts", "src/lib/server/communication-campaigns.ts",
      "src/app/api/communications/campaigns/[id]/ab-results/route.ts", "src/app/api/communications/campaigns/[id]/ab-winner/route.ts", "src/app/api/communications/campaigns/[id]/runs/[runId]/resends/route.ts"];
    for (const file of files) {
      const text = readFileSync(path.join(process.cwd(), file), "utf8");
      const strings = [...text.matchAll(/"((?:[^"\\\n]|\\.)*)"|`([^`]*)`/g)].map(match => match[1] ?? match[2] ?? "");
      for (const value of strings) for (const pattern of AB_FORBIDDEN_WORDING) expect(value, `${file}: ${value.slice(0, 80)}`).not.toMatch(pattern);
    }
  });
});

describe("winner: the author picks; the optional rule is labelled 'not proof'", () => {
  const rows = (a: number, b: number, delivered = 100) => variantResults([
    { key: "A", assigned: 100, dispatched: 100, delivered, uniqueOpens: 0, uniqueClicks: a, conversions: null },
    { key: "B", assigned: 100, dispatched: 100, delivered, uniqueOpens: 0, uniqueClicks: b, conversions: null },
  ], "CLICKS");
  it("picks the strictly highest rate and labels it", () => {
    const pick = pickByRule(rows(10, 15), "CLICKS", 24);
    expect(pick).toEqual({ ok: true, variantKey: "B", label: "Selected by rule (highest click rate after 24 hours), not proof that it is better." });
    expect(ruleWinnerLabel("OPENS", 6)).toMatch(/not proof/);
  });
  it("no pick on a tie, without data, or when the metric is unavailable (the author is asked instead)", () => {
    expect(pickByRule(rows(10, 10), "CLICKS", 24)).toEqual({ ok: false, reason: "TIE" });
    expect(pickByRule(rows(0, 0), "CLICKS", 24)).toEqual({ ok: false, reason: "NO_DATA" });
    expect(pickByRule(rows(1, 2, 0), "CLICKS", 24)).toEqual({ ok: false, reason: "NO_DATA" });
    // WP-3L switched conversions on (CONVERSION_METRIC_AVAILABLE): counted conversions can be picked by the rule;
    // a tally whose conversions are still null (not loaded) stays METRIC_UNAVAILABLE.
    expect(pickByRule(variantResults([{ key: "A", assigned: 1, dispatched: 1, delivered: 1, uniqueOpens: 1, uniqueClicks: 1, conversions: 1 }, { key: "B", assigned: 1, dispatched: 1, delivered: 1, uniqueOpens: 0, uniqueClicks: 0, conversions: 0 }], "CONVERSIONS"), "CONVERSIONS", 24)).toMatchObject({ ok: true, variantKey: "A" });
    expect(pickByRule(variantResults([{ key: "A", assigned: 1, dispatched: 1, delivered: 1, uniqueOpens: 1, uniqueClicks: 1, conversions: null }, { key: "B", assigned: 1, dispatched: 1, delivered: 1, uniqueOpens: 0, uniqueClicks: 0, conversions: 0 }], "CONVERSIONS"), "CONVERSIONS", 24)).toEqual({ ok: false, reason: "METRIC_UNAVAILABLE" });
  });
  it("the window starts when the test send completes and lasts the predeclared hours", () => {
    const done = new Date("2026-12-14T10:00:00Z");
    expect(abWindow({ testFinishedAt: null, windowHours: 24, now: done })).toEqual({ startsAt: null, endsAt: null, ended: false });
    const w = abWindow({ testFinishedAt: done, windowHours: 24, now: new Date("2026-12-15T09:59:59Z") });
    expect([w.endsAt!.toISOString(), w.ended]).toEqual(["2026-12-15T10:00:00.000Z", false]);
    expect(abWindow({ testFinishedAt: done, windowHours: 24, now: new Date("2026-12-15T10:00:00Z") }).ended).toBe(true);
  });
  it("the remainder ends with the worse of its own and its test run's outcome", () => {
    expect(worseOutcome("COMPLETED", "PARTIAL")).toBe("PARTIAL");
    expect(worseOutcome("PARTIAL", "COMPLETED")).toBe("PARTIAL");
    expect(worseOutcome("COMPLETED", "COMPLETED")).toBe("COMPLETED");
    expect(worseOutcome("FAILED", "COMPLETED")).toBe("FAILED");
    expect(worseOutcome("COMPLETED", null)).toBe("COMPLETED");
  });
});

describe("resends (Q11 unlimited): timing, basis, caveat", () => {
  it("each resend starts at least 24 hours after the family's latest send", () => {
    expect(RESEND_MIN_DELAY_HOURS).toBe(24);
    expect(earliestResendAt(new Date("2026-12-14T10:00:00Z")).toISOString()).toBe("2026-12-15T10:00:00.000Z");
  });
  it("not opened = no open and no click (a click implies an open); not clicked = no click", () => {
    expect(engagementEventsFor("NOT_OPENED")).toEqual(["OPEN", "CLICK"]);
    expect(engagementEventsFor("NOT_CLICKED")).toEqual(["CLICK"]);
  });
  it("always shows the caveat that 'not opened' is unreliable", () => {
    expect(resendCaveat("NOT_OPENED")).toBe(RESEND_CAVEAT);
    expect(RESEND_CAVEAT).toMatch(/Opens are unreliable/);
    expect(RESEND_CAVEAT).toMatch(/will receive it again/);
    expect(resendCaveat("NOT_CLICKED")).toBe(RESEND_CLICK_CAVEAT);
  });
  it("the request must acknowledge the caveat; the basis is one of two", () => {
    expect(resendSchema.safeParse({ basis: "NOT_OPENED", acknowledgeCaveat: true }).success).toBe(true);
    expect(resendSchema.safeParse({ basis: "NOT_OPENED" }).success).toBe(false);
    expect(resendSchema.safeParse({ basis: "OPENED", acknowledgeCaveat: true }).success).toBe(false);
    expect(resendSchema.safeParse({ basis: "NOT_OPENED", acknowledgeCaveat: true, tenantId: "x" }).success).toBe(false);
  });
  it("follow-up kinds share their original run's budget (P3-12)", () => {
    expect(isFollowUpKind("RESEND")).toBe(true);
    expect(isFollowUpKind("REMAINDER")).toBe(true);
    expect(isFollowUpKind("ONE_TIME")).toBe(false);
    expect(isFollowUpKind("RECURRING")).toBe(false);
  });
});

describe("A/B draft validation and the frozen version", () => {
  const base = { key: "A", subject: "Spring courses", templateId: "t1", senderIdentityId: "s1" };
  const ab = { variants: [{ key: "B", subject: "New courses this spring", templateId: "t1", senderIdentityId: "s1" }], testPercent: 20, metric: "CLICKS" as const, windowHours: 24, winnerRule: "MANUAL" as const, seed: SEED };
  const errors = (over: Record<string, unknown> = {}, abOver: Record<string, unknown> = {}) => abDraftErrors({ base, body: "", abTest: { ...ab, ...abOver } as never, trackingMode: "ON", recurring: false, intentKeys: ["A", "B", "C", "D"], ...over });
  it("a valid two-variant test passes; no A/B is no error", () => {
    expect(errors()).toEqual([]);
    expect(abDraftErrors({ base, body: "", abTest: null, trackingMode: "ON", recurring: false, intentKeys: ["A"] })).toEqual([]);
  });
  it("variants must differ (subject, template or sender) and each needs a subject and content", () => {
    expect(errors({}, { variants: [{ key: "B", subject: "Spring courses", templateId: "t1", senderIdentityId: "s1" }] })).toContain("AB_VARIANTS_IDENTICAL");
    expect(errors({}, { variants: [{ key: "B", subject: "Spring courses", templateId: "t1", senderIdentityId: "s2" }] })).toEqual([]);
    expect(errors({}, { variants: [{ key: "B", subject: "Other", templateId: null, senderIdentityId: null }] })).toContain("AB_VARIANT_CONTENT_REQUIRED:B");
    expect(errors({}, { variants: [{ key: "B", subject: " ", templateId: "t2", senderIdentityId: null }] })).toContain("AB_VARIANT_SUBJECT_REQUIRED:B");
  });
  it("opens / clicks need tracking; the conversion rule is available (WP-3L); a remainder isn't recurring", () => {
    expect(errors({ trackingMode: "OFF" })).toContain("AB_METRIC_NEEDS_TRACKING");
    expect(errors({ trackingMode: "OFF" }, { metric: "CONVERSIONS" })).toEqual([]);
    // WP-3L supplies attributed conversions, so the conversion rule is allowed now.
    expect(errors({}, { metric: "CONVERSIONS", winnerRule: "HIGHEST_RATE" })).not.toContain("AB_RULE_METRIC_UNAVAILABLE");
    expect(errors({ recurring: true })).toContain("AB_REMAINDER_NOT_RECURRING");
    expect(errors({ recurring: true }, { testPercent: 100 })).toEqual([]);
  });
  it("2-5 variants; a fifth (E) is refused until the send intent accepts it", () => {
    const five = ["B", "C", "D", "E"].map(key => ({ key, subject: `Subject ${key}`, templateId: "t1", senderIdentityId: "s1" }));
    expect(errors({}, { variants: five })).toEqual(["AB_VARIANT_KEY_UNSUPPORTED:E"]);
    expect(errors({ intentKeys: ["A", "B", "C", "D", "E"] }, { variants: five })).toEqual([]);
    expect(errors({}, { variants: [] })).toContain("AB_VARIANT_COUNT");
  });
  it("test share 10-50 % or 100; window 4 hours to 7 days; a seed is required", () => {
    expect(errors({}, { testPercent: 60 })).toContain("AB_TEST_PERCENT_INVALID");
    expect(errors({}, { windowHours: 2 })).toContain("AB_WINDOW_INVALID");
    expect(errors({}, { windowHours: 169 })).toContain("AB_WINDOW_INVALID");
    expect(errors({}, { seed: null })).toContain("AB_SEED_MISSING");
  });
  it("the request schema refuses a seed, out-of-order keys and bad values", () => {
    const body = (over: Record<string, unknown>) => createCampaignSchema.safeParse({ name: "X", abTest: { variants: [{ key: "B", subject: "S", templateId: null, senderIdentityId: null }], testPercent: 20, metric: "CLICKS", windowHours: 24, winnerRule: "MANUAL", ...over } });
    expect(body({}).success).toBe(true);
    expect(body({ seed: SEED }).success).toBe(false);
    expect(body({ variants: [{ key: "C", subject: "S", templateId: null, senderIdentityId: null }] }).success).toBe(false);
    expect(body({ testPercent: 5 }).success).toBe(false);
    expect(body({ testPercent: 100 }).success).toBe(true);
    expect(body({ metric: "REPLIES" }).success).toBe(false);
    expect(abWinnerSchema.safeParse({ action: "select", variantKey: "B" }).success).toBe(true);
    expect(abWinnerSchema.safeParse({ action: "skip" }).success).toBe(true);
    expect(abWinnerSchema.safeParse({ action: "select", variantKey: "F" }).success).toBe(false);
  });
  it("freezes 2-5 variants with even weights and the settings; single-variant hashes are unchanged", () => {
    const draft = { subject: "Spring courses", templateId: "t1", senderIdentityId: "s1", body: "", audienceType: "LEAD_LIST", audienceConfig: { leadListId: "l1" } };
    const single = campaignVersionContent(draft);
    expect(single.variants).toEqual([{ key: "A", weight: 100, subject: "Spring courses", templateId: "t1", senderIdentityId: "s1" }]);
    expect("abTest" in single).toBe(false);
    expect(campaignContentHash(campaignVersionContent({ ...draft, abTest: null }))).toBe(campaignContentHash(single));
    const withAb = campaignVersionContent({ ...draft, abTest: { ...ab, variants: [...ab.variants, { key: "C", subject: "Third", templateId: "t2", senderIdentityId: "s2" }] } });
    expect(withAb.variants.map(v => [v.key, v.weight, v.subject])).toEqual([["A", 34, "Spring courses"], ["B", 33, "New courses this spring"], ["C", 33, "Third"]]);
    expect(withAb.abTest).toEqual({ schema: 1, testPercent: 20, metric: "CLICKS", windowHours: 24, winnerRule: "MANUAL", seed: SEED });
    expect(isAbVersion(withAb)).toBe(true);
    expect(isAbVersion(single)).toBe(false);
    expect(campaignContentHash(withAb)).not.toBe(campaignContentHash(single));
  });
});

describe("automation split_test is deterministic per enrollment (no Math.random)", () => {
  it("the same automation, record and step always roll the same; others differ", () => {
    const key = splitTestKey({ automationId: "a1", entityType: "LEAD", entityId: "l1", nodeId: "n1" });
    expect(splitTestRoll(key)).toBe(splitTestRoll(key));
    expect(splitTestRoll(key)).toBeGreaterThanOrEqual(0);
    expect(splitTestRoll(key)).toBeLessThan(100);
    expect(splitTestIndex(key, 3)).toBe(splitTestIndex(key, 3));
    const rolls = Array.from({ length: 50 }, (_, i) => splitTestRoll(splitTestKey({ automationId: "a1", entityType: "LEAD", entityId: `l${i}`, nodeId: "n1" })));
    expect(new Set(rolls).size).toBeGreaterThan(45);
  });
  it("splits evenly across records (50/50 within 3 % over 20,000 records)", () => {
    let first = 0;
    for (let i = 0; i < 20_000; i++) if (splitTestIndex(splitTestKey({ automationId: "a1", entityType: "LEAD", entityId: `lead-${i}`, nodeId: "split" }), 2) === 0) first += 1;
    expect(Math.abs(first - 10_000)).toBeLessThan(600);
  });
  it("the automation engine no longer uses Math.random for split_test", () => {
    const text = readFileSync(path.join(process.cwd(), "src/lib/repositories/automations-postgres.ts"), "utf8");
    expect(text).not.toMatch(/Math\.random/);
    expect(text).toMatch(/splitTestKey\(\{ automationId: automation\.id/);
  });
});
