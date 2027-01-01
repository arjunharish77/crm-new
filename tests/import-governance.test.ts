import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => {
  const query = vi.fn();
  const queryOne = vi.fn();
  const execute = vi.fn();
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: queryOne, executeAsSystem: execute, jsonbParam: (v: unknown) => v };
});
const leadsRepoMocks = vi.hoisted(() => ({ createLeadForTenant: vi.fn(), createAuditLog: vi.fn().mockResolvedValue(undefined) }));
const authAdminMocks = vi.hoisted(() => ({ getCurrentUserById: vi.fn() }));
const jobQueueMocks = vi.hoisted(() => ({ enqueueImportJob: vi.fn().mockResolvedValue(undefined) }));
const notificationMocks = vi.hoisted(() => ({ createUserNotification: vi.fn().mockResolvedValue(undefined) }));

vi.mock("@/lib/server/phone", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/server/phone")>(), getTenantPhoneCountry: vi.fn(async () => "IN") }));
vi.mock("@/lib/db/query", () => dbMocks);
// A row and its outcome are saved in one transaction (lib/server/import-rows.ts): `execute` answers 1, the run still holds its import.
vi.mock("@/lib/db/transaction", () => ({ withTransaction: async (_user: unknown, work: (client: unknown) => unknown) => work({ query: async () => ({ rows: [] }) }) }));
vi.mock("@/lib/repositories/leads-postgres", () => leadsRepoMocks);
vi.mock("@/lib/repositories/auth-admin-postgres", () => authAdminMocks);
vi.mock("@/lib/server/job-queue", () => jobQueueMocks);
vi.mock("@/lib/server/notifications", () => notificationMocks);

import {
  approveImportJob,
  cancelImportJob,
  createImportTemplateForTenant,
  failStaleImportJob,
  previewImportForTenant,
  processImportJob,
  queueImportForTenant,
  rejectImportJob,
} from "@/lib/server/crm";
import { DatabaseError } from "@/lib/db/errors";

const user = { id: "user-1", tenantId: "tenant-a" };

// The duplicate lookup asks for a batch of rows in one query since 26 Dec 2026 (lib/server/import-duplicates.ts):
// one answer row per email asked about, in order.
const answerDuplicateLookup = (existing: (email: string) => string | null) =>
  dbMocks.query.mockImplementation(async (sql: string, params: unknown[]) =>
    String(sql).includes('from "Lead" l') ? (params[0] as string[]).map((email, index) => ({ ord: index + 1, key: email.trim().toLowerCase(), id: existing(email) })) : []);

describe("import governance", () => {
  beforeEach(() => {
    // jsonbParam is a plain passthrough function, not a vi.fn() -- excluded from this reset
    // sweep since mockReset() only applies to actual mock functions.
    Object.entries(dbMocks).forEach(([key, mock]) => { if (key !== "jsonbParam") (mock as ReturnType<typeof vi.fn>).mockReset(); });
    dbMocks.execute.mockResolvedValue(1);
    leadsRepoMocks.createLeadForTenant.mockReset();
    leadsRepoMocks.createAuditLog.mockReset().mockResolvedValue(undefined);
    authAdminMocks.getCurrentUserById.mockReset();
    jobQueueMocks.enqueueImportJob.mockReset().mockResolvedValue(undefined);
    notificationMocks.createUserNotification.mockReset().mockResolvedValue(undefined);
  });

  describe("queueImportForTenant", () => {
    it("queues a non-destructive import immediately and enqueues the worker job", async () => {
      dbMocks.execute.mockResolvedValue(1);
      dbMocks.queryOne.mockResolvedValueOnce({ id: "job-1", status: "QUEUED" });

      const job = await queueImportForTenant(user, { module: "LEAD", duplicateMode: "SKIP", rows: [{ name: "A" }] });

      expect(job?.status).toBe("QUEUED");
      expect(dbMocks.execute.mock.calls[0][0]).toContain('insert into "ImportJob"');
      expect(dbMocks.execute.mock.calls[0][1][4]).toBe("QUEUED");
      expect(jobQueueMocks.enqueueImportJob).toHaveBeenCalledTimes(1);
      expect(dbMocks.execute.mock.calls[0][1][5].defaultPhoneCountry).toBe("IN");
    });

    it("gates a destructive (UPDATE) import behind approval and does not enqueue it", async () => {
      dbMocks.execute.mockResolvedValue(1);
      dbMocks.queryOne.mockResolvedValueOnce({ id: "job-2", status: "PENDING_APPROVAL" });

      const job = await queueImportForTenant(user, { module: "LEAD", duplicateMode: "UPDATE", rows: [{ email: "a@example.com" }] });

      expect(job?.status).toBe("PENDING_APPROVAL");
      expect(dbMocks.execute.mock.calls[0][1][4]).toBe("PENDING_APPROVAL");
      expect(jobQueueMocks.enqueueImportJob).not.toHaveBeenCalled();
    });
  });

  describe("previewImportForTenant", () => {
    it("classifies rows as create/update/skip without writing anything", async () => {
      answerDuplicateLookup((email) => (email === "existing@example.com" ? "lead-existing" : null));

      const preview = await previewImportForTenant(user, {
        module: "LEAD",
        duplicateMode: "SKIP",
        mappings: [{ source: "email", target: "email" }, { source: "name", target: "name" }],
        rows: [{ email: "new@example.com", name: "Asha" }, { email: "existing@example.com" }],
      });

      expect(preview).toMatchObject({ total: 2, wouldCreate: 1, wouldSkip: 1, wouldUpdate: 0, wouldFail: 0, isDestructive: false });
      expect(leadsRepoMocks.createLeadForTenant).not.toHaveBeenCalled();
      expect(dbMocks.execute).not.toHaveBeenCalled();
    });

    it("says before the import that a new lead without a name can't be made", async () => {
      answerDuplicateLookup(() => null);
      const preview = await previewImportForTenant(user, { module: "LEAD", duplicateMode: "SKIP", mappings: [{ source: "email", target: "email" }], rows: [{ email: "new@example.com" }] });
      expect(preview).toMatchObject({ total: 1, wouldCreate: 0, wouldFail: 1 });
      expect(JSON.stringify(preview)).toContain("Lead name is required.");
    });

    it("checks an opportunity's and an activity's values as their screens do, before the import", async () => {
      const deals = await previewImportForTenant(user, {
        module: "OPPORTUNITY", duplicateMode: "CREATE", mappings: ["title", "leadId", "opportunityTypeId", "amount"].map((key) => ({ source: key, target: key })),
        rows: [{ title: "Seat", leadId: "l1", opportunityTypeId: "o1", amount: "50000" }, { title: "Seat", leadId: "l1", opportunityTypeId: "o1", amount: "a lot" }, { title: "x".repeat(251), leadId: "l1", opportunityTypeId: "o1" }],
      });
      expect(deals).toMatchObject({ total: 3, wouldCreate: 1, wouldFail: 2, sampleErrors: [{ row: 2, message: "Write the amount as a number, like 50000." }, { row: 3, message: "The title can have at most 250 characters." }] });
    });

    it("flags itself as destructive when duplicateMode=UPDATE actually matches existing records", async () => {
      answerDuplicateLookup(() => "lead-existing");

      const preview = await previewImportForTenant(user, {
        module: "LEAD",
        duplicateMode: "UPDATE",
        mappings: [{ source: "email", target: "email" }],
        rows: [{ email: "existing@example.com" }],
      });

      expect(preview.isDestructive).toBe(true);
      expect(preview.wouldUpdate).toBe(1);
    });
  });

  describe("processImportJob", () => {
    it("returns null when the job is not in QUEUED state (already claimed)", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(null);
      const result = await processImportJob("job-1");
      expect(result).toBeNull();
    });

    it("processes queued rows, persists final stats, and notifies the requesting user", async () => {
      dbMocks.queryOne.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes("set status = 'PROCESSING'")) {
          return {
            id: "job-1",
            tenantId: "tenant-a",
            userId: "user-1",
            module: "LEAD",
            mapping: { fields: [{ source: "email", target: "email" }], duplicateMode: "SKIP" },
            rows: [{ email: "new@example.com" }],
            progress: null,
            attempts: 1,
          };
        }
        if (text.includes('from "Lead"')) return null; // no duplicate
        if (text.includes("set progress = $2")) return { cancelRequested: false }; // checkpoint renews the lease
        if (text.includes('set status = $1, stats = $2')) {
          return { id: "job-1", module: "LEAD", status: "COMPLETED", stats: { created: 1 } };
        }
        return null;
      });
      authAdminMocks.getCurrentUserById.mockResolvedValueOnce({ id: "user-1", tenantId: "tenant-a" });
      leadsRepoMocks.createLeadForTenant.mockResolvedValueOnce({ id: "lead-new" });

      const result = await processImportJob("job-1");

      expect(result?.status).toBe("COMPLETED");
      expect(leadsRepoMocks.createLeadForTenant).toHaveBeenCalledTimes(1);
      expect(notificationMocks.createUserNotification).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: "tenant-a", userId: "user-1", title: "Import completed" }),
      );
    });
  });

  // Round-2 plan wave 3, B4: leases, saved progress and recovery.
  describe("processImportJob recovery", () => {
    const claimedJob = (overrides: Record<string, unknown> = {}) => ({
      id: "job-1",
      tenantId: "tenant-a",
      userId: "user-1",
      module: "LEAD",
      mapping: { fields: [{ source: "email", target: "email" }], duplicateMode: "CREATE" },
      rows: [{ email: "a@example.com" }, { email: "b@example.com" }, { email: "c@example.com" }],
      progress: null,
      attempts: 1,
      ...overrides,
    });

    it("claims a stale PROCESSING job (lease run out) as well as a QUEUED one", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(null);
      await processImportJob("job-1");
      const claimSql = String(dbMocks.queryOne.mock.calls[0][0]);
      expect(claimSql).toContain(`(status = 'QUEUED' or (status = 'PROCESSING' and "leaseExpiresAt" < now()))`);
      expect(claimSql).toContain("attempts = attempts + 1");
    });

    it("resumes from the saved row with the saved counts", async () => {
      const finalParams: unknown[][] = [];
      dbMocks.queryOne.mockImplementation(async (sql: string, params: unknown[]) => {
        const text = String(sql);
        if (text.includes("set status = 'PROCESSING'")) return claimedJob({ attempts: 2, progress: { next: 2, created: 2, updated: 0, skipped: 0, errors: [] } });
        if (text.includes("set progress = $2")) return { cancelRequested: false };
        if (text.includes("set status = $1, stats = $2")) {
          finalParams.push(params);
          return { id: "job-1", status: "COMPLETED" };
        }
        return null;
      });
      authAdminMocks.getCurrentUserById.mockResolvedValueOnce({ id: "user-1", tenantId: "tenant-a" });
      leadsRepoMocks.createLeadForTenant.mockResolvedValue({ id: "lead-new" });

      await processImportJob("job-1");

      expect(leadsRepoMocks.createLeadForTenant).toHaveBeenCalledTimes(1); // only row 3
      expect(finalParams[0][1]).toMatchObject({ total: 3, created: 3, processed: 3 });
      expect(finalParams[0][5]).toBe(2); // finishes only as the run that holds the claim
    });

    // INT-21, audit Jan 2027. The real thing, with a program that is killed: scripts/import-resume-smoke.ts.
    const runOf = (job: Record<string, unknown>, rowIsKept = false) => {
      const final: unknown[][] = [];
      dbMocks.queryOne.mockImplementation(async (sql: string, params: unknown[]) => {
        const text = String(sql);
        if (text.includes("set status = 'PROCESSING'")) return claimedJob(job);
        if (text.includes("set progress = $2")) return { cancelRequested: false };
        if (text.includes('from "RequestIdempotencyKey"')) return rowIsKept ? { id: "k1" } : null;
        if (text.includes("set status = $1, stats = $2")) { final.push(params); return { id: "job-1", status: params[0] }; }
        return null;
      });
      authAdminMocks.getCurrentUserById.mockResolvedValueOnce({ id: "user-1", tenantId: "tenant-a" });
      return { stats: () => final[0][1], report: () => final[0][6] as { entries: unknown[][]; gaps: unknown[] } };
    };

    it("goes on after the last row an earlier run wrote, and takes over its outcomes", async () => {
      const run = runOf({ attempts: 2 });
      dbMocks.query.mockImplementation(async (sql: string) => String(sql).includes('"RequestIdempotencyKey"')
        ? [{ row: "2", next: 0, kept: { entries: [[1, "F", null, "No name", null], [2, "C", "lead-2", null, null]], errors: [{ row: 1, message: "No name" }] } }] : []);
      leadsRepoMocks.createLeadForTenant.mockResolvedValue({ id: "lead-3" });
      await processImportJob("job-1");
      expect(leadsRepoMocks.createLeadForTenant).toHaveBeenCalledTimes(1); // only row 3
      expect(run.stats()).toMatchObject({ processed: 3, created: 2, failed: 1 });
      expect(run.report().entries.map(([row, outcome, id]) => [row, outcome, id])).toEqual([[1, "F", null], [2, "C", "lead-2"], [3, "C", "lead-3"]]);
      expect(run.report().entries[1][4]).toEqual(["The record was saved, but its assignment or automations may not have finished."]);
      expect(run.report().gaps).toEqual([]);
    });

    it("counts a record as created when only a step after it failed", async () => {
      const run = runOf({ rows: [{ email: "a@example.com" }] }, true);
      leadsRepoMocks.createLeadForTenant.mockImplementation(async (_user: unknown, _payload: unknown, _key: unknown, unit: { afterCommit: Array<() => Promise<unknown>> }) => {
        unit.afterCommit.push(async () => { throw new Error("step failed"); });
        return { id: "lead-1" };
      });
      await processImportJob("job-1");
      expect(run.stats()).toMatchObject({ created: 1, failed: 0 });
      expect(run.report().entries).toEqual([[1, "C", "lead-1", null, ["The record was saved, but its assignment or automations may not have finished."]]]);
    });

    it("writes nothing more once another run holds the import", async () => {
      runOf({});
      dbMocks.execute.mockImplementation(async (sql: string) => (String(sql).includes('"RequestIdempotencyKey"') ? 0 : 1));
      leadsRepoMocks.createLeadForTenant.mockResolvedValue({ id: "lead-1" });
      expect(await processImportJob("job-1")).toBeNull();
      expect(leadsRepoMocks.createLeadForTenant).toHaveBeenCalledTimes(1); // rolled back with its transaction
      expect(notificationMocks.createUserNotification).not.toHaveBeenCalled();
    });

    it("stops without finishing when a newer run has taken the job over", async () => {
      dbMocks.queryOne.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes("set status = 'PROCESSING'")) return claimedJob();
        return null; // the checkpoint finds the job claimed by a newer attempt
      });
      authAdminMocks.getCurrentUserById.mockResolvedValueOnce({ id: "user-1", tenantId: "tenant-a" });

      expect(await processImportJob("job-1")).toBeNull();
      expect(leadsRepoMocks.createLeadForTenant).not.toHaveBeenCalled();
      expect(notificationMocks.createUserNotification).not.toHaveBeenCalled();
    });

    it("marks the job failed and tells the requester after three interrupted runs", async () => {
      dbMocks.queryOne.mockImplementation(async (sql: string) => {
        const text = String(sql);
        if (text.includes("set status = 'PROCESSING'")) return claimedJob({ attempts: 4 });
        if (text.includes("set status = 'FAILED'")) return { tenantId: "tenant-a", userId: "user-1", module: "LEAD" };
        return null;
      });

      expect(await processImportJob("job-1")).toBeNull();
      expect(leadsRepoMocks.createLeadForTenant).not.toHaveBeenCalled();
      expect(notificationMocks.createUserNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: "user-1", title: "Import failed" }));
    });
  });

  describe("cancelImportJob", () => {
    it("immediately cancels a job still QUEUED", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ id: "job-1", status: "CANCELLED" });
      const job = await cancelImportJob(user, "job-1");
      expect(job.status).toBe("CANCELLED");
    });

    it("sets cancelRequested on a job that's already PROCESSING instead of cancelling outright", async () => {
      dbMocks.queryOne
        .mockResolvedValueOnce(null) // not QUEUED
        .mockResolvedValueOnce({ id: "job-1", status: "PROCESSING" });
      const job = await cancelImportJob(user, "job-1");
      expect(job.status).toBe("PROCESSING");
    });

    it("throws when the job can't be cancelled in its current state", async () => {
      dbMocks.queryOne.mockResolvedValue(null);
      await expect(cancelImportJob(user, "job-1")).rejects.toThrow("IMPORT_JOB_NOT_CANCELLABLE");
    });
  });

  it("an import an AI app prepared waits, whatever its duplicate mode, and is never enqueued", async () => {
    for (const duplicateMode of ["SKIP", "CREATE", "UPDATE"] as const) {
      dbMocks.execute.mockReset().mockResolvedValue(1);
      dbMocks.queryOne.mockResolvedValue({ id: "job-1" });
      await queueImportForTenant(user, { module: "LEAD", duplicateMode, rows: [{ name: "A" }] }, { prepared: { app: "Claude", add: 1, skip: 0, fail: 0, foreign: [] } });
      const [sql, values] = dbMocks.execute.mock.calls[0];
      expect(sql).toContain('insert into "ImportJob"');
      expect(values).toContain("PENDING_APPROVAL");
      expect(values).not.toContain("QUEUED");
    }
    expect(jobQueueMocks.enqueueImportJob).not.toHaveBeenCalled();
  });

  it("an import that fails for good keeps none of its rows, whether or not it started", async () => {
    for (const neverStarted of [false, true]) {
      dbMocks.queryOne.mockReset().mockResolvedValue({ tenantId: "tenant-a", userId: "user-1", module: "LEAD" });
      await failStaleImportJob("job-1", 4, neverStarted);
      expect(String(dbMocks.queryOne.mock.calls[0][0])).toContain("set status = 'FAILED', rows = null, progress = null,");
    }
  });

  it("the preview names a few rows for each reason, or every one when asked", async () => {
    dbMocks.query.mockResolvedValue([]);
    const input = { module: "LEAD", duplicateMode: "SKIP" as const, rows: Array.from({ length: 6 }, () => ({ name: "A", phone: "123" })) };
    const rowsOf = (preview: Awaited<ReturnType<typeof previewImportForTenant>>) => preview.failReasons.flatMap((group) => group.examples.map((example) => example.row));
    expect(rowsOf(await previewImportForTenant(user, input))).toEqual([1, 2, 3]);
    expect(rowsOf(await previewImportForTenant(user, input, { everyFailure: true }))).toEqual([1, 2, 3, 4, 5, 6]);
  });

  describe("approve / reject", () => {
    it("approves a pending-approval job and enqueues it", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(null) // not one an AI app prepared
        .mockResolvedValueOnce({ id: "job-1", status: "QUEUED" });
      const job = await approveImportJob(user, "job-1");
      expect(job.status).toBe("QUEUED");
      expect(jobQueueMocks.enqueueImportJob).toHaveBeenCalledWith("job-1", "tenant-a");
    });

    it("doesn't start one an AI app prepared when its preparer can't import any more", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ userId: "user-2", targets: ["name"] });
      authAdminMocks.getCurrentUserById.mockResolvedValue(null);
      await expect(approveImportJob(user, "job-1")).rejects.toThrow("IMPORT_PREPARER_NOT_ALLOWED");
      expect(dbMocks.queryOne).toHaveBeenCalledTimes(1);
      expect(jobQueueMocks.enqueueImportJob).not.toHaveBeenCalled();
    });

    it("rejects a pending-approval job without enqueueing it", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ id: "job-1", status: "REJECTED" });
      const job = await rejectImportJob(user, "job-1");
      expect(job.status).toBe("REJECTED");
      expect(jobQueueMocks.enqueueImportJob).not.toHaveBeenCalled();
    });

    it("throws when approving a job that isn't pending approval", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(null);
      await expect(approveImportJob(user, "job-1")).rejects.toThrow("IMPORT_JOB_NOT_PENDING_APPROVAL");
    });
  });

  describe("createImportTemplateForTenant", () => {
    it("creates a template", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ id: "template-1", name: "My mapping" });
      const template = await createImportTemplateForTenant(user, { name: "My mapping", module: "LEAD", mappings: [], duplicateMode: "SKIP" });
      expect(template.id).toBe("template-1");
    });

    it("surfaces a friendly error on a duplicate template name", async () => {
      dbMocks.queryOne.mockRejectedValueOnce(new DatabaseError("duplicate key", { code: "23505" }));
      await expect(
        createImportTemplateForTenant(user, { name: "Dup", module: "LEAD", mappings: [], duplicateMode: "SKIP" }),
      ).rejects.toThrow("DUPLICATE_IMPORT_TEMPLATE_NAME");
    });
  });
});

