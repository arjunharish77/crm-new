import { describe, expect, it, vi } from "vitest";
import { MAX_ITEMS_PER_BULK_RESERVATION, reserveCreditsBulk } from "@/lib/server/comm-credits";

// P3 WP-3F (WP-I addition): reserveCreditsBulk refuses misuse before it touches the database. Its ledger
// behaviour (all or nothing, Q10 order, replay, partial-overlap conflict, one reservation + allocation + RESERVE
// entry per intent) and its timing against the per-recipient loop are proved natively by
// scripts/comm-campaign-execution-e2e.ts.

describe("reserveCreditsBulk input checks", () => {
  const client = () => ({ query: vi.fn(async () => ({ rows: [], rowCount: 0 })) });
  const item = (intentRef: string, recipients = 1) => ({ intentRef, recipients });
  it("refuses empty, oversized, duplicate, malformed and non-billable requests without a query", async () => {
    const cases: Array<[unknown, RegExp]> = [
      [{ tenantId: "t1", category: "MARKETING", items: [] }, /INVALID_ARGUMENT/],
      [{ tenantId: "t1", category: "MARKETING", items: Array.from({ length: MAX_ITEMS_PER_BULK_RESERVATION + 1 }, (_, i) => item(`r${i}`)) }, /INVALID_ARGUMENT/],
      [{ tenantId: "t1", category: "MARKETING", items: [item("r1"), item("r1")] }, /INVALID_ARGUMENT/],
      [{ tenantId: "t1", category: "MARKETING", items: [item("bad ref with spaces")] }, /INVALID_ARGUMENT/],
      [{ tenantId: "t1", category: "MARKETING", items: [item("r1", 0)] }, /INVALID_ARGUMENT/],
      [{ tenantId: "", category: "MARKETING", items: [item("r1")] }, /INVALID_ARGUMENT/],
      [{ tenantId: "t1", category: "AUTHENTICATION", items: [item("r1")] }, /NOT_BILLABLE_CATEGORY/],
      [{ tenantId: "t1", category: "NEWSLETTER", items: [item("r1")] }, /INVALID_ARGUMENT/],
    ];
    for (const [input, pattern] of cases) {
      const c = client();
      await expect(reserveCreditsBulk(c as never, input as never)).rejects.toThrow(pattern);
      expect(c.query).not.toHaveBeenCalled();
    }
  });
});
