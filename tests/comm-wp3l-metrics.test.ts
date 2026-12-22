import { describe, expect, it } from "vitest";
import { classifyTrackingRequest, dedupeWindow, linkBurst, FAST_CLICK_SECONDS } from "@/lib/communication-analytics/automation";
import {
  ATTRIBUTION_MODEL, CAVEATS, attributionWindowDays, datasetCsv, derivedRates, emptyCounts, engagementOrNa, lastEligibleClick, rate, type ClickTouch,
} from "@/lib/communication-analytics/metrics";
import { diffBucketRows } from "@/lib/server/comm-analytics-rollups";

// Communications P3 WP-3L: bot/scanner heuristics, rates with separate denominators and N/A, the
// versioned last-eligible-click model (Q15: 7 days, "attributed, not caused"), reconciliation diffs and
// formula-safe CSV.

const browser = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";

describe("automated click and open heuristics", () => {
  it("a browser click a while after delivery is human-like", () => {
    expect(classifyTrackingRequest({ kind: "CLICK", method: "GET", userAgent: browser, secondsSinceSend: 600 })).toEqual({ suspectedAutomated: false, reasons: [], clientClass: "BROWSER" });
  });

  it("flags scanners, libraries, headless browsers, prefetch, HEAD, no user agent and very fast clicks", () => {
    const cases: Array<[Parameters<typeof classifyTrackingRequest>[0], string[]]> = [
      [{ kind: "CLICK", method: "GET", userAgent: "Mozilla/5.0 (compatible; Barracuda Sentinel)", secondsSinceSend: 600 }, ["SCANNER_USER_AGENT"]],
      [{ kind: "CLICK", method: "GET", userAgent: "python-requests/2.31", secondsSinceSend: 600 }, ["SCANNER_USER_AGENT"]],
      [{ kind: "CLICK", method: "GET", userAgent: "Mozilla/5.0 HeadlessChrome/120.0", secondsSinceSend: 600 }, ["SCANNER_USER_AGENT"]],
      [{ kind: "CLICK", method: "GET", userAgent: browser, secPurpose: "prefetch;prerender", secondsSinceSend: 600 }, ["PREFETCH"]],
      [{ kind: "CLICK", method: "HEAD", userAgent: browser, secondsSinceSend: 600 }, ["HEAD_REQUEST"]],
      [{ kind: "CLICK", method: "GET", userAgent: null, secondsSinceSend: 600 }, ["NO_USER_AGENT"]],
      [{ kind: "CLICK", method: "GET", userAgent: browser, secondsSinceSend: FAST_CLICK_SECONDS - 1 }, ["FAST_AFTER_SEND"]],
    ];
    for (const [facts, reasons] of cases) {
      const verdict = classifyTrackingRequest(facts);
      expect(verdict.suspectedAutomated).toBe(true);
      expect(verdict.reasons).toEqual(reasons);
    }
    expect(classifyTrackingRequest({ kind: "CLICK", method: "GET", userAgent: browser, secondsSinceSend: FAST_CLICK_SECONDS }).suspectedAutomated).toBe(false);
  });

  it("image proxies count as (estimated) opens, labelled but not flagged; an open within seconds of sending is automatic (22 Dec 2026)", () => {
    const proxy = "Mozilla/5.0 (Windows NT 5.1; rv:11.0) Gecko Firefox/11.0 (via ggpht.com GoogleImageProxy)";
    // The Unnati Vidya test: a browser-like fetch 2 s after SES accepted (automatic), the person's Gmail-app open at 22 s.
    expect(classifyTrackingRequest({ kind: "OPEN", method: "GET", userAgent: browser, secondsSinceSend: 2 })).toEqual({ suspectedAutomated: true, reasons: ["FAST_AFTER_SEND"], clientClass: "BROWSER" });
    expect(classifyTrackingRequest({ kind: "OPEN", method: "GET", userAgent: proxy, secondsSinceSend: 22 })).toEqual({ suspectedAutomated: false, reasons: [], clientClass: "IMAGE_PROXY" });
    expect(classifyTrackingRequest({ kind: "OPEN", method: "GET", userAgent: proxy, secondsSinceSend: 1 })).toEqual({ suspectedAutomated: true, reasons: ["FAST_AFTER_SEND"], clientClass: "IMAGE_PROXY" });
    expect(classifyTrackingRequest({ kind: "OPEN", method: "GET", userAgent: browser, secondsSinceSend: 10 }).suspectedAutomated).toBe(false);
    expect(classifyTrackingRequest({ kind: "OPEN", method: "GET", userAgent: browser, secondsSinceSend: null }).suspectedAutomated).toBe(false);
  });

  it("a burst of three different links within seconds is automated; two links or a spread are not", () => {
    const t = new Date("2026-12-14T10:00:00Z");
    const at = (s: number) => new Date(t.getTime() + s * 1000);
    expect(linkBurst([{ id: "a", linkKey: "link-1", occurredAt: at(0) }, { id: "b", linkKey: "link-2", occurredAt: at(1) }], { linkKey: "link-3", occurredAt: at(2) })).toEqual({ burst: true, memberIds: ["a", "b"] });
    expect(linkBurst([{ id: "a", linkKey: "link-1", occurredAt: at(0) }], { linkKey: "link-2", occurredAt: at(1) }).burst).toBe(false);
    expect(linkBurst([{ id: "a", linkKey: "link-1", occurredAt: at(0) }, { id: "b", linkKey: "link-1", occurredAt: at(1) }], { linkKey: "link-1", occurredAt: at(2) }).burst).toBe(false);
    expect(linkBurst([{ id: "a", linkKey: "link-1", occurredAt: at(-60) }, { id: "b", linkKey: "link-2", occurredAt: at(-30) }], { linkKey: "link-3", occurredAt: at(0) }).burst).toBe(false);
  });

  it("dedupe windows: 10 s for clicks, 60 s for opens", () => {
    const t = new Date("2026-12-14T10:00:00Z");
    expect(dedupeWindow("CLICK", t)).toBe(dedupeWindow("CLICK", new Date(t.getTime() + 9_999)));
    expect(dedupeWindow("CLICK", t)).not.toBe(dedupeWindow("CLICK", new Date(t.getTime() + 10_000)));
    expect(dedupeWindow("OPEN", t)).toBe(dedupeWindow("OPEN", new Date(t.getTime() + 59_999)));
  });
});

