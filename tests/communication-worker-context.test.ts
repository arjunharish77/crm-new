import { beforeEach, describe, expect, it, vi } from "vitest";
import { getTenantContext, runWithTenantContext } from "@/lib/db/tenant-context";

const state = vi.hoisted(() => ({
  depth: 0, failEvent: false, loseLease: false, pauseAfterClaim: false, claimed: false,
  reads: [] as string[], effects: [] as number[], sentBodies: [] as string[],
}));
vi.mock("@/lib/db/transaction", () => ({ withTransaction: async (_context: unknown, work: (tx: unknown) => Promise<unknown>) => {
  state.depth++;
  try { return await work({ query: async () => ({ rows: [] }) }); }
  finally { state.depth--; }
} }));
vi.mock("@/lib/db/query", () => ({
  queryAsSystem: async (sql: string) => sql.includes('from "ReportEmailDelivery"') ? [] : [{ id: "outbox-a", tenantId: "tenant-a" }],
  query: async () => [],
  execute: async () => 1,
  queryOne: async (sql: string) => {
    state.reads.push(sql);
    if (sql.includes("/* communication worker target */")) return state.pauseAfterClaim && state.claimed ? null : { id: "tenant-a" };
    if (sql.includes("/* communication worker message */")) return {
      id: "outbox-a", tenantId: "tenant-a", channel: "EMAIL", recipient: "a@test.invalid", subject: "Current",
      body: "Fresh saved body", payload: {}, attempts: 0, entityType: "LEAD", entityId: "lead-a",
    };
    if (sql.includes("attempts = attempts + 1")) { state.claimed = true; return { id: "outbox-a" }; }
    if (sql.includes('from "CommunicationProviderConfig"')) return { id: "provider-a", channel: "EMAIL", providerType: "SMTP", config: {}, secretConfig: {} };
    if (sql.includes('from "SenderIdentity"')) return { id: "sender-a", address: "from@test.invalid" };
    if (sql.includes('insert into "CommunicationDeliveryEvent"')) {
      if (state.failEvent) throw new Error("local event persistence failed");
      return { id: "event-a", tenantId: "tenant-a", entityType: "LEAD", entityId: "lead-a" };
    }
    if (sql.includes('update "CommunicationOutbox"')) return state.loseLease ? null : { id: "outbox-a" };
    throw new Error(`Unexpected query: ${sql}`);
  },
}));
vi.mock("@/lib/server/smtp-sender", () => ({
  sendSmtpEmail: async (_provider: unknown, _sender: unknown, message: { body: string }) => {
    expect(state.depth).toBe(0);
    expect(getTenantContext()).toMatchObject({ tenantId: "tenant-a", userId: null, roleId: null, requestId: "parent" });
    state.sentBodies.push(message.body); return { messageId: "accepted-a" };
  },
  isPermanentSendError: () => false,
}));
vi.mock("@/lib/repositories/activities-postgres", () => ({ updateMessageActivityForEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/repositories/automations-postgres", () => ({ runAutomationsForEvent: async () => { state.effects.push(state.depth); } }));
vi.mock("@/lib/server/next-best-action", () => ({ refreshNextBestActionsForRecord: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/webhook-outbox", () => ({ enqueueWebhookEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/marketplace-events", () => ({ enqueueAppEvent: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn(async () => undefined) }));

const parent = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId: "tenant-b", userId: "user-b", roleId: "role-b", requestId: "parent" }, work);
describe("communication worker execution boundaries", () => {
  beforeEach(() => Object.assign(state, { depth: 0, failEvent: false, loseLease: false, pauseAfterClaim: false, claimed: false, reads: [], effects: [], sentBodies: [] }));
  it("uses the saved scoped body, calls the provider after commit and dispatches effects after result commit", async () => {
    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    await parent(async () => {
      const saved = getTenantContext();
      expect((await processCommunicationOutbox()).processed).toEqual([{ id: "outbox-a", status: "SENT" }]);
      expect(getTenantContext()).toBe(saved);
    });
    expect(state.sentBodies).toEqual(["Fresh saved body"]); expect(state.effects).toEqual([0]);
  });
  it("releases a claimed message without sending when the tenant pauses before dispatch", async () => {
    state.pauseAfterClaim = true;
    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    expect((await parent(() => processCommunicationOutbox())).processed).toEqual([{ id: "outbox-a", status: "PAUSED" }]);
    expect(state.sentBodies).toEqual([]); expect(state.effects).toEqual([]);
    expect(state.reads.some(sql => sql.includes("attempts = greatest(0, attempts - 1)"))).toBe(true);
  });
  it("propagates local result failures without treating an accepted send as a provider refusal", async () => {
    state.failEvent = true;
    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    await expect(parent(() => processCommunicationOutbox())).rejects.toThrow("local event persistence failed");
    expect(state.sentBodies).toHaveLength(1); expect(state.effects).toEqual([]);
    expect(state.reads.some(sql => sql.includes("set status = $1, error"))).toBe(false);
  });
  it("does not emit effects after losing the result lease", async () => {
    state.loseLease = true;
    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    expect((await parent(() => processCommunicationOutbox())).processed).toEqual([{ id: "outbox-a", status: "LEASE_LOST" }]);
    expect(state.effects).toEqual([]);
  });
  it.each([0, -1, NaN, Infinity])("rejects invalid batch %s before database work", async limit => {
    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    await expect(processCommunicationOutbox(limit)).rejects.toThrow("INVALID_COMMUNICATION_BATCH"); expect(state.reads).toEqual([]);
  });
});
