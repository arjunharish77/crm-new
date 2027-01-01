import { describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ executeAsSystem: vi.fn().mockResolvedValue(3), queryAsSystem: vi.fn().mockResolvedValue([]) }));
vi.mock("@/lib/db/query", () => db);
const told = vi.hoisted(() => ({ reportWarning: vi.fn() }));
vi.mock("@/lib/server/error-reporting", () => told);

import { ENDED_IMPORT_ROWS, HOUSEKEEPING_RULES, OLD_ENTRY_COUNTS, VOICE_BOT_SESSION_CLOSING, runHousekeeping } from "@/lib/server/housekeeping";

describe("housekeeping (round-2 plan B14)", () => {
  it("closes stale voice bot conversations, then deletes in bounded batches, one statement per rule", async () => {
    const removed = await runHousekeeping(100);
    expect(db.executeAsSystem).toHaveBeenCalledTimes(VOICE_BOT_SESSION_CLOSING.length + HOUSEKEEPING_RULES.length + 2);
    const calls = db.executeAsSystem.mock.calls;
    expect(calls.slice(0, VOICE_BOT_SESSION_CLOSING.length).map(([sql]) => sql)).toEqual(VOICE_BOT_SESSION_CLOSING);
    expect(calls.at(-2)).toEqual([ENDED_IMPORT_ROWS, [100]]); // clears the rows of an import that ended, never the import
    expect(calls.at(-1)).toEqual([OLD_ENTRY_COUNTS, [100]]);
    for (const [sql, values] of calls.slice(VOICE_BOT_SESSION_CLOSING.length, -2)) {
      expect(sql).toMatch(/^delete from "\w+" where id in \(select id from "\w+" where .+ limit \$1\)$/);
      expect(values).toEqual([100]);
    }
    expect(Object.values(removed).every((count) => count === 3)).toBe(true);
  });

  it("says when a payout past draft doesn't add up, per workspace", async () => {
    const line = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await runHousekeeping(100);
    expect(told.reportWarning).not.toHaveBeenCalled();
    db.queryAsSystem.mockResolvedValueOnce([{ tenantId: "tenant-a", payouts: 2 }]);
    await runHousekeeping(100);
    expect(line.mock.calls[0][0]).toContain('"msg":"PAYOUTS_NOT_ADDING_UP"');
    expect(told.reportWarning).toHaveBeenCalledWith(expect.any(String), "payouts-not-adding-up:tenant-a", { tenantId: "tenant-a", payouts: 2 });
    line.mockRestore();
  });

  it("never removes unreviewed impersonation sessions or anything still pending", () => {
    const impersonation = HOUSEKEEPING_RULES.filter((rule) => rule.table === "UserSession" && rule.where.includes('"isImpersonation" = true'));
    expect(impersonation.every((rule) => rule.where.includes('"reviewedAt" is not null'))).toBe(true);
    for (const rule of HOUSEKEEPING_RULES.filter((item) => item.table === "WebhookOutbox" || item.table === "TenantAppDelivery")) {
      expect(rule.where).not.toMatch(/PENDING|SENDING/);
    }
  });
});