describe("rates and N/A", () => {
  it("separate denominators; zero denominators are N/A, never 0", () => {
    const c = { ...emptyCounts(), messages: 100, accepted: 90, delivered: 80, bounced: 9, complained: 1, deliveredClickTracked: 80, deliveredOpenTracked: 0, clicksUnique: 8, clicksHumanUnique: 6, clicksTotal: 12 };
    expect(derivedRates(c)).toMatchObject({ deliveryRate: 0.8889, bounceRate: 0.1, complaintRate: 0.0125, clickRate: 0.1, humanClickRate: 0.075, openRateEstimate: null, clickToOpenRate: null });
    expect(rate(1, 0)).toBeNull();
    expect(derivedRates(emptyCounts())).toEqual({ deliveryRate: null, bounceRate: null, complaintRate: null, openRateEstimate: null, clickRate: null, humanClickRate: null, clickToOpenRate: null });
    expect(engagementOrNa(emptyCounts())).toEqual({ opensTotal: null, opensUnique: null, clicksTotal: null, clicksUnique: null, clicksHumanUnique: null, clicksAutomated: null });
    expect(engagementOrNa({ ...emptyCounts(), deliveredClickTracked: 5 }).clicksUnique).toBe(0);
  });
});

describe("attribution: LAST_ELIGIBLE_COMMUNICATION_CLICK v1", () => {
  const conversion = new Date("2026-12-14T12:00:00Z");
  const before = (ms: number) => new Date(conversion.getTime() - ms);
  const DAY = 86_400_000;
  const touch = (id: string, at: Date, extra: Partial<ClickTouch> = {}): ClickTouch => ({ id, occurredAt: at, campaignId: "camp-1", runId: "run-1", variantKey: "A", linkKey: "link-1", ...extra });

  it("is labelled attributed, not caused, with a 7-day default window (1-30 allowed)", () => {
    expect(ATTRIBUTION_MODEL).toMatchObject({ id: "LAST_ELIGIBLE_COMMUNICATION_CLICK", version: 1, windowDays: 7, label: "Attributed, not caused" });
    expect(CAVEATS.attribution).toContain("Attributed, not caused");
    expect(attributionWindowDays(undefined)).toBe(7);
    expect(attributionWindowDays("30")).toBe(30);
    for (const bad of ["0", "31", "2.5", "x"]) expect(() => attributionWindowDays(bad)).toThrow(/ATTRIBUTION_WINDOW_INVALID/);
  });

  it("credits the latest eligible click within the window before the conversion", () => {
    const clicks = [touch("a", before(3 * DAY)), touch("b", before(DAY), { linkKey: "link-2" }), touch("c", before(-60_000))];
    expect(lastEligibleClick(conversion, clicks)?.id).toBe("b");
  });

  it("window edges: exactly 7 days counts, a millisecond more does not; clicks after the conversion never count", () => {
    expect(lastEligibleClick(conversion, [touch("edge", before(7 * DAY))])?.id).toBe("edge");
    expect(lastEligibleClick(conversion, [touch("old", before(7 * DAY + 1))])).toBeNull();
    expect(lastEligibleClick(conversion, [touch("after", new Date(conversion.getTime() + 1))])).toBeNull();
    expect(lastEligibleClick(conversion, [touch("old", before(10 * DAY))], 30)?.id).toBe("old");
  });

  it("automated clicks and clicks outside a campaign never count; ties go to the larger id", () => {
    expect(lastEligibleClick(conversion, [touch("bot", before(1000), { suspectedAutomated: true }), touch("human", before(DAY))])?.id).toBe("human");
    expect(lastEligibleClick(conversion, [touch("wf", before(1000), { campaignId: null })])).toBeNull();
    expect(lastEligibleClick(conversion, [touch("a1", before(1000)), touch("a2", before(1000))])?.id).toBe("a2");
  });
});

