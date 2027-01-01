import { describe, it, expect, beforeEach, vi } from "vitest";
import type { FixtureDb } from "./helpers/supabase-mock";

const fixture = vi.hoisted(() => ({ db: {} as FixtureDb, approval: {} as Record<string, unknown>, written: [] as Array<[string, any[]]> }));

function setFixtureDb(db: FixtureDb) {
  fixture.db = db;
}

function rows(table: string) {
  fixture.db[table] = fixture.db[table] ?? [];
  return fixture.db[table];
}

function assignDynamicUpdate(sql: string, target: Record<string, any>, params: any[]) {
  const setClause = sql.match(/set\s+([\s\S]+?)\s+where/i)?.[1] ?? "";
  const columns = [...setClause.matchAll(/"?([A-Za-z][A-Za-z0-9]*)"?\s*=\s*\$\d+/g)].map((match) => match[1]);
  columns.forEach((column, index) => {
    target[column] = params[index];
  });
}

vi.mock("@/lib/db/query", () => ({
  query: async (sql: string, params: any[] = []) => {
    if (sql.includes('from "PayoutCycle"') && sql.includes('order by "startDate" desc')) {
      return rows("PayoutCycle")
        .filter((row) => row.tenantId === params[0])
        .sort((a, b) => String(b.startDate ?? "").localeCompare(String(a.startDate ?? "")));
    }
    if (sql.includes('from "User"')) {
      const ids = params[1] ?? [];
      return rows("User").filter((row) => row.tenantId === params[0] && ids.includes(row.id));
    }
    if (sql.includes('from "PartnerProfile"')) {
      const ids = params[1] ?? [];
      return rows("PartnerProfile").filter((row) => row.tenantId === params[0] && ids.includes(row.userId));
    }
    return [];
  },
  queryOne: async (sql: string, params: any[] = []) => {
    if (sql.includes('as "addsUp"')) return { endDate: "2026-02-01T00:00:00.000Z", ended: true, toPay: true, belowMinimum: false, addsUp: true, ...fixture.approval };
    if (sql.includes('from "PartnerPayoutSettings"')) {
      return rows("PartnerPayoutSettings").find((row) => row.tenantId === params[0]) ?? null;
    }
    if (sql.includes('from "PayoutCycle"')) {
      return rows("PayoutCycle").find((row) => row.tenantId === params[0] && row.id === params[1]) ?? null;
    }
    if (sql.includes('from "Payout"')) {
      return rows("Payout").find((row) => row.tenantId === params[0] && row.id === params[1]) ?? null;
    }
    if (sql.includes('update "Payout"') && sql.includes('"totalCommissionAmount" = "totalCommissionAmount" + $1')) {
      const row = rows("Payout").find((payout) => payout.tenantId === params[2] && payout.id === params[3]);
      if (!row) return null;
      Object.assign(row, { totalCommissionAmount: row.totalCommissionAmount + params[0], updatedAt: params[1] });
      return row;
    }
    if (sql.includes('update "Payout"') && sql.includes('"isHeld" = true')) {
      const row = rows("Payout").find((payout) => payout.tenantId === params[3] && payout.id === params[4]);
      if (!row) return null;
      Object.assign(row, { isHeld: true, holdReason: params[0], heldAt: params[1], heldBy: params[2], updatedAt: params[1] });
      return row;
    }
    if (sql.includes('update "Payout"') && sql.includes('"isHeld" = false')) {
      const row = rows("Payout").find((payout) => payout.tenantId === params[2] && payout.id === params[3]);
      if (!row) return null;
      Object.assign(row, { isHeld: false, releasedAt: params[0], releasedBy: params[1], updatedAt: params[0] });
      return row;
    }
    if (sql.includes('update "Payout"')) {
      const row = rows("Payout").find((payout) => payout.tenantId === params.at(-2) && payout.id === params.at(-1));
      if (!row) return null;
      assignDynamicUpdate(sql, row, params);
      return row;
    }
    return null;
  },
  execute: async (sql: string, params: any[] = []) => { fixture.written.push([sql, params]); return 1; },
}));