describe("imports name their file", () => {
  beforeEach(() => {
    Object.entries(dbMocks).forEach(([key, mock]) => { if (key !== "jsonbParam") (mock as ReturnType<typeof vi.fn>).mockReset(); });
    dbMocks.execute.mockResolvedValue(1);
    leadsRepoMocks.createLeadForTenant.mockReset().mockResolvedValue({ id: "lead-1" });
    authAdminMocks.getCurrentUserById.mockReset().mockResolvedValue(user);
  });

  it("stores a safe file name", async () => {
    const { importFileLabel } = await import("@/lib/server/crm");
    expect(importFileLabel("C:\\Users\\me\\march leads.csv")).toBe("march leads.csv");
    expect(importFileLabel("../../etc/passwd")).toBe("passwd");
    expect(importFileLabel("")).toBe("inline.csv");
    expect(importFileLabel(42)).toBe("inline.csv");
    expect(importFileLabel("x".repeat(300) + ".csv").length).toBe(200);
    dbMocks.execute.mockResolvedValue(1);
    dbMocks.queryOne.mockResolvedValue({ id: "job-1", status: "QUEUED" });
    await queueImportForTenant(user, { module: "LEAD", duplicateMode: "SKIP", rows: [{ name: "A" }], fileName: "march.csv" });
    const insert = dbMocks.execute.mock.calls.find((call) => String(call[0]).includes('insert into "ImportJob"'))!;
    expect(insert[1]).toContain("march.csv");
  });

  it("creates records under the import as their source", async () => {
    dbMocks.queryOne.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.includes("set status = 'PROCESSING'")) return { id: "job-1", tenantId: "tenant-a", userId: "user-1", module: "LEAD", filePath: "march.csv", mapping: { fields: [{ source: "name", target: "name" }], duplicateMode: "SKIP" }, rows: [{ name: "Asha" }], progress: null, attempts: 1 };
      if (text.includes("set progress = $2")) return { cancelRequested: false };
      if (text.includes("set status = $1, stats = $2")) return { id: "job-1", status: "COMPLETED" };
      return null;
    });
    dbMocks.query.mockResolvedValue([]);
    dbMocks.execute.mockResolvedValue(1);
    await processImportJob("job-1");
    expect(leadsRepoMocks.createLeadForTenant.mock.calls[0][0]).toMatchObject({ id: "user-1", changeSource: { kind: "IMPORT", id: "job-1", label: "march.csv" } });
  });
});