describe("reconciliation diff", () => {
  it("reports every metric that differs, and rows missing on either side", () => {
    const stored = [{ rowKind: "MESSAGE", dimensionHash: "h1", messages: 10, delivered: 9 }, { rowKind: "LINK", dimensionHash: "h2", clicksTotal: 3 }];
    const fresh = [{ rowKind: "MESSAGE", dimensionHash: "h1", messages: 10, delivered: 10 }, { rowKind: "MESSAGE", dimensionHash: "h3", messages: 1 }];
    const diffs = diffBucketRows(stored, fresh);
    expect(diffs).toEqual(expect.arrayContaining([
      { rowKind: "MESSAGE", dimensionHash: "h1", metric: "delivered", expected: 10, actual: 9 },
      { rowKind: "LINK", dimensionHash: "h2", metric: "clicksTotal", expected: 0, actual: 3 },
      { rowKind: "MESSAGE", dimensionHash: "h3", metric: "messages", expected: 1, actual: 0 },
    ]));
    expect(diffs).toHaveLength(3);
    expect(diffBucketRows(fresh, fresh)).toEqual([]);
  });
});

describe("CSV export safety", () => {
  it("neutralises formula starts in every cell (headers and notes too), writes N/A, keeps numbers", () => {
    const csv = datasetCsv(
      [{ key: "name", label: "=Campaign", kind: "text" }, { key: "clicks", label: "Clicks", kind: "count" }, { key: "rate", label: "Rate", kind: "rate" }],
      [
        { name: '=HYPERLINK("http://evil.example","x")', clicks: 5, rate: null },
        { name: "+cmd|' /C calc'!A0", clicks: -3, rate: 0.25 },
        { name: "@SUM(A1)", clicks: 0, rate: 0 },
        { name: "\tTab", clicks: 1, rate: 1 },
        { name: "-2+3", clicks: 1, rate: 1 },
      ],
      ["=attributed, not caused"],
    );
    const lines = csv.trimEnd().split("\r\n");
    expect(lines[0]).toBe(`"'=Campaign","Clicks","Rate"`);
    expect(lines[1]).toBe(`"'=HYPERLINK(""http://evil.example"",""x"")","5","N/A"`);
    expect(lines[2]).toBe(`"'+cmd|' /C calc'!A0","-3","0.25"`);
    expect(lines[3]).toBe(`"'@SUM(A1)","0","0"`);
    expect(lines[4]).toBe(`"'\tTab","1","1"`);
    expect(lines[5]).toBe(`"'-2+3","1","1"`);
    expect(lines[6]).toBe(`"Note: =attributed, not caused"`);
    for (const line of lines) for (const cell of line.split(/","/)) expect(cell.replace(/^"/, "")).not.toMatch(/^[=+@\t]/);
  });
});
