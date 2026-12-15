import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
const moduleMocks = vi.hoisted(() => ({ assertModuleEnabled: vi.fn().mockResolvedValue(undefined), assertTenantModule: vi.fn().mockResolvedValue(undefined), isModuleEnabledForTenant: vi.fn().mockResolvedValue(false) }));
const crmMocks = vi.hoisted(() => ({ createAuditLog: vi.fn().mockResolvedValue(undefined) }));

vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/server/module-entitlements", () => moduleMocks);
vi.mock("@/lib/server/crm", () => crmMocks);

import { launchMarketingCampaignForTenant, sendMarketingCampaignTestForTenant, updateMarketingCampaignStatusForTenant, upsertMarketingCampaignForTenant } from "@/lib/server/marketing-communications";
import { legacyCampaignErrorResponse } from "@/lib/server/marketing-campaign-http";

const user = { id: "user-1", tenantId: "tenant-1" };

function campaignRow(overrides: Record<string, unknown> = {}) {
  return { id: "campaign-1", tenantId: "tenant-1", name: "Spring Promo", status: "DRAFT", ...overrides };
}

// Gap checklist Module 10's "approval inbox" item, "campaign approvals" sub-item -- real bug
// found and fixed while wiring campaigns into the unified inbox: this function previously
// accepted ANY status with no transition validation, so a campaign could jump straight from
// DRAFT to RUNNING, completely bypassing PENDING_APPROVAL/APPROVED.
describe("updateMarketingCampaignStatusForTenant -- transition guard", () => {
  beforeEach(() => {
    dbMocks.query.mockReset().mockResolvedValue([]);
    dbMocks.queryOne.mockReset();
    dbMocks.execute.mockReset().mockResolvedValue(0);
  });

  it("rejects skipping straight from DRAFT to RUNNING -- previously silently allowed", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(campaignRow({ status: "DRAFT" }));
    await expect(updateMarketingCampaignStatusForTenant(user, "campaign-1", "RUNNING")).rejects.toThrow("INVALID_CAMPAIGN_TRANSITION: DRAFT -> RUNNING");
  });

  // Each call does 3 queryOne round-trips: fetch "before", the update itself, then re-fetch
  // "after" (getMarketingCampaignForTenant is called twice -- once for the existing-row guard,
  // once to return the fresh post-update row for the audit log).
  function queueTransition(fromStatus: string, toStatus: string) {
    dbMocks.queryOne
      .mockResolvedValueOnce(campaignRow({ status: fromStatus }))
      .mockResolvedValueOnce(campaignRow({ status: toStatus }))
      .mockResolvedValueOnce(campaignRow({ status: toStatus }));
  }

  it("allows the real approval path: DRAFT -> PENDING_APPROVAL -> APPROVED -> RUNNING", async () => {
    queueTransition("DRAFT", "PENDING_APPROVAL");
    await updateMarketingCampaignStatusForTenant(user, "campaign-1", "PENDING_APPROVAL");

    queueTransition("PENDING_APPROVAL", "APPROVED");
    await updateMarketingCampaignStatusForTenant(user, "campaign-1", "APPROVED");

    queueTransition("APPROVED", "RUNNING");
    await expect(updateMarketingCampaignStatusForTenant(user, "campaign-1", "RUNNING")).resolves.toBeTruthy();
  });

  it("allows a same-status no-op transition (e.g. re-invoking RUNNING while already RUNNING)", async () => {
    queueTransition("RUNNING", "RUNNING");
    await expect(updateMarketingCampaignStatusForTenant(user, "campaign-1", "RUNNING")).resolves.toBeTruthy();
  });

  it("rejects reviving a COMPLETED campaign back to RUNNING", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(campaignRow({ status: "COMPLETED" }));
    await expect(updateMarketingCampaignStatusForTenant(user, "campaign-1", "RUNNING")).rejects.toThrow("INVALID_CAMPAIGN_TRANSITION: COMPLETED -> RUNNING");
  });

  it("allows PENDING_APPROVAL -> DRAFT (sending it back for edits) and PENDING_APPROVAL -> CANCELLED (rejecting it)", async () => {
    queueTransition("PENDING_APPROVAL", "DRAFT");
    await expect(updateMarketingCampaignStatusForTenant(user, "campaign-1", "DRAFT")).resolves.toBeTruthy();

    queueTransition("PENDING_APPROVAL", "CANCELLED");
    await expect(updateMarketingCampaignStatusForTenant(user, "campaign-1", "CANCELLED")).resolves.toBeTruthy();
  });
});