// F15 fix (WP10): transitionPayoutStatus/holdPayout/releasePayoutHold now run their read-lock-
// write sequence inside withTransaction (a real `for update` row lock against real Postgres);
// this fixture-DB suite mocks query()/queryOne()/execute() directly with an in-memory fake, so
// withTransaction is shimmed to just invoke its callback -- the fake query/queryOne/execute
// above ignore the extra `client` argument entirely, so every existing fixture-based assertion
// keeps working unchanged.
vi.mock("@/lib/db/transaction", () => ({
  withTransaction: (_user: unknown, fn: (client: unknown) => unknown) => fn({}),
}));

vi.mock("@/lib/server/crm", () => ({
  createAuditLog: vi.fn(async () => null),
}));

const partnerAccessMocks = vi.hoisted(() => ({
  rollups: new Map<string, { partnerId: string; partnerOrganizationId: string | null; memberUserIds: string[] }>(),
  resolvePartnerRollupTargets: vi.fn(async (_tenantId: string, userIds: string[]) => new Map(
    userIds.map((userId) => [
      userId,
      partnerAccessMocks.rollups.get(userId) ?? { partnerId: userId, partnerOrganizationId: null, memberUserIds: [userId] },
    ]),
  )),
}));

vi.mock("@/lib/server/partner-access", () => ({
  resolvePartnerRollupTargets: partnerAccessMocks.resolvePartnerRollupTargets,
  resolvePartnerRollupTarget: vi.fn(async (_tenantId: string, userId: string) => (
    partnerAccessMocks.rollups.get(userId) ?? { partnerId: userId, partnerOrganizationId: null, memberUserIds: [userId] }
  )),
  getPayoutVisiblePartnerUserIds: vi.fn(async (_user: unknown) => []),
  canAccessPayoutModule: vi.fn(async () => true),
  userMatchesTargetingConfig: vi.fn(async () => true),
}));

const commissionMocks = vi.hoisted(() => ({
  writeCommissionLedgerEntry: vi.fn(async (_user: unknown, input: any) => ({
    id: "ledger-adjustment-1",
    tenantId: TENANT,
    partnerId: input.partnerId,
    opportunityId: input.opportunityId ?? null,
    commissionRuleId: input.commissionRuleId ?? null,
    entryType: input.entryType,
    baseAmount: input.baseAmount ?? null,
    commissionAmount: input.commissionAmount,
    calculationSnapshot: input.calculationSnapshot ?? null,
    triggerEvent: input.triggerEvent ?? null,
    correctsEntryId: input.correctsEntryId ?? null,
    createdAt: input.createdAt ?? new Date().toISOString(),
    createdBy: "admin-1",
  })),
}));

vi.mock("@/lib/server/commission", () => ({
  writeCommissionLedgerEntry: commissionMocks.writeCommissionLedgerEntry,
}));

import {
  computeNextCycleWindow,
  approvePayout,
  markPayoutPaid,
  createPayoutAdjustment,
} from "@/lib/server/payouts";

const TENANT = "tenant-a";
const adminUser = { id: "admin-1", tenantId: TENANT };
const PARTNER_A = "partner-a";

beforeEach(() => {
  setFixtureDb({});
  fixture.approval = {};
  fixture.written = [];
  partnerAccessMocks.rollups.clear();
  partnerAccessMocks.resolvePartnerRollupTargets.mockClear();
  commissionMocks.writeCommissionLedgerEntry.mockClear();
});

