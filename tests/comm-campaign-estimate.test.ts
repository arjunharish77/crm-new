import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildCampaignEstimate, creditsCharge, type EstimateCreditFacts } from "@/lib/communication-campaigns/estimate";

// P3 WP-3G (built with WP-3O): the dry run and cost estimate. Pure calculation (exact vs scaled
// eligibility, caps never applied silently, budget, A/B allocation, credits at 1 per recipient, the amount
// at the price version rounded once, balance check, money only for workspace admins), the read-only
// service (WP-3A read, WP-3D preview, WP-I price/account, WP-L balance; nothing written) and the route
// (errors mapped, no-store).

const credits = (over: Partial<EstimateCreditFacts> = {}): EstimateCreditFacts => ({
  accountConfigured: true, currency: "INR", price: { id: "pv1", unitPriceMinor: "25", unitCredits: 1, scope: "PLATFORM" }, availableNow: 10_000, ...over,
});
const preview = (total: number, sampled: number, eligible: number, complete = sampled >= total) => ({
  totalRecords: total, sample: { records: sampled, complete, eligible, excluded: sampled - eligible, byReason: { OPTED_OUT: sampled - eligible } },
});
const campaign = { audiencePolicy: "SNAPSHOT", maxRecipients: null, budgetCredits: null, abTest: null };

describe("buildCampaignEstimate (pure)", () => {
  it("a fully checked audience is exact: credits = eligible, amount at the price, enough balance", () => {
    const e = buildCampaignEstimate({ preview: preview(150, 150, 120), campaign, credits: credits(), showMoney: true });
    expect(e.eligibility.exact).toBe(true);
    expect(e.eligibleEstimate).toBe(120);
    expect(e.credits).toEqual({ estimated: 120, perRecipient: 1, firstSend: 120 });
    expect(e.amount).toEqual({ minor: "3000", currency: "INR", priceVersionId: "pv1", scope: "PLATFORM" });
    expect(e.balance).toEqual({ availableNow: 10_000, sufficient: true });
    expect(e.problems).toEqual([]);
    expect(e.eligibility.byReason).toEqual({ OPTED_OUT: 30 });
  });

  it("a sampled audience is scaled from the sample and labelled an estimate", () => {
    const e = buildCampaignEstimate({ preview: preview(10_000, 200, 150, false), campaign, credits: credits(), showMoney: true });
    expect(e.eligibility.exact).toBe(false);
    expect(e.eligibleEstimate).toBe(7500);
    expect(e.notes.join(" ")).toContain("estimate");
  });

  it("caps are reported, never applied silently; the budget limits what is sent; the balance check fails", () => {
    const e = buildCampaignEstimate({ preview: preview(500, 500, 500), campaign: { ...campaign, maxRecipients: 400, budgetCredits: 300 }, credits: credits({ availableNow: 100 }), showMoney: true });
    expect(e.problems).toEqual(expect.arrayContaining(["AUDIENCE_CAP_EXCEEDED", "BUDGET_BELOW_AUDIENCE", "INSUFFICIENT_CREDITS"]));
    expect(e.eligibleEstimate).toBe(500);
    expect(e.recipientsToSend).toBe(300);
    expect(e.credits.estimated).toBe(300);
    expect(e.balance.sufficient).toBe(false);
  });

  it("A/B: the test share split between versions, the rest held; 100 % splits everyone", () => {
    const share = buildCampaignEstimate({ preview: preview(1000, 1000, 1000), campaign: { ...campaign, abTest: { testPercent: 20, variantCount: 2 } }, credits: credits(), showMoney: false });
    expect(share.ab).toEqual({ testRecipients: 200, perVariant: 100, held: 800, testPercent: 20, variants: 2 });
    expect(share.credits.firstSend).toBe(200);
    expect(share.credits.estimated).toBe(1000);
    const all = buildCampaignEstimate({ preview: preview(900, 900, 900), campaign: { ...campaign, abTest: { testPercent: 100, variantCount: 3 } }, credits: credits(), showMoney: false });
    expect(all.ab).toMatchObject({ testRecipients: 900, perVariant: 300, held: 0 });
  });

  it("no account / no price are problems; money and the balance number are for workspace admins only", () => {
    const e = buildCampaignEstimate({ preview: preview(10, 10, 0), campaign, credits: { accountConfigured: false, currency: null, price: null, availableNow: null }, showMoney: true });
    expect(e.problems).toEqual(["NO_ELIGIBLE_RECIPIENTS", "CREDIT_ACCOUNT_MISSING", "PRICE_NOT_CONFIGURED"]);
    expect(e.amount).toBeNull();
    const member = buildCampaignEstimate({ preview: preview(10, 10, 10), campaign, credits: credits(), showMoney: false });
    expect(member.amount).toBeNull();
    expect(member.balance).toEqual({ availableNow: null, sufficient: true });
  });

  it("creditsCharge rounds half up once (WP-I chargeMinor)", () => {
    expect(creditsCharge(3, "1", 2)).toBe("2");
    expect(creditsCharge(1000, "2500", 1000)).toBe("2500");
    expect(creditsCharge(5, "10", 0)).toBe("0");
  });
});

// ------------------------------------------------------------------------------- service and route
const state = vi.hoisted(() => ({
  campaign: null as Record<string, unknown> | null,
  preview: null as Record<string, unknown> | null,
  previewBody: null as Record<string, unknown> | null,
  account: { currency: "INR", includedQuotaPerPeriod: 1000, postpaidEnabled: false, postpaidCapCredits: 0 } as Record<string, unknown> | null,
  price: { id: "pv1", unitPriceMinor: "25", unitCredits: 1, scope: "PLATFORM" } as Record<string, unknown> | null,
  available: 5000 as number | null,
  queries: [] as string[],
  user: { id: "u1", tenantId: "t1", isTenantAdmin: true } as Record<string, unknown>,
  previewError: null as Error | null,
}));