// Communications P3 WP-3A: finding P3-F2 (no self-approval on the legacy status route and the approval
// inbox, which both call this function), one path per campaign, and the legacy email launch refusal
// once the workspace's COMMUNICATIONS_EMAIL_CAMPAIGNS key is on.
describe("updateMarketingCampaignStatusForTenant -- P3 WP-3A", () => {
  beforeEach(() => {
    dbMocks.query.mockReset().mockResolvedValue([]);
    dbMocks.queryOne.mockReset();
    moduleMocks.isModuleEnabledForTenant.mockReset().mockResolvedValue(false);
  });

  it("refuses the campaign's author approving it", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(campaignRow({ status: "PENDING_APPROVAL", createdBy: "user-1", submittedBy: "user-2" }));
    await expect(updateMarketingCampaignStatusForTenant(user, "campaign-1", "APPROVED")).rejects.toThrow("CAMPAIGN_SELF_APPROVAL");
    expect(dbMocks.queryOne).toHaveBeenCalledTimes(1); // no update was attempted
  });

  it("refuses the person who asked for approval approving it", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(campaignRow({ status: "PENDING_APPROVAL", createdBy: "user-9", submittedBy: "user-1" }));
    await expect(updateMarketingCampaignStatusForTenant(user, "campaign-1", "APPROVED")).rejects.toThrow("CAMPAIGN_SELF_APPROVAL");
  });

  it("lets someone else approve, and records who submitted it on PENDING_APPROVAL", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce(campaignRow({ status: "PENDING_APPROVAL", createdBy: "user-9", submittedBy: "user-8" }))
      .mockResolvedValueOnce(campaignRow({ status: "APPROVED" }))
      .mockResolvedValueOnce(campaignRow({ status: "APPROVED" }));
    await expect(updateMarketingCampaignStatusForTenant(user, "campaign-1", "APPROVED")).resolves.toBeTruthy();
    dbMocks.queryOne
      .mockResolvedValueOnce(campaignRow({ status: "DRAFT" }))
      .mockResolvedValueOnce(campaignRow({ status: "PENDING_APPROVAL" }))
      .mockResolvedValueOnce(campaignRow({ status: "PENDING_APPROVAL" }));
    await updateMarketingCampaignStatusForTenant(user, "campaign-1", "PENDING_APPROVAL");
    const [sql, values] = dbMocks.queryOne.mock.calls.at(-2)!;
    expect(sql).toContain('"submittedBy" = $4');
    expect(sql).toMatch(/engine = 'LEGACY' and status = \$6/);
    expect(values).toEqual(["tenant-1", "campaign-1", "PENDING_APPROVAL", "user-1", expect.any(String), "DRAFT"]);
  });

  it("a concurrent status change makes the update a refusal, not a silent no-op", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(campaignRow({ status: "DRAFT" })).mockResolvedValueOnce(null);
    await expect(updateMarketingCampaignStatusForTenant(user, "campaign-1", "PENDING_APPROVAL")).rejects.toThrow("CAMPAIGN_STATUS_CHANGED");
  });

  it("refuses an engine (COMM_V1) campaign: it is managed at /api/communications/campaigns", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(campaignRow({ status: "DRAFT", engine: "COMM_V1" }));
    await expect(updateMarketingCampaignStatusForTenant(user, "campaign-1", "CANCELLED")).rejects.toThrow("CAMPAIGN_ENGINE_MISMATCH");
  });

  it("refuses starting or resuming a legacy EMAIL campaign once the campaigns key is on; SMS and WhatsApp are unaffected", async () => {
    moduleMocks.isModuleEnabledForTenant.mockResolvedValue(true);
    dbMocks.queryOne.mockResolvedValueOnce(campaignRow({ status: "PAUSED", channel: "EMAIL" }));
    await expect(updateMarketingCampaignStatusForTenant(user, "campaign-1", "RUNNING")).rejects.toThrow("LEGACY_EMAIL_CAMPAIGNS_MOVED");
    expect(moduleMocks.isModuleEnabledForTenant).toHaveBeenCalledWith("tenant-1", "COMMUNICATIONS_EMAIL_CAMPAIGNS");
    queueTransitionFor("PAUSED", "RUNNING", "SMS");
    await expect(updateMarketingCampaignStatusForTenant(user, "campaign-1", "RUNNING")).resolves.toBeTruthy();
    // Key off: legacy email resumes as before (P2 WP-N: the email route is read too; no row = LEGACY).
    moduleMocks.isModuleEnabledForTenant.mockResolvedValue(false);
    queueTransitionFor("PAUSED", "RUNNING", "EMAIL", null);
    await expect(updateMarketingCampaignStatusForTenant(user, "campaign-1", "RUNNING")).resolves.toBeTruthy();
  });

  it("P2 WP-N: refuses a legacy EMAIL campaign once the workspace's email is routed to SES (SES or BLOCKED); canary keeps legacy campaigns", async () => {
    moduleMocks.isModuleEnabledForTenant.mockResolvedValue(false);
    for (const state of ["SES", "BLOCKED"]) {
      dbMocks.queryOne.mockResolvedValueOnce(campaignRow({ status: "PAUSED", channel: "EMAIL" })).mockResolvedValueOnce(routeRow(state));
      await expect(updateMarketingCampaignStatusForTenant(user, "campaign-1", "RUNNING")).rejects.toThrow("LEGACY_EMAIL_CAMPAIGNS_MOVED");
    }
    queueTransitionFor("PAUSED", "RUNNING", "EMAIL", routeRow("SES_CANARY"));
    await expect(updateMarketingCampaignStatusForTenant(user, "campaign-1", "RUNNING")).resolves.toBeTruthy();
  });

  function routeRow(state: string) {
    const ses = state === "SES" || state === "BLOCKED";
    return { state, canaryPercent: 10, canaryUserIds: [], canarySources: [], marketingPurposeKey: "newsletter", canaryStartedAt: new Date(), sesSince: ses ? new Date() : null, legacyRollbackUntil: ses ? new Date() : null, blockedAt: state === "BLOCKED" ? new Date() : null, version: 2 };
  }

  function queueTransitionFor(fromStatus: string, toStatus: string, channel: string, route?: unknown) {
    dbMocks.queryOne.mockResolvedValueOnce(campaignRow({ status: fromStatus, channel }));
    if (route !== undefined) dbMocks.queryOne.mockResolvedValueOnce(route);
    dbMocks.queryOne
      .mockResolvedValueOnce(campaignRow({ status: toStatus, channel }))
      .mockResolvedValueOnce(campaignRow({ status: toStatus, channel }));
  }
});