describe("computeNextCycleWindow", () => {
  const india = "Asia/Kolkata", newYork = "America/New_York";
  const monthly = (cycleAnchorDay = 1) => ({ cycleFrequency: "MONTHLY" as const, cycleAnchorDay });
  /** The first and the last day by the workspace's clock, after a check that both borders are its midnights. */
  const days = (window: { startDate: Date; endDate: Date; cycleLabel: string }, zone: string) => {
    const clock = (at: Date) => new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at);
    expect([clock(window.startDate), clock(window.endDate)]).toEqual(["00:00", "00:00"]);
    return window.cycleLabel;
  };

  it("monthly: the first cycle is the period that holds today, from the anchor day", () => {
    const now = new Date("2026-01-15T06:00:00.000Z");
    expect(days(computeNextCycleWindow(monthly(1), null, now, india), india)).toBe("01/01/2026 to 31/01/2026");
    expect(days(computeNextCycleWindow(monthly(15), null, now, india), india)).toBe("15/01/2026 to 14/02/2026");
    expect(days(computeNextCycleWindow(monthly(16), null, now, india), india)).toBe("16/12/2025 to 15/01/2026");
  });

  it("today is the workspace's day, in India and west of Greenwich", () => {
    const now = new Date("2026-01-31T20:00:00.000Z"); // 1 Feb 01:30 in India, 31 Jan 15:00 in New York
    expect(days(computeNextCycleWindow(monthly(), null, now, india), india)).toBe("01/02/2026 to 28/02/2026");
    expect(days(computeNextCycleWindow(monthly(), null, now, newYork), newYork)).toBe("01/01/2026 to 31/01/2026");
  });

  it("monthly: on the 31st it takes the last day of a short month, and comes back to the 31st", () => {
    const names: string[] = [];
    let end: Date | null = null;
    for (let i = 0; i < 4; i++) {
      const window = computeNextCycleWindow(monthly(31), end, new Date("2028-01-31T10:00:00.000Z"), india);
      if (end) expect(window.startDate).toEqual(end);
      names.push(days(window, india));
      end = window.endDate;
    }
    expect(names).toEqual(["31/01/2028 to 28/02/2028", "29/02/2028 to 30/03/2028", "31/03/2028 to 29/04/2028", "30/04/2028 to 30/05/2028"]);
  });

  it("follows an old cycle that ended at an odd hour, up to the next border", () => {
    const oddEnd = new Date("2026-10-14T08:17:31.000Z");
    const window = computeNextCycleWindow(monthly(), oddEnd, undefined, india);
    expect([window.startDate, window.endDate.toISOString(), window.cycleLabel]).toEqual([oddEnd, "2026-10-31T18:30:00.000Z", "14/10/2026 to 31/10/2026"]);
    expect(computeNextCycleWindow({ cycleFrequency: "BIWEEKLY" }, oddEnd, undefined, india).endDate.toISOString()).toBe("2026-10-27T18:30:00.000Z");
  });

  it("two weeks and custom lengths count days of the calendar, also over a change of the clock", () => {
    const start = new Date("2026-03-01T05:00:00.000Z"); // midnight in New York; the clock goes forward on 8 March
    expect(days(computeNextCycleWindow({ cycleFrequency: "BIWEEKLY" }, start, undefined, newYork), newYork)).toBe("01/03/2026 to 14/03/2026");
    expect(days(computeNextCycleWindow({ cycleFrequency: "CUSTOM_DAYS", customIntervalDays: 45 }, start, undefined, newYork), newYork)).toBe("01/03/2026 to 14/04/2026");
    expect(days(computeNextCycleWindow({ cycleFrequency: "CUSTOM_DAYS", customIntervalDays: null }, start, undefined, newYork), newYork)).toBe("01/03/2026 to 30/03/2026");
  });
});

// Which entries a payout gets and what they add up to is worked out by the database: scripts/payouts-paid-once-smoke.ts.

