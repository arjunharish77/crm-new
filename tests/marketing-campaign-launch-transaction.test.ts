import { beforeEach, describe, expect, it, vi } from "vitest";
import { PhoneValidationError } from "@/lib/phone";

// Each recipient's rows and messages are written in one transaction, so a failure rolls back only
// that person and a later run skips the people who were already committed.

const db = vi.hoisted(() => ({
  committed: [] as Array<{ kind: "recipient" | "outbox"; row: any }>,
  failFor: null as string | null,
  failCode: null as string | null,
  failAll: false,
  failPhoneFor: [] as string[],
  txCalls: [] as Array<{ id: string; tenantId: string }>,
  lastError: null as string | null,
}));

const campaign = {
  id: "camp-1", tenantId: "tenant-1", name: "Drip", channel: "EMAIL", campaignType: "DRIP", status: "RUNNING",
  audienceType: "MANUAL", audienceConfig: { recipients: ["a@x.test", "b@x.test", "c@x.test"] },
  subject: "Hi", body: "Hello", tokens: {}, templateId: null, providerConfigId: null, senderIdentityId: null, utmDefaults: {},
};
const ORIGINAL_RECIPIENTS = ["a@x.test", "b@x.test", "c@x.test"];
const steps = [
  { id: "s1", campaignId: "camp-1", stepOrder: 1, delayMinutes: 0, channel: "EMAIL", templateId: null, subject: null, body: null },
  { id: "s2", campaignId: "camp-1", stepOrder: 2, delayMinutes: 60, channel: "EMAIL", templateId: null, subject: null, body: null },
];

const queryMock = vi.hoisted(() => vi.fn());
const queryOneMock = vi.hoisted(() => vi.fn());
const queueMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/db/query", () => ({
  query: queryMock, queryOne: queryOneMock, queryAsSystem: queryMock, queryOneAsSystem: queryOneMock, execute: vi.fn(), executeAsSystem: vi.fn(),
}));
vi.mock("@/lib/db/transaction", () => ({
  // Writes made inside the callback become visible only if it returns (commit); a throw drops them.
  withTransaction: vi.fn(async (ctx: { id: string; tenantId: string }, fn: (tx: unknown) => Promise<unknown>) => {
    db.txCalls.push(ctx);
    const pending: typeof db.committed = [];
    const tx = { pending };
    const result = await fn(tx);
    db.committed.push(...pending);
    return result;
  }),
}));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn() }));
vi.mock("@/lib/repositories/lead-lists-postgres", () => ({ leadAudienceForList: vi.fn() }));
vi.mock("@/lib/repositories/leads-postgres", () => ({ countLeadAudienceForTenant: vi.fn(), getPendingNbaCountMap: vi.fn(), listLeadAudiencePageForTenant: vi.fn() }));
vi.mock("@/lib/repositories/auth-admin-postgres", () => ({ getCurrentUserById: vi.fn(async () => ({ id: "user-1", tenantId: "tenant-1" })) }));
vi.mock("@/components/views/smart-view-server-query", () => ({ toServerQuery: vi.fn() }));
vi.mock("@/lib/server/module-entitlements", () => ({ assertModuleEnabled: vi.fn(), assertTenantModule: vi.fn() }));
vi.mock("@/lib/server/phone-tokens", () => ({ recordPhoneTokens: vi.fn(async () => ({})) }));
vi.mock("@/lib/server/communications", async () => ({
  ...(await vi.importActual<any>("@/lib/server/communications")),
  queueCommunicationForTenant: queueMock,
  expandSnippetsForTenant: vi.fn(async (_tenant: string, text: string) => text),
}));