vi.mock("@/lib/server/auth", () => ({ requireInternalUser: vi.fn(async () => state.user) }));
vi.mock("@/lib/db/transaction", () => ({ withTransaction: vi.fn(async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({ query: async (sql: string) => { state.queries.push(sql); return { rows: [], rowCount: 0 }; } })) }));
vi.mock("@/lib/server/communication-campaigns", async (orig) => {
  const actual = await orig<typeof import("@/lib/server/communication-campaigns")>();
  return { ...actual, getCampaign: vi.fn(async () => ({ campaign: state.campaign, currentVersion: null })) };
});
vi.mock("@/lib/server/communication-audiences", async (orig) => {
  const actual = await orig<typeof import("@/lib/server/communication-audiences")>();
  return { ...actual, previewAudience: vi.fn(async (_user: unknown, body: Record<string, unknown>) => { state.previewBody = body; if (state.previewError) throw state.previewError; return state.preview; }) };
});
vi.mock("@/lib/server/comm-credits", () => ({
  loadCreditAccount: vi.fn(async () => state.account),
  findPriceVersion: vi.fn(async () => state.price),
}));
vi.mock("@/lib/server/comm-credit-admin", () => ({ getAvailableCreditsNow: vi.fn(async () => state.available) }));

import { estimateCampaign } from "@/lib/server/communication-campaign-estimate";
import { GET } from "@/app/api/communications/campaigns/[id]/estimate/route";
import { AudienceServiceError } from "@/lib/server/communication-audiences";
import { CampaignServiceError } from "@/lib/server/communication-campaigns";

const baseCampaign = () => ({
  id: "c1", lockVersion: 4, subject: "Hello", body: "", templateId: "tpl1", purposeKey: null, audiencePolicy: "SNAPSHOT", maxRecipients: null, budgetCredits: 50,
  audience: { type: "LEAD_LIST", leadListId: "list1" },
  abTest: { variants: [{ key: "B", subject: "Hi", templateId: "tpl2", senderIdentityId: null }], testPercent: 20, metric: "CLICKS", windowHours: 24, winnerRule: "MANUAL" },
});

describe("estimateCampaign (read-only service)", () => {
  beforeEach(() => {
    state.campaign = baseCampaign();
    state.preview = { totalRecords: 100, sample: { records: 100, complete: true, eligible: 80, excluded: 20, byReason: { NO_EMAIL: 20 } }, samples: [], fields: [] };
    state.previewBody = null;
    state.queries = [];
    state.previewError = null;
    state.user = { id: "u1", tenantId: "t1", isTenantAdmin: true };
  });

  it("previews the saved draft's audience with its templates and no samples, prices it and writes nothing", async () => {
    const result = await estimateCampaign(state.user as never, "c1", new Date("2026-12-14T10:00:00Z"));
    expect(state.previewBody).toEqual({ source: { type: "LEAD_LIST", leadListId: "list1" }, templateIds: ["tpl1", "tpl2"], subject: "Hello", samples: 0 });
    expect(result).toMatchObject({ campaignId: "c1", lockVersion: 4, eligibleEstimate: 80, recipientsToSend: 50, problems: ["BUDGET_BELOW_AUDIENCE"] });
    expect(result.ab).toMatchObject({ testRecipients: 10, perVariant: 5, held: 40 });
    expect(result.amount).toEqual({ minor: "1250", currency: "INR", priceVersionId: "pv1", scope: "PLATFORM" });
    expect(state.queries.filter((sql) => /\b(insert|update|delete)\b/i.test(sql))).toEqual([]);
  });

  it("a person who isn't a workspace admin sees no amount or balance number", async () => {
    state.user = { id: "u2", tenantId: "t1", isTenantAdmin: false };
    const result = await estimateCampaign(state.user as never, "c1");
    expect(result.amount).toBeNull();
    expect(result.balance.availableNow).toBeNull();
    expect(result.balance.sufficient).toBe(true);
  });

  it("no audience: VALIDATION_FAILED AUDIENCE_REQUIRED before any preview", async () => {
    state.campaign = { ...baseCampaign(), audience: null };
    await expect(estimateCampaign(state.user as never, "c1")).rejects.toMatchObject({ code: "VALIDATION_FAILED", details: { errors: ["AUDIENCE_REQUIRED"] } });
    expect(state.previewBody).toBeNull();
  });

  it("route: 200 no-store; audience and campaign errors keep their stable codes", async () => {
    const ok = await GET(new Request("http://x/api/communications/campaigns/c1/estimate"), { params: Promise.resolve({ id: "c1" }) });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    state.previewError = new AudienceServiceError("FIELD_NOT_PERMITTED", { fields: ["leads.email"] });
    const refused = await GET(new Request("http://x"), { params: Promise.resolve({ id: "c1" }) });
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({ errorCode: "FIELD_NOT_PERMITTED", fields: ["leads.email"] });
    expect(refused.headers.get("cache-control")).toBe("no-store");
    state.previewError = null;
    state.campaign = { ...baseCampaign(), audience: null };
    const missing = await GET(new Request("http://x"), { params: Promise.resolve({ id: "c1" }) });
    expect(missing.status).toBe(422);
    expect(await missing.json()).toMatchObject({ errorCode: "VALIDATION_FAILED", errors: ["AUDIENCE_REQUIRED"] });
    expect(new CampaignServiceError("FORBIDDEN").status).toBe(403);
  });
});
