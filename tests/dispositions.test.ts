import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
const crmMocks = vi.hoisted(() => ({ createAuditLog: vi.fn().mockResolvedValue(undefined) }));
const leadsRepoMocks = vi.hoisted(() => ({ getLeadForTenant: vi.fn(), updateLeadForTenant: vi.fn() }));
const opportunitiesRepoMocks = vi.hoisted(() => ({ getOpportunityForTenant: vi.fn(), updateOpportunityForTenant: vi.fn() }));
const tasksRepoMocks = vi.hoisted(() => ({ createTaskForTenant: vi.fn() }));
const automationsMocks = vi.hoisted(() => ({ runAutomationsForEvent: vi.fn().mockResolvedValue([]) }));
const callQueuesMocks = vi.hoisted(() => ({ removeCallFromQueue: vi.fn().mockResolvedValue(undefined) }));
const callCampaignsMocks = vi.hoisted(() => ({ recordCallCampaignAttemptOutcome: vi.fn().mockResolvedValue(undefined), assertCanLogCampaignMemberOutcome: vi.fn().mockResolvedValue({ id: "member-1" }) }));
const callLogAccessMocks = vi.hoisted(() => ({ getCallLogForUser: vi.fn() }));
const activitiesRepoMocks = vi.hoisted(() => ({ createActivityForTenant: vi.fn(), ensureSystemActivityType: vi.fn() }));

vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/server/crm", () => crmMocks);
vi.mock("@/lib/repositories/leads-postgres", () => leadsRepoMocks);
vi.mock("@/lib/repositories/opportunities-postgres", () => opportunitiesRepoMocks);
vi.mock("@/lib/repositories/tasks-postgres", () => tasksRepoMocks);
vi.mock("@/lib/repositories/automations-postgres", () => automationsMocks);
vi.mock("@/lib/server/call-queues", () => callQueuesMocks);
vi.mock("@/lib/server/call-campaigns", () => callCampaignsMocks);
vi.mock("@/lib/server/call-log-access", () => callLogAccessMocks);
vi.mock("@/lib/repositories/activities-postgres", () => activitiesRepoMocks);

import {
  listDispositionGroupsForTenant,
  listCallDispositionsForTenant,
  createDispositionGroupForTenant,
  createDispositionOutcomeForTenant,
  logCallDispositionForTenant,
} from "@/lib/server/dispositions";

// Telephony business logic under test; the TELEPHONY module gate itself is covered by
// tests/telephony-module-gate.test.ts.
vi.mock("@/lib/server/module-entitlements", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/module-entitlements")>()),
  assertTenantModule: vi.fn(async () => undefined),
  assertModuleEnabled: vi.fn(async () => undefined),
}));


const user = { id: "user-1", tenantId: "tenant-a" };

