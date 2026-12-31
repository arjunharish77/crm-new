import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
const crmMocks = vi.hoisted(() => ({ createAuditLog: vi.fn().mockResolvedValue(undefined) }));
// The audience arrives in batches (forEachJourneyAudienceBatch); `audienceBatches` sets them.
const journeyMocks = vi.hoisted(() => {
  const state = { audienceBatches: [] as string[][] };
  return {
    state,
    forEachJourneyAudienceBatch: vi.fn(async (_user: unknown, _module: unknown, _type: unknown, _config: unknown, onBatch: (ids: string[]) => Promise<void>) => {
      for (const batch of state.audienceBatches) await onBatch(batch);
    }),
  };
});
const leadsRepoMocks = vi.hoisted(() => ({ getLeadForTenant: vi.fn() }));
const opportunitiesRepoMocks = vi.hoisted(() => ({ getOpportunityForTenant: vi.fn() }));
const telephonyWebhookMocks = vi.hoisted(() => ({ checkTelephonyComplianceForCall: vi.fn().mockResolvedValue({ allowed: true }) }));

vi.mock("@/lib/db/query", () => dbMocks);
const txMocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@/lib/db/transaction", () => ({ withTransaction: async (_user: unknown, run: (tx: unknown) => Promise<unknown>) => run(txMocks) }));
vi.mock("@/lib/server/crm", () => crmMocks);
vi.mock("@/lib/server/marketing-journeys", () => journeyMocks);
vi.mock("@/lib/repositories/leads-postgres", () => leadsRepoMocks);
vi.mock("@/lib/repositories/opportunities-postgres", () => opportunitiesRepoMocks);
vi.mock("@/lib/server/telephony-webhook", () => telephonyWebhookMocks);
const reportingLineMocks = vi.hoisted(() => ({ reportsTo: vi.fn().mockResolvedValue(false) }));
vi.mock("@/lib/server/reporting-line", () => reportingLineMocks);
// The rule itself: tests of the message campaigns and scripts/call-campaign-audience-smoke.ts.
const audienceMocks = vi.hoisted(() => ({ assertAudienceOpen: vi.fn() }));
vi.mock("@/lib/server/campaign-audience-access", () => audienceMocks);

import {
  listCallCampaignsForTenant,
  createCallCampaignForTenant,
  getCallCampaignForTenant,
  updateCallCampaignForTenant,
  deleteCallCampaignForTenant,
  addAudienceToCallCampaign,
  getCallCampaignProgressForTenant,
  getCallCampaignAnalyticsForTenant,
  getNextCampaignCallForAgent,
  recordCallCampaignAttemptOutcome,
  assertCanLogCampaignMemberOutcome,
  campaignMemberOutcomeAllowed,
  CAMPAIGN_DIALLING_MESSAGES,
  CAMPAIGN_MEMBER_MESSAGES,
} from "@/lib/server/call-campaigns";

// Telephony business logic under test; the TELEPHONY module gate itself is covered by
// tests/telephony-module-gate.test.ts.
vi.mock("@/lib/server/module-entitlements", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/module-entitlements")>()),
  assertTenantModule: vi.fn(async () => undefined),
  assertModuleEnabled: vi.fn(async () => undefined),
  isModuleEnabledForTenant: vi.fn(async () => true),
}));


const admin = { id: "admin-1", tenantId: "tenant-a", isTenantAdmin: true };
const rep = { id: "rep-1", tenantId: "tenant-a" };