function setup() {
  db.committed = [];
  db.failFor = null;
  db.failCode = null;
  db.failAll = false;
  db.failPhoneFor = [];
  campaign.audienceConfig = { recipients: ORIGINAL_RECIPIENTS };
  db.txCalls = [];
  db.lastError = null;
  queueMock.mockReset().mockImplementation(async (_user: unknown, input: any, tx: any) => {
    if (db.failPhoneFor.includes(input.recipient)) throw new PhoneValidationError();
    if (db.failAll || (db.failFor && input.recipient === db.failFor)) throw Object.assign(new Error("SEND_STEP_FAILED"), db.failCode ? { code: db.failCode } : {});
    const row = { id: `out-${db.committed.length}-${tx.pending.length}`, status: "QUEUED", ...input };
    tx.pending.push({ kind: "outbox", row });
    return row;
  });
  queryOneMock.mockReset().mockImplementation(async (sql: string, params: any[], tx?: any) => {
    if (sql.includes('insert into "MarketingCampaignRecipient"')) {
      const [, , , entityType, entityId, , stepOrder] = params;
      const exists = [...db.committed, ...tx.pending].some((r) => r.kind === "recipient" && r.row.entityId === entityId && r.row.stepOrder === stepOrder);
      if (exists) return null;
      const row = { id: params[0], entityType, entityId, stepOrder, metadata: params[7] };
      tx.pending.push({ kind: "recipient", row });
      return { id: row.id };
    }
    if (sql.includes('set "launchState" = jsonb_set')) return { launchState: { startedBy: "user-1", total: 3, queued: 0, afterId: null, done: false, leaseUntil: null } };
    if (sql.includes('set "launchState" = $3, "updatedAt"')) return { id: "camp-1" };
    if (sql.includes('from "MarketingCampaign"') && sql.includes("limit 1")) return campaign;
    return null;
  });
  queryMock.mockReset().mockImplementation(async (sql: string, params: any[]) => {
    if (sql.includes('from "MarketingCampaign" c\n     join "Tenant" t on')) return [{ id: "camp-1", tenantId: "tenant-1", startedBy: "user-1" }];
    if (sql.includes('from "MarketingCampaignStep"')) return steps.map((s) => ({ ...s, tenantId: "tenant-1" }));
    if (sql.includes('select distinct "entityId" from "MarketingCampaignRecipient"')) {
      const ids = new Set(db.committed.filter((r) => r.kind === "recipient").map((r) => r.row.entityId));
      return (params[2] as string[]).filter((id) => ids.has(id)).map((entityId) => ({ entityId }));
    }
    if (sql.includes('delete from "MarketingCampaignRecipient"')) {
      const ids = new Set(params[3] as string[]);
      db.committed = db.committed.filter((r) => !(r.kind === "recipient" && r.row.status === "FAILED" && ids.has(r.row.entityId)));
      return [];
    }
    if (sql.includes(`'FAILED', $7`)) {
      db.committed.push({ kind: "recipient", row: { id: params[0], entityType: params[3], entityId: params[4], stepOrder: params[6], status: "FAILED", metadata: params[7] } });
      return [];
    }
    if (sql.includes('"launchState" || $3::jsonb')) db.lastError = params[2].lastError;
    return [];
  });
}