describe("legacy launch, create and test send -- P3 WP-3A", () => {
  beforeEach(() => {
    dbMocks.query.mockReset().mockResolvedValue([]);
    dbMocks.queryOne.mockReset();
    moduleMocks.isModuleEnabledForTenant.mockReset().mockResolvedValue(false);
  });

  it("launching a legacy EMAIL campaign is refused once the campaigns key is on (before anything is queued)", async () => {
    moduleMocks.isModuleEnabledForTenant.mockResolvedValue(true);
    dbMocks.queryOne.mockResolvedValueOnce(campaignRow({ status: "APPROVED", channel: "EMAIL" }));
    await expect(launchMarketingCampaignForTenant(user, "campaign-1")).rejects.toThrow("LEGACY_EMAIL_CAMPAIGNS_MOVED");
    expect(dbMocks.queryOne).toHaveBeenCalledTimes(1);
  });

  it("an engine campaign can't be launched, edited or test-sent through the legacy path", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(campaignRow({ status: "APPROVED", engine: "COMM_V1" }));
    await expect(launchMarketingCampaignForTenant(user, "campaign-1")).rejects.toThrow("CAMPAIGN_ENGINE_MISMATCH");
    dbMocks.queryOne.mockResolvedValueOnce(campaignRow({ status: "DRAFT", engine: "COMM_V1" }));
    await expect(sendMarketingCampaignTestForTenant(user, "campaign-1", "me@example.com")).rejects.toThrow("CAMPAIGN_ENGINE_MISMATCH");
    dbMocks.queryOne.mockResolvedValueOnce(campaignRow({ status: "DRAFT", engine: "COMM_V1" }));
    await expect(upsertMarketingCampaignForTenant(user, { id: "campaign-1", name: "x", channel: "EMAIL", body: "b" })).rejects.toThrow("CAMPAIGN_ENGINE_MISMATCH");
  });

  it("a new legacy EMAIL campaign is refused once the key is on", async () => {
    moduleMocks.isModuleEnabledForTenant.mockResolvedValue(true);
    await expect(upsertMarketingCampaignForTenant(user, { name: "New", channel: "EMAIL", body: "Hi" })).rejects.toThrow("LEGACY_EMAIL_CAMPAIGNS_MOVED");
    expect(moduleMocks.isModuleEnabledForTenant).toHaveBeenCalledTimes(1);
  });

  it("the legacy routes answer the new refusals with stable codes", async () => {
    for (const [code, status] of [["CAMPAIGN_SELF_APPROVAL", 403], ["CAMPAIGN_ENGINE_MISMATCH", 409], ["LEGACY_EMAIL_CAMPAIGNS_MOVED", 409], ["CAMPAIGN_STATUS_CHANGED", 409]] as const) {
      const response = legacyCampaignErrorResponse(new Error(code))!;
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ code: "USER_MESSAGE", errorCode: code });
    }
    expect(legacyCampaignErrorResponse(new Error("SOMETHING_ELSE"))).toBeNull();
  });
});

