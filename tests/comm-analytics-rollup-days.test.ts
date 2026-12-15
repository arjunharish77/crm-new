import { beforeEach, describe, expect, it, vi } from "vitest";

// Final-gate R1: an hourly bucket must recompute EVERY workspace-local day it overlaps. In Asia/Kolkata
// (+05:30) the 18:00 UTC hour is 23:30–00:30 IST, so messages queued 00:00–00:30 IST belong to the next
// local day; before the fix only the day of the hour's start was recomputed and reconciliation compared
// hourly rows only, so the gap was never repaired.

const db = vi.hoisted(() => ({
  queryAsSystem: vi.fn(),
  txQuery: vi.fn(),
}));

vi.mock("@/lib/db/query", () => ({ queryAsSystem: db.queryAsSystem }));
vi.mock("@/lib/server/logger", () => ({ logEvent: vi.fn() }));
vi.mock("@/lib/server/date-format", () => ({ getTenantTimeZone: vi.fn(async () => "Asia/Kolkata") }));
vi.mock("@/lib/server/comm-analytics-scope", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/comm-analytics-scope")>();
  return { ...actual, analyticsTenantScope: vi.fn(async (_tenantId: string, work: (tx: unknown) => Promise<unknown>) => work({ query: db.txQuery })) };
});

import { localDaysOverlappingHour } from "@/lib/server/comm-analytics-scope";
import { MESSAGE_ROWS_SQL, recomputeHour, reconcileCommunicationRollups } from "@/lib/server/comm-analytics-rollups";

const at = (iso: string) => new Date(iso);

/** Stand-in for PostgreSQL's `d::timestamp at time zone tz` (fixed offsets are enough for these fixtures). */
const OFFSET_MIN: Record<string, number> = { "Asia/Kolkata": 330 };
function boundsRows(days: string[], timeZone: string) {
  const offset = OFFSET_MIN[timeZone] ?? 0;
  return days.map((day) => {
    const start = new Date(Date.parse(`${day}T00:00:00Z`) - offset * 60_000);
    return { day, start, end: new Date(start.getTime() + 86_400_000) };
  });
}