describe("call campaigns", () => {
  beforeEach(() => {
    dbMocks.query.mockReset().mockResolvedValue([]);
    dbMocks.queryOne.mockReset();
    dbMocks.execute.mockReset().mockResolvedValue(1);
    txMocks.query.mockReset().mockResolvedValue({ rows: [], rowCount: 0 });
    crmMocks.createAuditLog.mockReset().mockResolvedValue(undefined);
    journeyMocks.state.audienceBatches = [];
    journeyMocks.forEachJourneyAudienceBatch.mockClear();
    audienceMocks.assertAudienceOpen.mockReset().mockResolvedValue(undefined);
    leadsRepoMocks.getLeadForTenant.mockReset();
    opportunitiesRepoMocks.getOpportunityForTenant.mockReset();
    telephonyWebhookMocks.checkTelephonyComplianceForCall.mockReset().mockResolvedValue({ allowed: true });
    reportingLineMocks.reportsTo.mockReset().mockResolvedValue(false);
  });

  describe("listCallCampaignsForTenant", () => {
    it("attaches per-status member counts to each campaign", async () => {
      dbMocks.query
        .mockResolvedValueOnce([{ id: "camp-1", name: "Q1 Outreach" }])
        .mockResolvedValueOnce([
          { campaignId: "camp-1", status: "PENDING", count: 5 },
          { campaignId: "camp-1", status: "COMPLETED", count: 2 },
        ]);

      const result = await listCallCampaignsForTenant(admin);

      expect(result[0].memberCounts).toEqual({ PENDING: 5, COMPLETED: 2 });
    });
  });

  describe("createCallCampaignForTenant", () => {
    it("throws FORBIDDEN for a non-admin caller", async () => {
      await expect(createCallCampaignForTenant(rep, { name: "Campaign" })).rejects.toThrow("FORBIDDEN");
    });

    it("throws NAME_REQUIRED when the name is blank", async () => {
      await expect(createCallCampaignForTenant(admin, { name: "  " })).rejects.toThrow("NAME_REQUIRED");
    });

    it("creates a campaign with default retry/callback policy", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ id: "camp-1", name: "Campaign", status: "DRAFT" });
      const row = await createCallCampaignForTenant(admin, { name: "Campaign" });
      expect(row.id).toBe("camp-1");
      const insertParams = dbMocks.queryOne.mock.calls[0][1];
      expect(insertParams).toContain("LEAD"); // default module
    });
  });

  describe("getCallCampaignForTenant", () => {
    it("throws CALL_CAMPAIGN_NOT_FOUND", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(null);
      await expect(getCallCampaignForTenant(admin, "camp-1")).rejects.toThrow("CALL_CAMPAIGN_NOT_FOUND");
    });
  });

  describe("updateCallCampaignForTenant", () => {
    it("throws FORBIDDEN for a non-admin caller", async () => {
      await expect(updateCallCampaignForTenant(rep, "camp-1", { name: "New" })).rejects.toThrow("FORBIDDEN");
    });

    it("throws CALL_CAMPAIGN_NOT_FOUND", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(null);
      await expect(updateCallCampaignForTenant(admin, "camp-1", { name: "New" })).rejects.toThrow("CALL_CAMPAIGN_NOT_FOUND");
    });

    it("throws INVALID_STATUS for a bad status value", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ id: "camp-1", name: "Old", status: "DRAFT" });
      await expect(updateCallCampaignForTenant(admin, "camp-1", { status: "BOGUS" })).rejects.toThrow("INVALID_STATUS");
    });

    it("preserves fields not included in a partial patch", async () => {
      dbMocks.queryOne
        .mockResolvedValueOnce({
          id: "camp-1",
          name: "Old Name",
          description: "Old desc",
          callScriptId: "script-1",
          dispositionGroupId: "group-1",
          assignedTeamId: "team-1",
          retryPolicy: { maxAttempts: 5, retryDelayMinutes: 30 },
          callbackPolicy: { pauseUntilCallback: true },
          status: "DRAFT",
        })
        .mockResolvedValueOnce({ id: "camp-1", status: "ACTIVE" });

      await updateCallCampaignForTenant(admin, "camp-1", { status: "ACTIVE" });

      const updateParams = dbMocks.queryOne.mock.calls[1][1];
      expect(updateParams[0]).toBe("Old Name");
      expect(updateParams[2]).toBe("script-1");
      expect(updateParams[7]).toBe("ACTIVE");
    });
  });

  // Owner decision (31 Dec 2026): per campaign, how the calls start.
  describe("how the calls start", () => {
    const saved = () => { const [sql, values] = dbMocks.queryOne.mock.calls.at(-1)!; return { sql: String(sql), values: (values as unknown[]).slice(-2) }; };

    it("stays one at a time unless it is chosen, with 10 seconds as the start value", async () => {
      dbMocks.queryOne.mockResolvedValue({ id: "camp-1" });
      await createCallCampaignForTenant(admin, { name: "Campaign" });
      expect(saved()).toMatchObject({ sql: expect.stringContaining('dialler, "diallerPause"'), values: ["MANUAL", 10] });
      await createCallCampaignForTenant(admin, { name: "Campaign", dialler: "AUTO", diallerPause: 0 });
      expect(saved().values).toEqual(["AUTO", 0]);
    });

    it("another change keeps it, and the audit line has it before and after", async () => {
      const before = { id: "camp-1", name: "Old", status: "ACTIVE", dialledBy: "PEOPLE", voiceBotId: null, dialler: "AUTO", diallerPause: 30 };
      dbMocks.queryOne.mockResolvedValueOnce(before).mockResolvedValueOnce(before);
      await updateCallCampaignForTenant(admin, "camp-1", { name: "New" });
      expect(saved().values).toEqual(["AUTO", 30]);
      const after = { ...before, dialler: "PREVIEW" };
      dbMocks.queryOne.mockResolvedValueOnce(before).mockResolvedValueOnce(after);
      await updateCallCampaignForTenant(admin, "camp-1", { dialler: "PREVIEW" });
      expect(saved().values).toEqual(["PREVIEW", 30]);
      expect(crmMocks.createAuditLog).toHaveBeenLastCalledWith(admin, "UPDATE", "CALL_CAMPAIGN", "camp-1", before, after, null);
    });

    it("refuses anything else, and saves nothing", async () => {
      for (const wrong of [{ dialler: "FAST" }, { diallerPause: 301 }, { diallerPause: -1 }, { diallerPause: 1.5 }, { diallerPause: "10" }]) {
        await expect(createCallCampaignForTenant(admin, { name: "Campaign", ...wrong })).rejects.toThrow("CAMPAIGN_DIALLER_INVALID");
      }
      expect(dbMocks.queryOne).not.toHaveBeenCalled();
      expect(CAMPAIGN_DIALLING_MESSAGES.CAMPAIGN_DIALLER_INVALID).toMatch(/0 to 300/);
    });

    it("a voice bot's campaign has none", async () => {
      const bot = { id: "camp-1", name: "Old", status: "PAUSED", dialledBy: "BOT", voiceBotId: "bot-1", dialler: "AUTO", diallerPause: 10 };
      dbMocks.queryOne.mockResolvedValueOnce(bot).mockResolvedValueOnce({ status: "LIVE" }).mockResolvedValueOnce(bot);
      await updateCallCampaignForTenant(admin, "camp-1", { name: "New" });
      expect(saved()).toMatchObject({ sql: expect.stringContaining('update "CallCampaign"'), values: ["MANUAL", 10] });
    });
  });

  // Owner decision (27 Dec 2026): a changed audience is saved, and the people follow it.
  describe("changing the audience", () => {
    const existing = { id: "camp-1", name: "Old", status: "PAUSED", dialledBy: "PEOPLE", voiceBotId: null, module: "LEAD", audienceType: "MANUAL", audienceConfig: { recordIds: ["lead-1", "lead-2"] } };
    const inCampaign = (people: number) => dbMocks.queryOne.mockResolvedValueOnce(existing).mockResolvedValueOnce({ people });

    it("saves the new audience, and says how many joined and left", async () => {
      inCampaign(2);
      journeyMocks.state.audienceBatches = [["lead-2", "lead-3"]];
      dbMocks.queryOne.mockResolvedValueOnce({ ...existing, audienceType: "LEAD_LIST" });
      dbMocks.execute.mockReset().mockResolvedValueOnce(0).mockResolvedValueOnce(4).mockResolvedValueOnce(3);

      const saved = await updateCallCampaignForTenant(admin, "camp-1", { module: "LEAD", audienceType: "LEAD_LIST", audienceConfig: { leadListId: "list-1" } });

      expect(saved.audienceChange).toEqual({ joined: 3, left: 4 });
      const update = dbMocks.queryOne.mock.calls[2];
      expect(update[0]).toContain('"audienceType"');
      expect(update[1]).toEqual(expect.arrayContaining(["LEAD_LIST", { leadListId: "list-1" }]));
      const left = dbMocks.execute.mock.calls[1];
      expect(left[0]).toContain("status = 'PENDING'"); // only people nobody has called yet
      expect(left[1]).toEqual(["tenant-a", "camp-1", ["lead-2", "lead-3"]]);
      expect(JSON.stringify(crmMocks.createAuditLog.mock.calls[0][5])).toContain('"joined":3');
    });

    it("refuses a view the person can't open when it is chosen, and only checks a start for the author too", async () => {
      const view = { audienceType: "SAVED_VIEW", audienceConfig: { savedViewId: "view-1" } };
      audienceMocks.assertAudienceOpen.mockRejectedValue(new Error("AUDIENCE_VIEW_NOT_OPEN"));
      await expect(createCallCampaignForTenant(admin, { name: "Campaign", ...view })).rejects.toThrow("AUDIENCE_VIEW_NOT_OPEN");
      dbMocks.queryOne.mockResolvedValueOnce(existing);
      await expect(updateCallCampaignForTenant(admin, "camp-1", view)).rejects.toThrow("AUDIENCE_VIEW_NOT_OPEN");
      expect(dbMocks.queryOne).toHaveBeenCalledTimes(1); // nothing was saved
      expect(audienceMocks.assertAudienceOpen).toHaveBeenLastCalledWith(expect.objectContaining({ id: "admin-1" }), { type: "SAVED_VIEW", savedViewId: "view-1" });

      // Another change to a campaign that already has the view isn't stopped.
      const has = { ...existing, ...view, status: "DRAFT", createdBy: "author-1" };
      dbMocks.queryOne.mockResolvedValueOnce(has).mockResolvedValueOnce(has);
      await updateCallCampaignForTenant(admin, "camp-1", { name: "New" });

      dbMocks.queryOne.mockResolvedValueOnce(has);
      await expect(updateCallCampaignForTenant(admin, "camp-1", { status: "ACTIVE" })).rejects.toThrow("AUDIENCE_VIEW_NOT_OPEN");
      expect(audienceMocks.assertAudienceOpen).toHaveBeenLastCalledWith(expect.anything(), { type: "SAVED_VIEW", savedViewId: "view-1" }, ["author-1"]);
      dbMocks.queryOne.mockResolvedValueOnce(has);
      await expect(addAudienceToCallCampaign(admin, "camp-1")).rejects.toThrow("AUDIENCE_VIEW_NOT_OPEN");
      expect(journeyMocks.forEachJourneyAudienceBatch).not.toHaveBeenCalled();
    });

    it("leaves the people alone when the audience is the same", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(existing).mockResolvedValueOnce(existing);
      const saved = await updateCallCampaignForTenant(admin, "camp-1", { name: "New", module: "LEAD", audienceType: "MANUAL", audienceConfig: { recordIds: ["lead-2", "lead-1"] } });
      expect(saved.audienceChange).toBeUndefined();
      expect(journeyMocks.forEachJourneyAudienceBatch).not.toHaveBeenCalled();
      expect(dbMocks.execute).not.toHaveBeenCalled();
    });

    it("changes nothing when the new audience is empty, unchosen, or of the other module", async () => {
      inCampaign(2);
      await expect(updateCallCampaignForTenant(admin, "camp-1", { audienceType: "LEAD_LIST", audienceConfig: { leadListId: "empty" } })).rejects.toThrow("CAMPAIGN_AUDIENCE_EMPTY");
      dbMocks.queryOne.mockReset().mockResolvedValueOnce(existing);
      await expect(updateCallCampaignForTenant(admin, "camp-1", { audienceType: "SAVED_VIEW", audienceConfig: { savedViewId: "" } })).rejects.toThrow("CAMPAIGN_AUDIENCE_REQUIRED");
      dbMocks.queryOne.mockReset();
      inCampaign(2);
      await expect(updateCallCampaignForTenant(admin, "camp-1", { module: "OPPORTUNITY" })).rejects.toThrow("CAMPAIGN_MODULE_LOCKED");
      expect(dbMocks.execute).not.toHaveBeenCalled();
      expect(CAMPAIGN_DIALLING_MESSAGES.CAMPAIGN_AUDIENCE_EMPTY).toMatch(/nothing was changed/i);
    });
  });

  describe("deleteCallCampaignForTenant", () => {
    it("throws FORBIDDEN for a non-admin caller", async () => {
      await expect(deleteCallCampaignForTenant(rep, "camp-1")).rejects.toThrow("FORBIDDEN");
    });
  });

  describe("addAudienceToCallCampaign", () => {
    it("throws FORBIDDEN for a non-admin caller", async () => {
      await expect(addAudienceToCallCampaign(rep, "camp-1")).rejects.toThrow("FORBIDDEN");
    });

    it("throws CALL_CAMPAIGN_NOT_FOUND", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(null);
      await expect(addAudienceToCallCampaign(admin, "camp-1")).rejects.toThrow("CALL_CAMPAIGN_NOT_FOUND");
    });

    it("resolves the audience and inserts members, counting only new inserts", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ id: "camp-1", module: "LEAD", audienceType: "MANUAL", audienceConfig: {} });
      // Two batches; one insert per batch, which reports how many were new (one already a member).
      journeyMocks.state.audienceBatches = [["lead-1", "lead-2"], ["lead-3"]];
      dbMocks.execute.mockReset().mockResolvedValueOnce(1).mockResolvedValueOnce(1);

      const result = await addAudienceToCallCampaign(admin, "camp-1");

      expect(result).toEqual({ requested: 3, added: 2 });
      expect(dbMocks.execute).toHaveBeenCalledTimes(2);
      expect(dbMocks.execute.mock.calls[0][1]).toContainEqual(["lead-1", "lead-2"]);
    });

    it("inserts into the opportunityId column for an OPPORTUNITY-module campaign", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ id: "camp-1", module: "OPPORTUNITY", audienceType: "MANUAL", audienceConfig: {} });
      journeyMocks.state.audienceBatches = [["opp-1"]];

      await addAudienceToCallCampaign(admin, "camp-1");

      const insertSql = String(dbMocks.execute.mock.calls[0][0]);
      expect(insertSql).toContain('"opportunityId"');
    });
  });

  describe("getCallCampaignProgressForTenant", () => {
    it("aggregates total and named status buckets", async () => {
      dbMocks.query.mockResolvedValueOnce([
        { status: "PENDING", count: 4 },
        { status: "COMPLETED", count: 3 },
        { status: "EXHAUSTED", count: 1 },
        { status: "DO_NOT_CALL", count: 2 },
      ]);

      const progress = await getCallCampaignProgressForTenant(admin, "camp-1");

      expect(progress.total).toBe(10);
      expect(progress.completed).toBe(3);
      expect(progress.exhausted).toBe(1);
      expect(progress.doNotCall).toBe(2);
    });
  });

  describe("getCallCampaignAnalyticsForTenant", () => {
    it("throws CALL_CAMPAIGN_NOT_FOUND", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(null);
      await expect(getCallCampaignAnalyticsForTenant(admin, "camp-1")).rejects.toThrow("CALL_CAMPAIGN_NOT_FOUND");
    });

    // Owner decision (27 Dec 2026): Reached doesn't count unanswered calls, whatever outcome was saved.
    it("counts as reached only people who answered, and gives average attempts", async () => {
      dbMocks.queryOne
        .mockResolvedValueOnce({ createdAt: "2026-01-01T00:00:00.000Z" })
        .mockResolvedValueOnce({ avgAttempts: "1.5", totalAttempts: "6" })
        .mockResolvedValueOnce({ reached: 1 });
      dbMocks.query
        .mockResolvedValueOnce([
          { status: "COMPLETED", count: 3 },
          { status: "PENDING", count: 1 },
        ])
        .mockResolvedValueOnce([{ outcomeName: "Interested", count: 3 }]);

      const analytics = await getCallCampaignAnalyticsForTenant(admin, "camp-1");

      expect(analytics.reached).toBe(1);
      expect(analytics.contactRate).toBe(25);
      expect(analytics.avgAttempts).toBe(1.5);
      expect(analytics.dispositionBreakdown).toEqual([{ outcomeName: "Interested", count: 3 }]);
    });
  });

  describe("getNextCampaignCallForAgent", () => {
    it("throws CALL_CAMPAIGN_NOT_FOUND", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(null);
      await expect(getNextCampaignCallForAgent(rep, "camp-1")).rejects.toThrow("CALL_CAMPAIGN_NOT_FOUND");
    });

    it("throws CAMPAIGN_NOT_ACTIVE when the campaign isn't ACTIVE", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ id: "camp-1", status: "DRAFT", retryPolicy: {} });
      await expect(getNextCampaignCallForAgent(rep, "camp-1")).rejects.toThrow("CAMPAIGN_NOT_ACTIVE");
    });

    it("throws FORBIDDEN when the caller isn't on the assigned team", async () => {
      dbMocks.queryOne
        .mockResolvedValueOnce({ id: "camp-1", status: "ACTIVE", assignedTeamId: "team-1", retryPolicy: {} })
        .mockResolvedValueOnce({ id: "team-1", name: "Sales", leadId: null });
      dbMocks.query.mockResolvedValueOnce([{ teamId: "other-team" }]);

      await expect(getNextCampaignCallForAgent(rep, "camp-1")).rejects.toThrow("FORBIDDEN");
    });

    it("returns null when there is nothing left to claim", async () => {
      dbMocks.queryOne
        .mockResolvedValueOnce({ id: "camp-1", status: "ACTIVE", assignedTeamId: null, retryPolicy: { maxAttempts: 3, retryDelayMinutes: 60 } })
        .mockResolvedValueOnce(null); // atomic claim finds no candidate

      const result = await getNextCampaignCallForAgent(rep, "camp-1");
      expect(result).toBeNull();
    });

    it("returns the claimed member and its Lead record when compliant", async () => {
      dbMocks.queryOne
        .mockResolvedValueOnce({ id: "camp-1", status: "ACTIVE", assignedTeamId: null, retryPolicy: { maxAttempts: 3, retryDelayMinutes: 60 } })
        .mockResolvedValueOnce({ id: "member-1", leadId: "lead-1", opportunityId: null, attempts: 1 });
      leadsRepoMocks.getLeadForTenant.mockResolvedValueOnce({ id: "lead-1", phone: "555-1111" });

      const result = await getNextCampaignCallForAgent(rep, "camp-1");

      expect(result?.member.id).toBe("member-1");
      expect(result?.record.phone).toBe("555-1111");
    });

    it("marks a member EXHAUSTED and moves to the next candidate once attempts exceed maxAttempts", async () => {
      dbMocks.queryOne
        .mockResolvedValueOnce({ id: "camp-1", status: "ACTIVE", assignedTeamId: null, retryPolicy: { maxAttempts: 1, retryDelayMinutes: 60 } })
        .mockResolvedValueOnce({ id: "member-1", leadId: "lead-1", opportunityId: null, attempts: 2 }) // exceeds maxAttempts=1
        .mockResolvedValueOnce(null); // no further candidates

      const result = await getNextCampaignCallForAgent(rep, "camp-1");

      expect(result).toBeNull();
      expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining("EXHAUSTED"), expect.arrayContaining(["member-1"]));
    });

    it("marks a member DO_NOT_CALL and skips it when compliance blocks the number", async () => {
      dbMocks.queryOne
        .mockResolvedValueOnce({ id: "camp-1", status: "ACTIVE", assignedTeamId: null, retryPolicy: { maxAttempts: 3, retryDelayMinutes: 60 } })
        .mockResolvedValueOnce({ id: "member-1", leadId: "lead-1", opportunityId: null, attempts: 1 })
        .mockResolvedValueOnce(null);
      leadsRepoMocks.getLeadForTenant.mockResolvedValueOnce({ id: "lead-1", phone: "555-1111" });
      telephonyWebhookMocks.checkTelephonyComplianceForCall.mockResolvedValueOnce({ allowed: false, reason: "SUPPRESSED" });

      const result = await getNextCampaignCallForAgent(rep, "camp-1");

      expect(result).toBeNull();
      expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining("DO_NOT_CALL"), expect.arrayContaining(["member-1"]));
    });
  });

  describe("quiet hours", () => {
    it("puts the claim back and stops, never marking anyone DO_NOT_CALL", async () => {
      dbMocks.queryOne
        .mockResolvedValueOnce({ id: "camp-1", status: "ACTIVE", assignedTeamId: null, retryPolicy: { maxAttempts: 3, retryDelayMinutes: 60 } })
        .mockResolvedValueOnce({ id: "member-1", leadId: "lead-1", opportunityId: null, attempts: 2, prevStatus: "PENDING", prevAssignedTo: null, prevLastAttemptAt: null, prevNextEligibleAt: null });
      leadsRepoMocks.getLeadForTenant.mockResolvedValueOnce({ id: "lead-1", phone: "555-1111" });
      telephonyWebhookMocks.checkTelephonyComplianceForCall.mockResolvedValue({ allowed: false, reason: "QUIET_HOURS" });

      const result = await getNextCampaignCallForAgent(rep, "camp-1");

      expect(result).toBeNull();
      // One campaign read and one claim: it did not try further members.
      expect(dbMocks.queryOne).toHaveBeenCalledTimes(2);
      expect(dbMocks.execute.mock.calls.some(([sql]) => String(sql).includes("DO_NOT_CALL"))).toBe(false);
      const release = dbMocks.execute.mock.calls.find(([sql]) => String(sql).includes("attempts = attempts - 1"));
      expect(release).toBeTruthy();
      expect(release![1]).toEqual(expect.arrayContaining(["member-1", "PENDING"]));
    });
  });

  describe("recordCallCampaignAttemptOutcome", () => {
    it("sets status to CALLBACK_SCHEDULED when a callback time is given", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ id: "member-1", campaignId: "c-1", assignedTo: "rep-1", assignedTeamId: null });
      await recordCallCampaignAttemptOutcome(admin, "member-1", { callbackAt: "2026-06-01T00:00:00.000Z", disposed: true });
      const params = dbMocks.execute.mock.calls[0][1];
      expect(params[0]).toBe("CALLBACK_SCHEDULED");
      expect(params[1]).toBe("2026-06-01T00:00:00.000Z");
    });

    it("sets status to COMPLETED when no callback time is given", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ id: "member-1", campaignId: "c-1", assignedTo: "rep-1", assignedTeamId: null });
      await recordCallCampaignAttemptOutcome(admin, "member-1", { disposed: true });
      const params = dbMocks.execute.mock.calls[0][1];
      expect(params[0]).toBe("COMPLETED");
      expect(params[1]).toBeNull();
    });

    it("changes nothing for a member that is with someone else", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ id: "member-1", campaignId: "c-1", assignedTo: "rep-2", assignedTeamId: null });
      await expect(recordCallCampaignAttemptOutcome(rep, "member-1", { disposed: true })).rejects.toThrow("CALL_CAMPAIGN_MEMBER_FORBIDDEN");
      expect(dbMocks.execute).not.toHaveBeenCalled();
    });
  });

  // Owner decision 8 (25 Dec 2026): the assigned agent, that agent's managers and admins.
  describe("who may log a campaign member's outcome", () => {
    const facts = { isAdmin: false, assignedTo: "rep-2" as string | null, userId: "rep-1", managesAssignee: false, mayTakeCampaignCalls: true };

    it("the rule itself", () => {
      expect(campaignMemberOutcomeAllowed({ ...facts, assignedTo: "rep-1" })).toBe(true);
      expect(campaignMemberOutcomeAllowed(facts)).toBe(false);
      expect(campaignMemberOutcomeAllowed({ ...facts, managesAssignee: true })).toBe(true);
      expect(campaignMemberOutcomeAllowed({ ...facts, isAdmin: true })).toBe(true);
      // Being allowed to take calls from the campaign is not enough once someone has the member.
      expect(campaignMemberOutcomeAllowed({ ...facts, mayTakeCampaignCalls: true })).toBe(false);
      // Nobody has it yet: whoever may take calls from the campaign.
      expect(campaignMemberOutcomeAllowed({ ...facts, assignedTo: null, mayTakeCampaignCalls: true })).toBe(true);
      expect(campaignMemberOutcomeAllowed({ ...facts, assignedTo: null, mayTakeCampaignCalls: false })).toBe(false);
      expect(campaignMemberOutcomeAllowed({ ...facts, assignedTo: null, mayTakeCampaignCalls: false, isAdmin: true })).toBe(true);
    });

    it("answers not found for a member the workspace doesn't have, and names the workspace in the lookup", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(null);
      await expect(assertCanLogCampaignMemberOutcome(rep, "member-x")).rejects.toThrow("CALL_CAMPAIGN_MEMBER_NOT_FOUND");
      const [sql, params] = dbMocks.queryOne.mock.calls[0];
      expect(sql).toContain('m."tenantId" = $1');
      expect(params).toEqual(["tenant-a", "member-x"]);
    });

    it("lets the assigned agent through without asking about the reporting line", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ id: "member-1", campaignId: "c-1", assignedTo: "rep-1", assignedTeamId: "team-1" });
      await expect(assertCanLogCampaignMemberOutcome(rep, "member-1")).resolves.toMatchObject({ id: "member-1" });
      expect(reportingLineMocks.reportsTo).not.toHaveBeenCalled();
    });

    it("refuses another agent, and lets that agent's manager through", async () => {
      reportingLineMocks.reportsTo.mockReset().mockResolvedValue(false);
      dbMocks.queryOne.mockResolvedValueOnce({ id: "member-1", campaignId: "c-1", assignedTo: "rep-2", assignedTeamId: null });
      await expect(assertCanLogCampaignMemberOutcome(rep, "member-1")).rejects.toThrow("CALL_CAMPAIGN_MEMBER_FORBIDDEN");
      expect(reportingLineMocks.reportsTo).toHaveBeenCalledWith(rep, "rep-2");

      reportingLineMocks.reportsTo.mockResolvedValueOnce(true);
      dbMocks.queryOne.mockResolvedValueOnce({ id: "member-1", campaignId: "c-1", assignedTo: "rep-2", assignedTeamId: null });
      await expect(assertCanLogCampaignMemberOutcome(rep, "member-1")).resolves.toMatchObject({ id: "member-1" });
    });

    it("lets an admin through for anyone's member", async () => {
      reportingLineMocks.reportsTo.mockReset().mockResolvedValue(false);
      dbMocks.queryOne.mockResolvedValueOnce({ id: "member-1", campaignId: "c-1", assignedTo: "rep-2", assignedTeamId: "team-1" });
      await expect(assertCanLogCampaignMemberOutcome(admin, "member-1")).resolves.toMatchObject({ id: "member-1" });
      expect(reportingLineMocks.reportsTo).not.toHaveBeenCalled();
    });

    it("a member nobody has taken follows the campaign's team rule", async () => {
      // No team on the campaign: anyone with Telephony, as before.
      dbMocks.queryOne.mockResolvedValueOnce({ id: "member-1", campaignId: "c-1", assignedTo: null, assignedTeamId: null });
      await expect(assertCanLogCampaignMemberOutcome(rep, "member-1")).resolves.toMatchObject({ id: "member-1" });
      // A team on the campaign and the person isn't in it.
      dbMocks.queryOne
        .mockResolvedValueOnce({ id: "member-1", campaignId: "c-1", assignedTo: null, assignedTeamId: "team-1" })
        .mockResolvedValueOnce({ id: "team-1", name: "Team", leadId: "someone" });
      dbMocks.query.mockResolvedValueOnce([{ teamId: "team-2" }]);
      await expect(assertCanLogCampaignMemberOutcome(rep, "member-1")).rejects.toThrow("CALL_CAMPAIGN_MEMBER_FORBIDDEN");
      // In the team, as an extra one beside another main team.
      dbMocks.queryOne
        .mockResolvedValueOnce({ id: "member-1", campaignId: "c-1", assignedTo: null, assignedTeamId: "team-1" })
        .mockResolvedValueOnce({ id: "team-1", name: "Team", leadId: "someone" });
      dbMocks.query.mockResolvedValueOnce([{ teamId: "main-team" }, { teamId: "team-1" }]);
      await expect(assertCanLogCampaignMemberOutcome(rep, "member-1")).resolves.toMatchObject({ id: "member-1" });
    });

    it("has a plain message for each refusal", () => {
      expect(CAMPAIGN_MEMBER_MESSAGES.CALL_CAMPAIGN_MEMBER_FORBIDDEN).toMatch(/someone else/);
      expect(CAMPAIGN_MEMBER_MESSAGES.CALL_CAMPAIGN_MEMBER_NOT_FOUND).toBeTruthy();
    });
  });
});