describe("campaign launch: one transaction per recipient", () => {
  beforeEach(setup);

  it("writes each step in the recipient's transaction with its final send time", async () => {
    const { processDueCampaignLaunches } = await import("@/lib/server/marketing-communications");
    const before = Date.now();
    await processDueCampaignLaunches(5, 30_000);

    expect(db.txCalls).toHaveLength(3);
    expect(db.txCalls[0]).toEqual({ id: "user-1", tenantId: "tenant-1" });
    expect(db.committed.filter((r) => r.kind === "recipient")).toHaveLength(6);
    const calls = queueMock.mock.calls.map(([, input]) => input);
    const stepOne = calls.filter((c) => c.payload.stepOrder === 1);
    const stepTwo = calls.filter((c) => c.payload.stepOrder === 2);
    expect(stepOne).toHaveLength(3);
    expect(stepTwo).toHaveLength(3);
    // Step 2 is scheduled from the start, not made due now and delayed afterwards.
    for (const call of stepTwo) expect(new Date(call.scheduledAt).getTime()).toBeGreaterThanOrEqual(before + 59 * 60_000);
    for (const call of stepOne) expect(new Date(call.scheduledAt).getTime()).toBeLessThan(before + 60_000);
    // The message is written inside the same transaction as the recipient row.
    for (const [, , tx] of queueMock.mock.calls) expect(tx).toBeDefined();
    // The unique key is what makes a repeat a no-op.
    const insertSql = String(queryOneMock.mock.calls.find(([sql]) => String(sql).includes('insert into "MarketingCampaignRecipient"'))?.[0]);
    expect(insertSql).toContain('on conflict ("campaignId", "entityType", "entityId", "stepOrder") where "runId" is null do nothing');
  });

  it("rolls back only the failing recipient and queues nobody twice on the next run", async () => {
    const { processDueCampaignLaunches } = await import("@/lib/server/marketing-communications");
    db.failFor = "b@x.test";
    db.failCode = "40P01"; // a deadlock is a system error: the run stops and retries as before
    await processDueCampaignLaunches(5, 30_000);

    // a@ was committed before b@ failed; b@ left nothing behind; c@ is untouched until the next run.
    const people = (kind: "recipient" | "outbox") => db.committed.filter((r) => r.kind === kind).map((r) => (kind === "outbox" ? r.row.recipient : r.row.entityId));
    expect(people("recipient")).toEqual(["manual-1", "manual-1"]);
    expect(people("outbox")).toEqual(["a@x.test", "a@x.test"]);
    expect(db.lastError).toBe("SEND_STEP_FAILED");

    db.failFor = null;
    queueMock.mockClear();
    await processDueCampaignLaunches(5, 30_000);
    const recipients = db.committed.filter((r) => r.kind === "recipient").map((r) => `${r.row.entityId}:${r.row.stepOrder}`);
    expect(recipients.sort()).toEqual(["manual-1:1", "manual-1:2", "manual-2:1", "manual-2:2", "manual-3:1", "manual-3:2"]);
    // a@ is not queued again: only b@ and c@ (two steps each) are sent on the second run.
    expect(queueMock.mock.calls.map(([, input]) => input.recipient).sort()).toEqual(["b@x.test", "b@x.test", "c@x.test", "c@x.test"]);
  });

  it("marks a recipient whose own data fails as FAILED, carries on, and never retries them", async () => {
    const { processDueCampaignLaunches } = await import("@/lib/server/marketing-communications");
    db.failFor = "b@x.test";
    await processDueCampaignLaunches(5, 30_000);

    const rows = db.committed.filter((r) => r.kind === "recipient").map((r) => r.row);
    const failed = rows.filter((r) => r.status === "FAILED");
    expect(failed.map((r) => `${r.entityId}:${r.stepOrder}`).sort()).toEqual(["manual-2:1", "manual-2:2"]);
    expect(failed[0].metadata.error).toBe("SEND_STEP_FAILED");
    // a@ and c@ were each queued once per step.
    const sent = db.committed.filter((r) => r.kind === "outbox").map((r) => r.row.recipient).sort();
    expect(sent).toEqual(["a@x.test", "a@x.test", "c@x.test", "c@x.test"]);
    expect(db.lastError).toBeNull();

    // A later run skips b@ without attempting it again.
    queueMock.mockClear();
    await processDueCampaignLaunches(5, 30_000);
    expect(queueMock).not.toHaveBeenCalled();
  });

  it("stops after 5 recipients in a row fail and leaves no FAILED rows from the streak", async () => {
    const { processDueCampaignLaunches } = await import("@/lib/server/marketing-communications");
    campaign.audienceConfig = { recipients: ["a@x.test", "b@x.test", "c@x.test", "d@x.test", "e@x.test", "f@x.test", "g@x.test"] };
    db.failAll = true;
    await processDueCampaignLaunches(5, 30_000);

    expect(db.committed.filter((r) => r.kind === "recipient")).toEqual([]);
    expect(queueMock).toHaveBeenCalledTimes(5); // the 6th recipient is never tried
    expect(db.lastError).toBe("CAMPAIGN_RECIPIENTS_FAILING: SEND_STEP_FAILED");

    // Cause fixed: a relaunch retries all of them.
    db.failAll = false;
    await processDueCampaignLaunches(5, 30_000);
    expect(new Set(db.committed.filter((r) => r.kind === "recipient").map((r) => r.row.entityId)).size).toBe(7);
  });

  it("keeps an isolated failure FAILED when a success breaks the streak", async () => {
    const { processDueCampaignLaunches } = await import("@/lib/server/marketing-communications");
    campaign.audienceConfig = { recipients: ["a@x.test", "b@x.test", "c@x.test", "d@x.test", "e@x.test", "f@x.test"] };
    db.failFor = "b@x.test";
    await processDueCampaignLaunches(5, 30_000);
    expect(db.committed.filter((r) => r.kind === "recipient" && r.row.status === "FAILED").map((r) => r.row.entityId)).toEqual(["manual-2", "manual-2"]);
    expect(db.lastError).toBeNull();
  });

  it("treats a data or integrity error (SQLSTATE class 22 or 23) as the recipient's, not the system's", async () => {
    const { processDueCampaignLaunches } = await import("@/lib/server/marketing-communications");
    for (const code of ["22P02", "23503"]) {
      setup();
      db.failFor = "b@x.test";
      db.failCode = code;
      await processDueCampaignLaunches(5, 30_000);
      expect(db.committed.filter((r) => r.kind === "recipient" && r.row.status === "FAILED").map((r) => r.row.entityId)).toEqual(["manual-2", "manual-2"]);
      expect(db.lastError).toBeNull();
      expect(new Set(db.committed.filter((r) => r.kind === "outbox").map((r) => r.row.recipient))).toEqual(new Set(["a@x.test", "c@x.test"]));
    }
  });

  it("skips recipients with unparseable phones without counting them toward the failing streak", async () => {
    const { processDueCampaignLaunches } = await import("@/lib/server/marketing-communications");
    const bad = ["b@x.test", "c@x.test", "d@x.test", "e@x.test", "f@x.test", "g@x.test"];
    campaign.audienceConfig = { recipients: ["a@x.test", ...bad, "h@x.test"] };
    db.failPhoneFor = bad;
    await processDueCampaignLaunches(5, 30_000);

    expect(db.lastError).toBeNull(); // six in a row did not stop the launch
    const failed = db.committed.filter((r) => r.kind === "recipient" && r.row.status === "FAILED");
    expect(new Set(failed.map((r) => r.row.entityId)).size).toBe(6); // each skipped, kept FAILED
    expect(new Set(db.committed.filter((r) => r.kind === "outbox").map((r) => r.row.recipient))).toEqual(new Set(["a@x.test", "h@x.test"]));
  });
});