// Owner decision 14 Dec 2026: legacy campaigns (SMS and WhatsApp included) skip approval unless a review
// is requested; a requested review can't be decided by its author or the person who asked.
describe("updateMarketingCampaignStatusForTenant -- no approval unless asked", () => {
  beforeEach(() => {
    dbMocks.query.mockReset().mockResolvedValue([]);
    dbMocks.queryOne.mockReset();
    moduleMocks.isModuleEnabledForTenant.mockReset().mockResolvedValue(false);
  });

  for (const channel of ["EMAIL", "SMS", "WHATSAPP"]) {
    it(`a ${channel} draft goes straight to APPROVED by its own author, recorded as NO_POLICY`, async () => {
      dbMocks.queryOne
        .mockResolvedValueOnce(campaignRow({ status: "DRAFT", channel, createdBy: "user-1" }))
        .mockResolvedValueOnce(campaignRow({ status: "APPROVED", channel }))
        .mockResolvedValueOnce(campaignRow({ status: "APPROVED", channel }));
      await expect(updateMarketingCampaignStatusForTenant(user, "campaign-1", "APPROVED")).resolves.toBeTruthy();
      const [sql] = dbMocks.queryOne.mock.calls[1];
      expect(sql).toContain(`"approvalBasis" = 'NO_POLICY'`);
      expect(sql).toContain('"approvedBy" = $4');
    });
  }

  it("asking for a review records REQUESTED; the author and the requester can't approve or reject it, only withdraw", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce(campaignRow({ status: "DRAFT", createdBy: "user-1" }))
      .mockResolvedValueOnce(campaignRow({ status: "PENDING_APPROVAL" }))
      .mockResolvedValueOnce(campaignRow({ status: "PENDING_APPROVAL" }));
    await updateMarketingCampaignStatusForTenant(user, "campaign-1", "PENDING_APPROVAL");
    expect(dbMocks.queryOne.mock.calls[1][0]).toContain(`"approvalBasis" = 'REQUESTED'`);
    for (const owner of [{ createdBy: "user-1", submittedBy: "user-2" }, { createdBy: "user-9", submittedBy: "user-1" }]) {
      for (const decision of ["APPROVED", "CANCELLED"] as const) {
        dbMocks.queryOne.mockResolvedValueOnce(campaignRow({ status: "PENDING_APPROVAL", ...owner }));
        await expect(updateMarketingCampaignStatusForTenant(user, "campaign-1", decision)).rejects.toThrow("CAMPAIGN_SELF_APPROVAL");
      }
    }
    // Withdrawing to DRAFT is still the author's own step (and clears the basis).
    dbMocks.queryOne
      .mockResolvedValueOnce(campaignRow({ status: "PENDING_APPROVAL", createdBy: "user-1", submittedBy: "user-1" }))
      .mockResolvedValueOnce(campaignRow({ status: "DRAFT" }))
      .mockResolvedValueOnce(campaignRow({ status: "DRAFT" }));
    await expect(updateMarketingCampaignStatusForTenant(user, "campaign-1", "DRAFT")).resolves.toBeTruthy();
    expect(dbMocks.queryOne.mock.calls.at(-2)![0]).toContain(`"approvalBasis" = null`);
    // Someone else decides it.
    dbMocks.queryOne
      .mockResolvedValueOnce(campaignRow({ status: "PENDING_APPROVAL", createdBy: "user-8", submittedBy: "user-9" }))
      .mockResolvedValueOnce(campaignRow({ status: "CANCELLED" }))
      .mockResolvedValueOnce(campaignRow({ status: "CANCELLED" }));
    await expect(updateMarketingCampaignStatusForTenant(user, "campaign-1", "CANCELLED")).resolves.toBeTruthy();
  });
});