describe("localDaysOverlappingHour", () => {
  it("Asia/Kolkata: the 18:00 UTC hour (23:30–00:30 IST) overlaps two local days", () => {
    expect(localDaysOverlappingHour(at("2026-12-14T18:00:00Z"), "Asia/Kolkata")).toEqual(["2026-12-14", "2026-12-15"]);
    // Any instant inside the hour gives the same hour.
    expect(localDaysOverlappingHour(at("2026-12-14T18:42:07Z"), "Asia/Kolkata")).toEqual(["2026-12-14", "2026-12-15"]);
    // Neighbouring hours sit inside one day.
    expect(localDaysOverlappingHour(at("2026-12-14T17:00:00Z"), "Asia/Kolkata")).toEqual(["2026-12-14"]);
    expect(localDaysOverlappingHour(at("2026-12-14T19:00:00Z"), "Asia/Kolkata")).toEqual(["2026-12-15"]);
  });

  it("Asia/Kathmandu (+05:45): the 18:00 UTC hour (23:45–00:45) overlaps two local days", () => {
    expect(localDaysOverlappingHour(at("2026-12-14T18:00:00Z"), "Asia/Kathmandu")).toEqual(["2026-12-14", "2026-12-15"]);
  });

  it("Europe/London: the hour ending at local midnight and the hour starting at it fall on their own days, DST included", () => {
    // Winter (GMT): midnight is 00:00 UTC.
    expect(localDaysOverlappingHour(at("2026-12-14T23:00:00Z"), "Europe/London")).toEqual(["2026-12-14"]);
    expect(localDaysOverlappingHour(at("2026-12-15T00:00:00Z"), "Europe/London")).toEqual(["2026-12-15"]);
    // Summer (BST, +01:00): midnight is 23:00 UTC the day before.
    expect(localDaysOverlappingHour(at("2026-06-30T22:00:00Z"), "Europe/London")).toEqual(["2026-06-30"]);
    expect(localDaysOverlappingHour(at("2026-06-30T23:00:00Z"), "Europe/London")).toEqual(["2026-07-01"]);
    // Spring forward (29 Mar 2026, 01:00 UTC) and fall back (25 Oct 2026, 01:00 UTC): 23-hour and 25-hour days.
    expect(localDaysOverlappingHour(at("2026-03-29T00:00:00Z"), "Europe/London")).toEqual(["2026-03-29"]);
    expect(localDaysOverlappingHour(at("2026-03-29T23:00:00Z"), "Europe/London")).toEqual(["2026-03-30"]);
    expect(localDaysOverlappingHour(at("2026-10-24T23:00:00Z"), "Europe/London")).toEqual(["2026-10-25"]);
    expect(localDaysOverlappingHour(at("2026-10-25T23:00:00Z"), "Europe/London")).toEqual(["2026-10-25"]);
    expect(localDaysOverlappingHour(at("2026-10-26T00:00:00Z"), "Europe/London")).toEqual(["2026-10-26"]);
  });

  it("America/New_York: midnight moves with DST (05:00 UTC in winter, 04:00 UTC in summer)", () => {
    expect(localDaysOverlappingHour(at("2026-12-15T04:00:00Z"), "America/New_York")).toEqual(["2026-12-14"]);
    expect(localDaysOverlappingHour(at("2026-12-15T05:00:00Z"), "America/New_York")).toEqual(["2026-12-15"]);
    expect(localDaysOverlappingHour(at("2026-07-01T03:00:00Z"), "America/New_York")).toEqual(["2026-06-30"]);
    expect(localDaysOverlappingHour(at("2026-07-01T04:00:00Z"), "America/New_York")).toEqual(["2026-07-01"]);
    // Spring forward 8 Mar 2026 07:00 UTC; fall back 1 Nov 2026 06:00 UTC.
    expect(localDaysOverlappingHour(at("2026-03-08T05:00:00Z"), "America/New_York")).toEqual(["2026-03-08"]);
    expect(localDaysOverlappingHour(at("2026-03-09T03:00:00Z"), "America/New_York")).toEqual(["2026-03-08"]);
    expect(localDaysOverlappingHour(at("2026-03-09T04:00:00Z"), "America/New_York")).toEqual(["2026-03-09"]);
    expect(localDaysOverlappingHour(at("2026-11-02T04:00:00Z"), "America/New_York")).toEqual(["2026-11-01"]);
    expect(localDaysOverlappingHour(at("2026-11-02T05:00:00Z"), "America/New_York")).toEqual(["2026-11-02"]);
  });

  it("never misses a local day any minute of the hour falls on (every hour of 2026, 5-minute samples)", () => {
    const format = (zone: string) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" });
    for (const zone of ["Asia/Kolkata", "Europe/London", "America/New_York", "Asia/Kathmandu"]) {
      const f = format(zone);
      const start = Date.parse("2026-01-01T00:00:00Z");
      let straddling = 0;
      for (let hour = start; hour < start + 365 * 86_400_000; hour += 3_600_000) {
        const days = localDaysOverlappingHour(new Date(hour), zone);
        expect(days.length).toBeLessThanOrEqual(2);
        if (days.length === 2) straddling += 1;
        for (let minute = 0; minute < 60; minute += 5) {
          const day = f.format(new Date(hour + minute * 60_000));
          if (!days.includes(day)) throw new Error(`${zone} ${new Date(hour).toISOString()} +${minute}m: ${day} missing from ${days.join(",")}`);
        }
      }
      // Half/quarter-hour zones straddle once a day; whole-hour zones never.
      expect(straddling).toBe(zone === "Asia/Kolkata" || zone === "Asia/Kathmandu" ? 365 : 0);
    }
  });
});