describe("Payout status transitions", () => {
  function draftPayout(overrides: Record<string, unknown> = {}) {
    return {
      id: "payout-1",
      tenantId: TENANT,
      payoutCycleId: "cycle-1",
      partnerId: PARTNER_A,
      totalCommissionAmount: 500,
      status: "DRAFT",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ...overrides,
    };
  }

  it("DRAFT -> APPROVED succeeds", async () => {
    setFixtureDb({ Payout: [draftPayout()] });
    const updated = await approvePayout(adminUser, "payout-1");
    expect(updated?.status).toBe("APPROVED");
    expect(updated?.approvedBy).toBe(adminUser.id);
  });

  it("is approved only after the end of its cycle, when its entries add up and there is enough to pay (INT-01)", async () => {
    const said = async (approval: Record<string, unknown>) => {
      setFixtureDb({ Payout: [draftPayout()] });
      fixture.approval = approval;
      const error: any = await approvePayout(adminUser, "payout-1").then(() => null, (refusal) => refusal);
      expect(fixture.db.Payout[0].status).toBe("DRAFT");
      return [error.code, error.message];
    };
    expect(await said({ ended: false, endDate: new Date("2026-01-31T18:30:00.000Z"), addsUp: false })).toEqual(["PAYOUT_CYCLE_RUNNING", "This payout can be approved from 01/02/2026, when its cycle has ended."]);
    expect((await said({ addsUp: false }))[0]).toBe("PAYOUT_NOT_ADDING_UP");
    expect((await said({ toPay: false }))[0]).toBe("PAYOUT_NOTHING_TO_PAY");
    expect((await said({ belowMinimum: true }))[0]).toBe("PAYOUT_BELOW_MINIMUM");
  });

  it("DRAFT -> PAID is rejected (must go through APPROVED first)", async () => {
    setFixtureDb({ Payout: [draftPayout()] });
    await expect(markPayoutPaid(adminUser, "payout-1", "UTR123")).rejects.toThrow("INVALID_PAYOUT_TRANSITION");
  });

  it("APPROVED -> PAID succeeds and requires a payment reference", async () => {
    setFixtureDb({
      PartnerPayoutSettings: [{ id: "settings-1", tenantId: TENANT, requireInvoiceBeforePayment: false }],
      Payout: [draftPayout({ status: "APPROVED" })],
    });
    await expect(markPayoutPaid(adminUser, "payout-1", "")).rejects.toThrow("PAYMENT_REFERENCE_REQUIRED");

    const updated = await markPayoutPaid(adminUser, "payout-1", "UTR123456");
    expect(updated?.status).toBe("PAID");
    expect(updated?.paymentReference).toBe("UTR123456");
  });

  it("PAID -> anything is rejected — a paid payout is terminal", async () => {
    setFixtureDb({ Payout: [draftPayout({ status: "PAID" })] });
    await expect(approvePayout(adminUser, "payout-1")).rejects.toThrow("INVALID_PAYOUT_TRANSITION");
  });

  it("blocks any status transition while impersonating, before even looking up the payout", async () => {
    setFixtureDb({ Payout: [draftPayout()] });
    const impersonatingAdmin = { ...adminUser, isImpersonating: true };
    await expect(approvePayout(impersonatingAdmin, "payout-1")).rejects.toThrow("IMPERSONATION_BLOCKED:payout_approved");
  });
});

describe("Payout adjustments", () => {
  it("writes an append-only correction entry and updates an unlocked payout total", async () => {
    setFixtureDb({
      PayoutCycle: [
        {
          id: "cycle-1",
          tenantId: TENANT,
          cycleLabel: "Jan 2026",
          startDate: "2026-01-01T00:00:00.000Z",
          endDate: "2026-02-01T00:00:00.000Z",
          status: "OPEN",
        },
      ],
      Payout: [
        {
          id: "payout-1",
          tenantId: TENANT,
          payoutCycleId: "cycle-1",
          partnerId: PARTNER_A,
          totalCommissionAmount: 500,
          status: "DRAFT",
          isHeld: false,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });

    const result = await createPayoutAdjustment(adminUser, "payout-1", {
      direction: "DEBIT",
      amount: 75,
      reason: "Clawback",
    });

    expect(result?.payout.totalCommissionAmount).toBe(425);
    expect(result?.ledgerEntry.entryType).toBe("CORRECTION_DEBIT");
    expect(result?.ledgerEntry.commissionAmount).toBe(75);
    // The correction belongs to the payout, so that its entries still add up.
    expect(fixture.written).toEqual([[expect.stringContaining('insert into "PayoutEntry"'), ["ledger-adjustment-1", TENANT, "payout-1"]]]);
  });

  it("takes at most two decimals (INT-03)", async () => {
    for (const amount of [10.005, 0.001, 1e12]) await expect(createPayoutAdjustment(adminUser, "payout-1", { direction: "CREDIT", amount, reason: "Bonus" })).rejects.toMatchObject({ code: "ADJUSTMENT_AMOUNT_NOT_EXACT" });
    expect(commissionMocks.writeCommissionLedgerEntry).not.toHaveBeenCalled();
  });

  it("blocks adjustments once a payout is invoiced", async () => {
    setFixtureDb({
      PayoutCycle: [{ id: "cycle-1", tenantId: TENANT, startDate: "2026-01-01T00:00:00.000Z", endDate: "2026-02-01T00:00:00.000Z" }],
      Payout: [
        {
          id: "payout-1",
          tenantId: TENANT,
          payoutCycleId: "cycle-1",
          partnerId: PARTNER_A,
          totalCommissionAmount: 500,
          status: "INVOICED",
          isHeld: false,
        },
      ],
    });

    await expect(createPayoutAdjustment(adminUser, "payout-1", {
      direction: "CREDIT",
      amount: 50,
      reason: "Goodwill",
    })).rejects.toThrow("PAYOUT_LOCKED_FOR_ADJUSTMENT");
  });
});
