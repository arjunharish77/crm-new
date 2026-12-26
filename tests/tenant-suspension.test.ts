import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ queryAsSystem: vi.fn(), executeAsSystem: vi.fn() }));
vi.mock("@/lib/db/query", () => db);

import { HELD_TOO_LONG_REASON, pauseCampaignsForSuspension, releaseWorkspaceAfterSuspension } from "@/lib/server/tenant-suspension";

const NOW = new Date("2026-12-20T10:00:00.000Z");
const CUTOFF = "2026-12-13T10:00:00.000Z"; // NOW - 7 days
const daysBefore = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString();
const sqlAt = (index: number) => String(db.queryAsSystem.mock.calls[index][0]);
const paramsAt = (index: number) => db.queryAsSystem.mock.calls[index][1];
const allSql = () => db.queryAsSystem.mock.calls.map(([sql]) => String(sql)).join("\n");

describe("a suspended workspace's queue", () => {
  beforeEach(() => {
    db.queryAsSystem.mockReset();
    db.executeAsSystem.mockReset();
  });

  it("suspending pauses running and scheduled campaigns and remembers each one's status", async () => {
    db.queryAsSystem.mockResolvedValueOnce([{ id: "campaign-1" }, { id: "campaign-2" }]);
    await expect(pauseCampaignsForSuspension("tenant-a")).resolves.toEqual(["campaign-1", "campaign-2"]);
    expect(sqlAt(0)).toContain(`status = 'PAUSED'`);
    expect(sqlAt(0)).toContain(`status in ('RUNNING', 'SCHEDULED')`);
    expect(sqlAt(0)).toContain(`'pausedBySuspension', true, 'statusBeforeSuspension', status`);
    expect(paramsAt(0)).toEqual(["tenant-a"]);
  });

  describe("suspended for 7 days or less", () => {
    it("cancels only messages more than 7 days past their send time, resumes campaigns, and leaves automations and webhooks alone", async () => {
      db.queryAsSystem
        .mockResolvedValueOnce([{ id: "message-1" }, { id: "message-2" }]) // outbox rows cancelled
        .mockResolvedValueOnce([]) // their campaign recipient rows
        .mockResolvedValueOnce([{ id: "campaign-1" }]); // campaigns resumed

      await expect(releaseWorkspaceAfterSuspension("tenant-a", { suspendedAt: daysBefore(3), now: NOW })).resolves.toEqual({
        suspendedDays: 3, longSuspension: false, cancelledMessageCount: 2, resumedCampaignIds: ["campaign-1"],
        keptPausedCampaignIds: [], cancelledAutomationStepCount: 0, cancelledWebhookCount: 0, cancelledBacklogEventCount: 0,
      });

      expect(HELD_TOO_LONG_REASON).toBe("held over 7 days while suspended");
      expect(sqlAt(0)).toContain(`set status = 'CANCELLED'`);
      expect(sqlAt(0)).toContain(`status = 'QUEUED' and "nextAttemptAt" < $2`);
      expect(paramsAt(0)).toEqual(["tenant-a", CUTOFF, "held over 7 days while suspended", NOW.toISOString()]);
      expect(sqlAt(1)).toContain(`update "MarketingCampaignRecipient" set status = 'CANCELLED'`);
      expect(paramsAt(1)).toEqual(["tenant-a", ["message-1", "message-2"], NOW.toISOString()]);
      expect(sqlAt(2)).toContain(`("launchState"->>'pausedBySuspension') = 'true'`);
      expect(sqlAt(2)).toContain(`'statusBeforeSuspension' = 'SCHEDULED' then 'SCHEDULED' else 'RUNNING'`);
      expect(allSql()).not.toContain(`"AutomationQueue"`);
      expect(allSql()).not.toContain(`"WebhookOutbox"`);
    });

    it("leaves recipient rows alone when no message was held too long", async () => {
      db.queryAsSystem.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
      await releaseWorkspaceAfterSuspension("tenant-a", { suspendedAt: daysBefore(7), now: NOW }); // exactly 7 days is not "more than 7"
      expect(db.queryAsSystem).toHaveBeenCalledTimes(2);
      expect(allSql()).not.toContain('"MarketingCampaignRecipient"');
    });
  });

  describe("suspended for more than 7 days", () => {
    const longRelease = async (suspendedAt: string | null) => {
      db.queryAsSystem
        .mockResolvedValueOnce([{ id: "message-1" }]) // outbox rows cancelled
        .mockResolvedValueOnce([]) // their campaign recipient rows
        .mockResolvedValueOnce([{ id: "campaign-1" }]) // campaigns kept paused
        .mockResolvedValueOnce([{ id: "queue-1", automationId: "automation-1", entityType: "LEAD", entityId: "lead-1" }]) // delayed steps cancelled
        .mockResolvedValueOnce([]) // run-history rows
        .mockResolvedValueOnce([{ id: "hook-1" }, { id: "hook-2" }]) // webhook deliveries cancelled
        .mockResolvedValueOnce([{ events: 3 }]); // overflow events closed
      return releaseWorkspaceAfterSuspension("tenant-a", { suspendedAt, now: NOW });
    };

    it("keeps campaigns paused with a note, and cancels long-overdue delayed steps and webhook deliveries with the reason", async () => {
      await expect(longRelease(daysBefore(10))).resolves.toEqual({
        suspendedDays: 10, longSuspension: true, cancelledMessageCount: 1, resumedCampaignIds: [],
        keptPausedCampaignIds: ["campaign-1"], cancelledAutomationStepCount: 1, cancelledWebhookCount: 2, cancelledBacklogEventCount: 3,
      });

      // Campaigns: still PAUSED (no status change), marked so the campaign screen can say why.
      expect(sqlAt(2)).not.toMatch(/set status|status =\s*case/);
      expect(sqlAt(2)).toContain(`'keptPausedAfterSuspension', true, 'suspendedDays', $2::int`);
      expect(paramsAt(2)).toEqual(["tenant-a", 10]);

      // Delayed automation steps: PENDING and due more than 7 days ago.
      expect(sqlAt(3)).toContain(`update "AutomationQueue" set status = 'CANCELLED', "lastError" = $3`);
      expect(sqlAt(3)).toContain(`"runAt" < $2`);
      // Old parked minor (final-review data M4): a step a worker started and left (RUNNING, claim run
      // out) is cancelled too; one with a live claim is not.
      expect(sqlAt(3)).toContain(`(status = 'PENDING' or (status = 'RUNNING' and ("leaseExpiresAt" is null or "leaseExpiresAt" < $4::timestamptz)))`);
      expect(sqlAt(3)).toContain(`"leaseExpiresAt" = null`);
      expect(paramsAt(3)).toEqual(["tenant-a", CUTOFF, "held over 7 days while suspended", NOW.toISOString()]);
      // ...and each shows in the automation's run history as CANCELLED with the reason.
      expect(sqlAt(4)).toContain(`insert into "AutomationExecution"`);
      expect(sqlAt(4)).toContain(`'CANCELLED'`);
      const historyParams = paramsAt(4);
      expect(historyParams[0]).toBe("tenant-a");
      expect(historyParams[2]).toEqual(["automation-1"]);
      expect(historyParams[5]).toEqual(["queue-1"]);
      expect(historyParams[7]).toBe("held over 7 days while suspended");

      // Webhook deliveries: PENDING and due (next retry, or creation if never tried) more than 7 days ago.
      expect(sqlAt(5)).toContain(`update "WebhookOutbox" set status = 'CANCELLED', error = $3`);
      expect(sqlAt(5)).toContain(`coalesce("nextRetryAt", "createdAt") < $2`);
      expect(sqlAt(5)).toContain(`(status = 'PENDING' or (status = 'SENDING' and ("leaseExpiresAt" is null or "leaseExpiresAt" < $4::timestamptz)))`);
      expect(sqlAt(5)).toContain(`"leaseExpiresAt" = null`);
      expect(paramsAt(5)).toEqual(["tenant-a", CUTOFF, "held over 7 days while suspended", NOW.toISOString()]);
    });

    it("closes old overflow events and their QUEUED runs as CANCELLED with the reason", async () => {
      await longRelease(daysBefore(10));
      expect(sqlAt(6)).toContain(`update "AutomationEventBacklog"`);
      expect(sqlAt(6)).toContain(`"createdAt" < $2`);
      expect(sqlAt(6)).toContain(`status = 'PENDING' or (status = 'PROCESSING'`);
      expect(sqlAt(6)).toContain(`update "AutomationExecution" e`);
      expect(sqlAt(6)).toContain(`set status = 'CANCELLED'`);
      expect(sqlAt(6)).toContain(`e.status = 'QUEUED'`);
      expect(paramsAt(6)).toEqual(["tenant-a", CUTOFF, "held over 7 days while suspended", NOW.toISOString()]);
    });

    it("leaves the overflow events alone after a short suspension", async () => {
      db.queryAsSystem.mockResolvedValue([]);
      await releaseWorkspaceAfterSuspension("tenant-a", { suspendedAt: daysBefore(3), now: NOW });
      expect(allSql()).not.toContain("AutomationEventBacklog");
    });

    it("treats an unknown suspension start (suspended before suspendedAt existed) as long", async () => {
      await expect(longRelease(null)).resolves.toMatchObject({ longSuspension: true, suspendedDays: null, keptPausedCampaignIds: ["campaign-1"] });
    });
  });
});