describe("recomputeHour", () => {
  beforeEach(() => {
    db.queryAsSystem.mockReset();
    db.txQuery.mockReset();
    db.txQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes("from unnest($1::date[]) as d")) return { rows: boundsRows(params[0] as string[], params[1] as string), rowCount: 0 };
      return { rows: [], rowCount: 0 };
    });
  });

  const dailyCalls = (verb: "delete" | "insert") => db.txQuery.mock.calls
    .filter(([sql]) => String(sql).trimStart().startsWith(verb) && String(sql).includes(`"CommunicationRollupDaily"`))
    .map(([, params]) => params as unknown[]);

  it("Asia/Kolkata 18:00 UTC: recomputes both IST days with their own windows", async () => {
    const result = await recomputeHour("t1", at("2026-12-14T18:10:00Z"), "Asia/Kolkata");
    expect(result.days).toEqual(["2026-12-14", "2026-12-15"]);
    expect(dailyCalls("delete").map((p) => p[1])).toEqual(["2026-12-14", "2026-12-15"]);
    const inserts = dailyCalls("insert");
    expect(inserts).toHaveLength(4); // message rows + link rows, per day
    // 15 Dec IST starts at 14 Dec 18:30 UTC: the 00:00–00:30 IST messages are inside its window.
    expect(inserts.filter((p) => p[3] === "2026-12-15").every((p) => p[1] === "2026-12-14T18:30:00.000Z" && p[2] === "2026-12-15T18:30:00.000Z")).toBe(true);
    expect(inserts.filter((p) => p[3] === "2026-12-14").every((p) => p[1] === "2026-12-13T18:30:00.000Z")).toBe(true);
    // Day locks are taken in ascending order (one lock order for every caller).
    const locks = db.txQuery.mock.calls.filter(([sql]) => String(sql).includes("pg_advisory_xact_lock")).map(([, p]) => (p as string[])[0]);
    expect(locks).toEqual(["comm-rollup-hour:t1:2026-12-14T18:00:00.000Z", "comm-rollup-day:t1:Asia/Kolkata:2026-12-14", "comm-rollup-day:t1:Asia/Kolkata:2026-12-15"]);
  });

  it("an hour inside one day recomputes only that day", async () => {
    const result = await recomputeHour("t1", at("2026-12-14T19:00:00Z"), "Asia/Kolkata");
    expect(result.days).toEqual(["2026-12-15"]);
    expect(dailyCalls("delete").map((p) => p[1])).toEqual(["2026-12-15"]);
  });

  it("Europe/London and America/New_York hours starting at local midnight recompute the new day only", async () => {
    expect((await recomputeHour("t1", at("2026-06-30T23:00:00Z"), "Europe/London")).days).toEqual(["2026-07-01"]);
    expect((await recomputeHour("t1", at("2026-12-15T05:00:00Z"), "America/New_York")).days).toEqual(["2026-12-15"]);
  });
});

describe("reconcileCommunicationRollups (daily rows)", () => {
  beforeEach(() => {
    db.queryAsSystem.mockReset();
    db.txQuery.mockReset();
  });

  it("finds and repairs a missing 00:00–00:30 IST day although every hourly row matches", async () => {
    const now = at("2026-12-15T12:00:00Z");
    db.queryAsSystem.mockImplementation(async (sql: string) => {
      if (sql.includes(`from "CommunicationMessageDimension"`)) return [{ tenantId: "t1", bucketStart: at("2026-12-14T18:00:00Z") }];
      return [];
    });
    const freshRow = { rowKind: "MESSAGE", dimensionHash: "h".repeat(64), messages: 3 };
    db.txQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes("from unnest($1::date[]) as d")) return { rows: boundsRows(params[0] as string[], params[1] as string), rowCount: 0 };
      // The hourly bucket is stored correctly (fresh == stored).
      if (sql.includes(`from "CommunicationRollupHourly" where`)) return { rows: [freshRow], rowCount: 1 };
      // Fresh computation: three messages at 00:10 IST on 15 Dec (inside 14 Dec 18:00–19:00 UTC).
      if (sql === MESSAGE_ROWS_SQL) {
        const [, from, to] = params as string[];
        const inside = Date.parse(from) <= Date.parse("2026-12-14T18:40:00Z") && Date.parse("2026-12-14T18:40:00Z") < Date.parse(to);
        return { rows: inside ? [freshRow] : [], rowCount: 0 };
      }
      // Stored daily rows: 15 Dec is empty (the R1 gap); 14 Dec has nothing either, correctly.
      return { rows: [], rowCount: 0 };
    });
    const summary = await reconcileCommunicationRollups({ days: 3, tenantId: "t1", now });
    expect(summary.buckets).toBe(1);
    expect(summary.days).toBe(2);
    expect(summary.mismatches).toBe(1);
    expect(summary.repaired).toBe(1);
    expect(summary.failed).toBe(0);
    const recorded = db.txQuery.mock.calls.filter(([sql]) => String(sql).includes(`insert into "CommunicationRollupReconciliation"`)).map(([, p]) => p as unknown[]);
    expect(recorded).toHaveLength(1);
    expect(recorded[0][3]).toBe("2026-12-14T18:30:00.000Z");
    expect(recorded[0][6]).toBe("daily.messages");
    // The repair recomputed 15 Dec (and only it).
    const repairedDays = db.txQuery.mock.calls.filter(([sql]) => String(sql).trimStart().startsWith("delete") && String(sql).includes(`"CommunicationRollupDaily"`)).map(([, p]) => (p as unknown[])[1]);
    expect(repairedDays).toEqual(["2026-12-15"]);
  });
});