// Final-gate R2: a launch racing another launch (or the worker) must not reset the other's launch. The
// status change and the launch state are one write, guarded by the status AND the launch the caller saw.
describe("updateMarketingCampaignStatusForTenant -- launch guard (final-gate R2)", () => {
  beforeEach(() => {
    dbMocks.query.mockReset().mockResolvedValue([]);
    dbMocks.queryOne.mockReset();
    dbMocks.execute.mockReset().mockResolvedValue(0);
  });

  it("refuses with CAMPAIGN_STATUS_CHANGED, writing nothing, when the campaign moved since the caller read it", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(campaignRow({ status: "RUNNING", launchState: { startedAt: "2026-12-15T00:00:00.000Z", done: false } }));
    await expect(updateMarketingCampaignStatusForTenant(user, "campaign-1", "RUNNING", { launchState: { startedAt: "x" } as any, expect: { status: "APPROVED", launchStartedAt: null } }))
      .rejects.toThrow("CAMPAIGN_STATUS_CHANGED");
    expect(dbMocks.queryOne).toHaveBeenCalledTimes(1);
  });

  it("writes the launch state in the same guarded update (status and the launch seen)", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce(campaignRow({ status: "APPROVED", launchState: null }))
      .mockResolvedValueOnce(campaignRow({ status: "RUNNING" }))
      .mockResolvedValueOnce(campaignRow({ status: "RUNNING" }));
    const state = { startedBy: "user-1", startedAt: "2026-12-15T01:00:00.000Z", total: 3, queued: 0, afterId: null, done: false, leaseUntil: null };
    await updateMarketingCampaignStatusForTenant(user, "campaign-1", "RUNNING", { launchState: state as any, expect: { status: "APPROVED", launchStartedAt: null } });
    const [sql, values] = dbMocks.queryOne.mock.calls[1];
    expect(sql).toMatch(/"launchState" = \$\d+/);
    expect(sql).toMatch(/status = \$\d+ and coalesce\("launchState"->>'startedAt', ''\) = \$\d+/);
    expect(values).toContain(state);
    expect(values.slice(-2)).toEqual(["APPROVED", ""]);
  });

  it("a guarded update that matches nothing (lost the race) is still CAMPAIGN_STATUS_CHANGED for the caller to resolve", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce(campaignRow({ status: "APPROVED", launchState: null }))
      .mockResolvedValueOnce(null);
    await expect(updateMarketingCampaignStatusForTenant(user, "campaign-1", "RUNNING", { launchState: {} as any, expect: { status: "APPROVED", launchStartedAt: null } }))
      .rejects.toThrow("CAMPAIGN_STATUS_CHANGED");
  });
});
