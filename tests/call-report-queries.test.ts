import { beforeEach, describe, expect, it, vi } from "vitest";

// Review 24 Dec 2026. The figures of the call reports are checked against a real database in
// scripts/call-reports-smoke.ts; this keeps the rule in the query itself.
const db = vi.hoisted(() => ({ query: vi.fn(async (_sql: string, _values?: unknown[]): Promise<any[]> => []) }));
vi.mock("@/lib/db/query", () => ({ query: db.query, queryOne: vi.fn(async () => null), execute: vi.fn(), queryAsSystem: db.query, queryOneAsSystem: vi.fn(async () => null), executeAsSystem: vi.fn(), jsonbParam: (value: unknown) => value }));
vi.mock("@/lib/server/date-format", async (original) => ({ ...(await original<typeof import("@/lib/server/date-format")>()), getTenantTimeZone: vi.fn(async () => "Asia/Kolkata") }));

import { readCallReportSettings } from "@/lib/call-report-settings";
import { CallSql, NO_CALL_FILTERS, type CallEnv } from "@/lib/server/reports/calls/query";

const env = (): CallEnv => ({
  user: { id: "admin", tenantId: "t", isTenantAdmin: true }, tenantId: "t", filters: NO_CALL_FILTERS, ignored: [], timeZone: "Asia/Kolkata",
  now: new Date("2026-12-24T06:00:00.000Z"), today: "2026-12-24", settings: readCallReportSettings(null), stages: [], people: null, manager: true, sourceHidden: false,
});
const textOf = async (add: (sql: CallSql) => Promise<void>) => {
  const sql = new CallSql(env());
  await add(sql);
  await sql.run("select 1");
  return String(db.query.mock.calls.at(-1)![0]).replace(/\s+/g, " ");
};

beforeEach(() => db.query.mockClear());

describe("a promised callback still to come", () => {
  // Callback promised for 30 Dec, then "Not interested" on 24 Dec with no callback: the promise was
  // replaced, so the lead's own follow-up limit counts again from the 24th.
  it("keeps a lead out of 'not followed up' and 'given up' only while nothing has settled it", async () => {
    for (const add of [(sql: CallSql) => sql.addCoverage(), (sql: CallSql) => sql.addAttempts()]) {
      const text = await textOf(add);
      const later = text.match(/bool_or\(([^()]*?)\) as later/)![1];
      expect(later).toMatch(/^kept\."callbackAt" > \$\d+::timestamptz and kept\."doneAt" is null$/);
      // What settles a promise is what the follow-up report itself calls done.
      expect(text).toContain('done.at as "doneAt"');
      expect(text).toContain("bool_or(kept.state = 'MISSED') as missed");
    }
  });
});