describe("call disposition framework", () => {
  beforeEach(() => {
    dbMocks.query.mockReset().mockResolvedValue([]);
    dbMocks.queryOne.mockReset();
    activitiesRepoMocks.createActivityForTenant.mockReset().mockResolvedValue({ id: "activity-1" });
    activitiesRepoMocks.ensureSystemActivityType.mockReset().mockResolvedValue("type-call-disposition");
    leadsRepoMocks.updateLeadForTenant.mockReset().mockResolvedValue({ id: "lead-1" });
    opportunitiesRepoMocks.updateOpportunityForTenant.mockReset().mockResolvedValue({ id: "opp-1" });
    dbMocks.execute.mockReset().mockResolvedValue(1);
    crmMocks.createAuditLog.mockReset().mockResolvedValue(undefined);
    leadsRepoMocks.getLeadForTenant.mockReset();
    opportunitiesRepoMocks.getOpportunityForTenant.mockReset();
    tasksRepoMocks.createTaskForTenant.mockReset();
    automationsMocks.runAutomationsForEvent.mockReset().mockResolvedValue([]);
    callQueuesMocks.removeCallFromQueue.mockReset().mockResolvedValue(undefined);
    callCampaignsMocks.recordCallCampaignAttemptOutcome.mockReset().mockResolvedValue(undefined);
    callLogAccessMocks.getCallLogForUser.mockReset().mockImplementation(async (_user: unknown, id: string) => ({ id, leadId: null, opportunityId: null, activityId: null }));
  });

  describe("listCallDispositionsForTenant", () => {
    it("qualifies tenant and record filters when joining disposition metadata", async () => {
      dbMocks.query.mockResolvedValueOnce([]);
      await listCallDispositionsForTenant(user, { leadId: "lead-1", opportunityId: "opp-1", callLogId: "call-1", createdBy: "agent-1" });
      const [sql, values] = dbMocks.query.mock.calls[0];
      expect(sql).toContain('where cd."tenantId" = $1');
      expect(sql).toContain('cd."leadId" = $2');
      expect(sql).toContain('cd."opportunityId" = $3');
      expect(sql).toContain('cd."callLogId" = $4');
      expect(sql).toContain('cd."createdBy" = $5');
      expect(values).toEqual(["tenant-a", "lead-1", "opp-1", "call-1", "agent-1"]);
    });

    it("keeps tenant scope when no optional filters are supplied", async () => {
      dbMocks.query.mockResolvedValueOnce([]);
      await listCallDispositionsForTenant(user);
      expect(dbMocks.query.mock.calls[0][0]).toContain('where cd."tenantId" = $1');
      expect(dbMocks.query.mock.calls[0][1]).toEqual(["tenant-a"]);
    });
  });

  describe("listDispositionGroupsForTenant", () => {
    it("nests outcomes under their group", async () => {
      dbMocks.query
        .mockResolvedValueOnce([{ id: "group-1", name: "Sales" }])
        .mockResolvedValueOnce([
          { id: "outcome-1", groupId: "group-1", name: "Interested" },
          { id: "outcome-2", groupId: "group-1", name: "Not Interested" },
        ]);

      const groups = await listDispositionGroupsForTenant(user);

      expect(groups).toHaveLength(1);
      expect(groups[0].outcomes).toHaveLength(2);
    });

    it("gives a group with no outcomes an empty array, not undefined", async () => {
      dbMocks.query.mockResolvedValueOnce([{ id: "group-1", name: "Sales" }]).mockResolvedValueOnce([]);

      const groups = await listDispositionGroupsForTenant(user);

      expect(groups[0].outcomes).toEqual([]);
    });
  });

  describe("createDispositionGroupForTenant", () => {
    it("throws when name is blank", async () => {
      await expect(createDispositionGroupForTenant(user, { name: "   " })).rejects.toThrow("NAME_REQUIRED");
    });

    it("defaults order to one past the current max", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ order: 3 }).mockResolvedValueOnce({ id: "group-1", name: "Sales", order: 4 });

      await createDispositionGroupForTenant(user, { name: "Sales" });

      const insertCall = dbMocks.queryOne.mock.calls[1];
      expect(insertCall[1][3]).toBe(4);
    });
  });

  describe("createDispositionOutcomeForTenant", () => {
    it("throws when the group doesn't belong to this tenant", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(null);
      await expect(createDispositionOutcomeForTenant(user, "group-1", { name: "Interested" })).rejects.toThrow(
        "DISPOSITION_GROUP_NOT_FOUND",
      );
    });

    it("throws when parentOutcomeId doesn't belong to the same group", async () => {
      dbMocks.queryOne
        .mockResolvedValueOnce({ id: "group-1" }) // group lookup
        .mockResolvedValueOnce(null); // parent lookup fails
      await expect(
        createDispositionOutcomeForTenant(user, "group-1", { name: "Sub", parentOutcomeId: "outcome-x" }),
      ).rejects.toThrow("PARENT_OUTCOME_NOT_FOUND");
    });

    it("drops unknown requiredFields entries and dedupes", async () => {
      dbMocks.queryOne
        .mockResolvedValueOnce({ id: "group-1" }) // group lookup
        .mockResolvedValueOnce({ order: 0 }) // last order
        .mockResolvedValueOnce({ id: "outcome-1", requiredFields: ["reasonLost"], subOutcomeRequired: false }); // insert returning

      await createDispositionOutcomeForTenant(user, "group-1", {
        name: "Lost",
        requiredFields: ["reasonLost", "reasonLost", "notARealField"],
      });

      const insertCall = dbMocks.queryOne.mock.calls[2];
      expect(JSON.parse(insertCall[1][7])).toEqual(["reasonLost"]);
    });
  });

  describe("logCallDispositionForTenant", () => {
    it("throws when no dispositionOutcomeId is supplied", async () => {
      await expect(logCallDispositionForTenant(user, { dispositionOutcomeId: "" } as any)).rejects.toThrow(
        "DISPOSITION_OUTCOME_REQUIRED",
      );
    });

    it("throws when the outcome doesn't exist for this tenant", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(null);
      await expect(logCallDispositionForTenant(user, { dispositionOutcomeId: "outcome-1" })).rejects.toThrow(
        "DISPOSITION_OUTCOME_NOT_FOUND",
      );
    });

    it("throws a field-specific error when a required field is missing", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ id: "outcome-1", groupId: "group-1", name: "Lost", requiredFields: ["reasonLost"], subOutcomeRequired: false });
      // A missing mandatory field is refused with a plain message (16 Dec 2026: per-outcome field rules).
      await expect(logCallDispositionForTenant(user, { dispositionOutcomeId: "outcome-1" })).rejects.toMatchObject({ userMessage: "Reason lost is required for this outcome." });
    });

    it("throws LEAD_NOT_FOUND when the lead isn't accessible to this user", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ id: "outcome-1", groupId: "group-1", name: "Interested", requiredFields: [], subOutcomeRequired: false });
      leadsRepoMocks.getLeadForTenant.mockResolvedValueOnce(null);
      await expect(
        logCallDispositionForTenant(user, { dispositionOutcomeId: "outcome-1", leadId: "lead-1" }),
      ).rejects.toThrow("LEAD_NOT_FOUND");
    });

    it("creates a callback Task when callbackAt is supplied and links its id", async () => {
      dbMocks.queryOne
        .mockResolvedValueOnce({ id: "outcome-1", groupId: "group-1", name: "Callback", requiredFields: [], subOutcomeRequired: false })
        .mockResolvedValueOnce(null) // the workspace's time zone: the default
        .mockResolvedValueOnce({ id: "disposition-1", taskId: "task-1" });
      leadsRepoMocks.getLeadForTenant.mockResolvedValueOnce({ id: "lead-1", name: "Jane" });
      tasksRepoMocks.createTaskForTenant.mockResolvedValueOnce({ id: "task-1" });

      await logCallDispositionForTenant(user, {
        dispositionOutcomeId: "outcome-1",
        leadId: "lead-1",
        callbackAt: "2026-08-10T10:00:00.000Z",
        nextAction: "Send proposal",
      });

      expect(tasksRepoMocks.createTaskForTenant).toHaveBeenCalledTimes(1);
      const taskInput = tasksRepoMocks.createTaskForTenant.mock.calls[0][1];
      expect(taskInput.dueAt).toBe("2026-08-10T10:00:00.000Z");
      expect(taskInput.title).toContain("Send proposal");
      const insertCall = dbMocks.queryOne.mock.calls[2];
      expect(insertCall[1][12]).toBe("task-1"); // taskId column
    });

    it("reads a callback time without a time zone (the API) as the workspace's own time", async () => {
      dbMocks.queryOne
        .mockResolvedValueOnce({ id: "outcome-1", groupId: "group-1", name: "Callback", requiredFields: [], subOutcomeRequired: false })
        .mockResolvedValueOnce({ featureFlags: { generalSettings: { timezone: "Asia/Dubai" } } })
        .mockResolvedValueOnce({ id: "disposition-1", taskId: "task-1" });
      leadsRepoMocks.getLeadForTenant.mockResolvedValueOnce({ id: "lead-1", name: "Jane" });
      tasksRepoMocks.createTaskForTenant.mockResolvedValueOnce({ id: "task-1" });

      await logCallDispositionForTenant(user, { dispositionOutcomeId: "outcome-1", leadId: "lead-1", callbackAt: "2026-08-10T10:00" });

      expect(tasksRepoMocks.createTaskForTenant.mock.calls[0][1].dueAt).toBe("2026-08-10T06:00:00.000Z");
      const activity = activitiesRepoMocks.createActivityForTenant.mock.calls.at(-1);
      expect(JSON.stringify(activity)).toMatch(/10:00.AM/);
    });

    it("does not create a Task when callbackAt is absent", async () => {
      dbMocks.queryOne
        .mockResolvedValueOnce({ id: "outcome-1", groupId: "group-1", name: "Interested", requiredFields: [], subOutcomeRequired: false })
        .mockResolvedValueOnce({ id: "disposition-1" });
      leadsRepoMocks.getLeadForTenant.mockResolvedValueOnce({ id: "lead-1", name: "Jane" });

      await logCallDispositionForTenant(user, { dispositionOutcomeId: "outcome-1", leadId: "lead-1" });

      expect(tasksRepoMocks.createTaskForTenant).not.toHaveBeenCalled();
    });

    it("fires DISPOSITION_SELECTED targeting LEAD when leadId is present", async () => {
      dbMocks.queryOne
        .mockResolvedValueOnce({ id: "outcome-1", groupId: "group-1", name: "Interested", requiredFields: [], subOutcomeRequired: false })
        .mockResolvedValueOnce({ id: "disposition-1" });
      leadsRepoMocks.getLeadForTenant.mockResolvedValueOnce({ id: "lead-1", name: "Jane" });

      await logCallDispositionForTenant(user, { dispositionOutcomeId: "outcome-1", leadId: "lead-1" });

      expect(automationsMocks.runAutomationsForEvent).toHaveBeenCalledWith(
        user,
        "DISPOSITION_SELECTED",
        "LEAD",
        "lead-1",
        expect.objectContaining({ dispositionOutcomeName: "Interested" }),
      );
    });

    it("fires DISPOSITION_SELECTED targeting OPPORTUNITY when only opportunityId is present", async () => {
      dbMocks.queryOne
        .mockResolvedValueOnce({ id: "outcome-1", groupId: "group-1", name: "Interested", requiredFields: [], subOutcomeRequired: false })
        .mockResolvedValueOnce({ id: "disposition-1" });
      opportunitiesRepoMocks.getOpportunityForTenant.mockResolvedValueOnce({ id: "opp-1" });

      await logCallDispositionForTenant(user, { dispositionOutcomeId: "outcome-1", opportunityId: "opp-1" });

      expect(automationsMocks.runAutomationsForEvent).toHaveBeenCalledWith(
        user,
        "DISPOSITION_SELECTED",
        "OPPORTUNITY",
        "opp-1",
        expect.objectContaining({ dispositionOutcomeName: "Interested" }),
      );
    });

    it("does not fire any automation when neither leadId nor opportunityId is present", async () => {
      dbMocks.queryOne
        .mockResolvedValueOnce({ id: "outcome-1", groupId: "group-1", name: "Interested", requiredFields: [], subOutcomeRequired: false })
        .mockResolvedValueOnce({ id: "disposition-1" });

      await logCallDispositionForTenant(user, { dispositionOutcomeId: "outcome-1" });

      expect(automationsMocks.runAutomationsForEvent).not.toHaveBeenCalled();
    });

    it("still logs the disposition even when the callback Task creation fails", async () => {
      dbMocks.queryOne
        .mockResolvedValueOnce({ id: "outcome-1", groupId: "group-1", name: "Callback", requiredFields: [], subOutcomeRequired: false })
        .mockResolvedValueOnce(null) // the workspace's time zone: the default
        .mockResolvedValueOnce({ id: "disposition-1" });
      leadsRepoMocks.getLeadForTenant.mockResolvedValueOnce({ id: "lead-1", name: "Jane" });
      tasksRepoMocks.createTaskForTenant.mockRejectedValueOnce(new Error("db down"));

      const row = await logCallDispositionForTenant(user, {
        dispositionOutcomeId: "outcome-1",
        leadId: "lead-1",
        callbackAt: "2026-08-10T10:00:00.000Z",
      });

      expect(row.id).toBe("disposition-1");
    });

    it("removes the call from its queue when the disposition is linked to a callLogId", async () => {
      dbMocks.queryOne
        .mockResolvedValueOnce({ id: "outcome-1", groupId: "group-1", name: "Interested", requiredFields: [], subOutcomeRequired: false })
        .mockResolvedValueOnce({ id: "disposition-1" });
      leadsRepoMocks.getLeadForTenant.mockResolvedValueOnce({ id: "lead-1", name: "Jane" });

      await logCallDispositionForTenant(user, { dispositionOutcomeId: "outcome-1", leadId: "lead-1", callLogId: "call-1" });

      expect(callQueuesMocks.removeCallFromQueue).toHaveBeenCalledWith("tenant-a", "call-1");
    });

    it("takes the lead, opportunity and activity from the call when the input has none", async () => {
      callLogAccessMocks.getCallLogForUser.mockResolvedValueOnce({ id: "call-1", leadId: "lead-9", opportunityId: null, activityId: "act-9" });
      dbMocks.queryOne
        .mockResolvedValueOnce({ id: "outcome-1", groupId: "group-1", name: "Interested", requiredFields: [], subOutcomeRequired: false })
        .mockResolvedValueOnce({ id: "disposition-1" });
      leadsRepoMocks.getLeadForTenant.mockResolvedValueOnce({ id: "lead-9", name: "Jane" });

      await logCallDispositionForTenant(user, { dispositionOutcomeId: "outcome-1", callLogId: "call-1" });

      const insertValues = dbMocks.queryOne.mock.calls[1][1];
      expect(insertValues).toContain("lead-9");
      expect(insertValues).toContain("act-9");
      expect(leadsRepoMocks.getLeadForTenant).toHaveBeenCalledWith(user, "lead-9");
    });

    // Old parked minor (final-review messaging M-12 family): an activity id from the request was stored
    // unchecked, on the outcome and on its callback task, whatever workspace or record it belonged to.
    describe("an activity id sent with the request", () => {
      const arrange = (activityFound: boolean) => {
        dbMocks.queryOne.mockImplementation(async (sql: string, params: unknown[] = []) => {
          const text = String(sql);
          if (text.includes('from "DispositionOutcome"')) return { id: "outcome-1", name: "Interested", groupId: "group-1", parentOutcomeId: null, subOutcomeRequired: false, requiredFields: [] };
          if (text.includes('from "Activity"')) return activityFound && params[0] === "tenant-a" && params[2] === "lead-1" ? { id: params[1] } : null;
          if (text.includes('insert into "CallDisposition"')) return { id: "disp-1", activityId: params[5] };
          return null;
        });
        leadsRepoMocks.getLeadForTenant.mockResolvedValue({ id: "lead-1" });
      };

      it("is refused when it is not an activity of this workspace on the same lead, and nothing is saved", async () => {
        arrange(false);
        await expect(logCallDispositionForTenant(user, { dispositionOutcomeId: "outcome-1", leadId: "lead-1", activityId: "someone-elses-activity" })).rejects.toThrow("DISPOSITION_ACTIVITY_NOT_FOUND");
        const check = dbMocks.queryOne.mock.calls.find((call) => String(call[0]).includes('from "Activity"'))!;
        expect(String(check[0])).toContain('"tenantId" = $1');
        expect(String(check[0])).toContain('("leadId" = $3 or "opportunityId" = $4)');
        expect(check[1]).toEqual(["tenant-a", "someone-elses-activity", "lead-1", null]);
        expect(dbMocks.queryOne.mock.calls.some((call) => String(call[0]).includes('insert into "CallDisposition"'))).toBe(false);
        expect(tasksRepoMocks.createTaskForTenant).not.toHaveBeenCalled();
      });

      it("is kept when it is the lead's own activity", async () => {
        arrange(true);
        const row = await logCallDispositionForTenant(user, { dispositionOutcomeId: "outcome-1", leadId: "lead-1", activityId: "act-1" });
        expect(row.activityId).toBe("act-1");
      });

      it("is not looked up when it is the call's own activity", async () => {
        arrange(false);
        callLogAccessMocks.getCallLogForUser.mockResolvedValueOnce({ id: "call-1", leadId: "lead-1", opportunityId: null, activityId: "act-9" });
        const row = await logCallDispositionForTenant(user, { dispositionOutcomeId: "outcome-1", callLogId: "call-1", activityId: "act-9" });
        expect(row.activityId).toBe("act-9");
        expect(dbMocks.queryOne.mock.calls.some((call) => String(call[0]).includes('from "Activity"'))).toBe(false);
      });
    });

    it("refuses a call the user may not see", async () => {
      callLogAccessMocks.getCallLogForUser.mockRejectedValueOnce(new Error("FORBIDDEN"));
      dbMocks.queryOne.mockResolvedValueOnce({ id: "outcome-1", groupId: "group-1", name: "Interested", requiredFields: [], subOutcomeRequired: false });
      await expect(logCallDispositionForTenant(user, { dispositionOutcomeId: "outcome-1", callLogId: "call-1" })).rejects.toThrow("FORBIDDEN");
    });

    it("links an unmatched call to the lead the outcome is logged against", async () => {
      dbMocks.queryOne
        .mockResolvedValueOnce({ id: "outcome-1", groupId: "group-1", name: "Interested", requiredFields: [], subOutcomeRequired: false })
        .mockResolvedValueOnce({ id: "disposition-1" });
      leadsRepoMocks.getLeadForTenant.mockResolvedValueOnce({ id: "lead-1", name: "Jane" });
      dbMocks.execute.mockResolvedValue(1);

      await logCallDispositionForTenant(user, { dispositionOutcomeId: "outcome-1", leadId: "lead-1", callLogId: "call-1" });

      expect(dbMocks.execute.mock.calls.some(([sql, values]) => String(sql).includes('update "TelephonyCallLog" set "leadId"') && values[0] === "lead-1" && values[1] === "call-1")).toBe(true);
    });

    it("does not touch the call queue when no callLogId is given", async () => {
      dbMocks.queryOne
        .mockResolvedValueOnce({ id: "outcome-1", groupId: "group-1", name: "Interested", requiredFields: [], subOutcomeRequired: false })
        .mockResolvedValueOnce({ id: "disposition-1" });
      leadsRepoMocks.getLeadForTenant.mockResolvedValueOnce({ id: "lead-1", name: "Jane" });

      await logCallDispositionForTenant(user, { dispositionOutcomeId: "outcome-1", leadId: "lead-1" });

      expect(callQueuesMocks.removeCallFromQueue).not.toHaveBeenCalled();
    });

    it("refuses an outcome about another record than the campaign member's, before saving anything", async () => {
      callCampaignsMocks.assertCanLogCampaignMemberOutcome.mockResolvedValueOnce({ id: "member-1", leadId: "lead-2", opportunityId: null });
      dbMocks.queryOne.mockResolvedValueOnce({ id: "outcome-1", groupId: "group-1", name: "Interested", requiredFields: [], subOutcomeRequired: false });
      leadsRepoMocks.getLeadForTenant.mockResolvedValueOnce({ id: "lead-1", name: "Jane" });
      tasksRepoMocks.createTaskForTenant.mockClear();
      callCampaignsMocks.recordCallCampaignAttemptOutcome.mockClear();
      await expect(logCallDispositionForTenant(user, { dispositionOutcomeId: "outcome-1", leadId: "lead-1", campaignMemberId: "member-1", callbackAt: "2026-06-01T00:00:00.000Z" }))
        .rejects.toThrow("CALL_CAMPAIGN_MEMBER_OTHER_RECORD");
      expect(tasksRepoMocks.createTaskForTenant).not.toHaveBeenCalled();
      expect(callCampaignsMocks.recordCallCampaignAttemptOutcome).not.toHaveBeenCalled();
    });

    it("records the campaign attempt outcome when a campaignMemberId is given", async () => {
      callCampaignsMocks.assertCanLogCampaignMemberOutcome.mockResolvedValueOnce({ id: "member-1", leadId: "lead-1", opportunityId: null });
      dbMocks.queryOne
        .mockResolvedValueOnce({ id: "outcome-1", groupId: "group-1", name: "Interested", requiredFields: [], subOutcomeRequired: false })
        .mockResolvedValueOnce(null) // the workspace's time zone: the default
        .mockResolvedValueOnce({ id: "disposition-1" });
      leadsRepoMocks.getLeadForTenant.mockResolvedValueOnce({ id: "lead-1", name: "Jane" });
      tasksRepoMocks.createTaskForTenant.mockResolvedValueOnce({ id: "task-1" });

      await logCallDispositionForTenant(user, {
        dispositionOutcomeId: "outcome-1",
        leadId: "lead-1",
        campaignMemberId: "member-1",
        callbackAt: "2026-06-01T00:00:00.000Z",
      });

      expect(callCampaignsMocks.recordCallCampaignAttemptOutcome).toHaveBeenCalledWith(user, "member-1", {
        callbackAt: "2026-06-01T00:00:00.000Z",
        disposed: true,
      });
    });

    // Owner decision 8 (25 Dec 2026): asked before anything is written.
    it("refuses a campaign member that is with someone else before saving anything", async () => {
      callCampaignsMocks.assertCanLogCampaignMemberOutcome.mockRejectedValueOnce(new Error("CALL_CAMPAIGN_MEMBER_FORBIDDEN"));
      dbMocks.queryOne.mockClear();
      tasksRepoMocks.createTaskForTenant.mockClear();
      callCampaignsMocks.recordCallCampaignAttemptOutcome.mockClear();

      await expect(logCallDispositionForTenant(user, { dispositionOutcomeId: "outcome-1", leadId: "lead-1", campaignMemberId: "member-9", callbackAt: "2026-06-01T00:00:00.000Z" }))
        .rejects.toThrow("CALL_CAMPAIGN_MEMBER_FORBIDDEN");

      expect(callCampaignsMocks.assertCanLogCampaignMemberOutcome).toHaveBeenCalledWith(user, "member-9");
      expect(dbMocks.queryOne).not.toHaveBeenCalled();
      expect(tasksRepoMocks.createTaskForTenant).not.toHaveBeenCalled();
      expect(callCampaignsMocks.recordCallCampaignAttemptOutcome).not.toHaveBeenCalled();
    });

    it("does not touch any campaign when no campaignMemberId is given", async () => {
      dbMocks.queryOne
        .mockResolvedValueOnce({ id: "outcome-1", groupId: "group-1", name: "Interested", requiredFields: [], subOutcomeRequired: false })
        .mockResolvedValueOnce({ id: "disposition-1" });
      leadsRepoMocks.getLeadForTenant.mockResolvedValueOnce({ id: "lead-1", name: "Jane" });

      await logCallDispositionForTenant(user, { dispositionOutcomeId: "outcome-1", leadId: "lead-1" });

      expect(callCampaignsMocks.recordCallCampaignAttemptOutcome).not.toHaveBeenCalled();
    });
  });
});
