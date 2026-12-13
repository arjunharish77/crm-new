import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
const leads = vi.hoisted(() => ({ getLeadForTenant: vi.fn() }));
const opportunities = vi.hoisted(() => ({ getOpportunityForTenant: vi.fn() }));
const crm = vi.hoisted(() => ({ createAuditLog: vi.fn().mockResolvedValue(undefined) }));
const activities = vi.hoisted(() => ({ createActivityForTenant: vi.fn(), ensureSystemActivityType: vi.fn().mockResolvedValue("call-type") }));
vi.mock("@/lib/db/query", () => db);
vi.mock("@/lib/repositories/leads-postgres", () => leads);
vi.mock("@/lib/repositories/opportunities-postgres", () => opportunities);
vi.mock("@/lib/server/crm", () => crm);
vi.mock("@/lib/repositories/activities-postgres", () => activities);
vi.mock("@/lib/server/module-entitlements", () => ({ assertTenantModule: vi.fn(async () => undefined) }));

import { getCallLogForUser, linkCallLogToLead } from "@/lib/server/call-log-access";

const rep = { id: "rep", tenantId: "t1", role: { permissions: { recordAccess: "OWN", modules: {} } } };
const call = { id: "c1", status: "missed", direction: "INBOUND", fromNumber: "+919812345678", toNumber: null, duration: null, leadId: null, opportunityId: null, activityId: null, agentId: "someone", startedAt: "2026-12-05T10:00:00Z", endedAt: null };

describe("one call's access (C3)", () => {
  beforeEach(() => {
    for (const fn of Object.values(db)) fn.mockReset();
    leads.getLeadForTenant.mockReset();
    opportunities.getOpportunityForTenant.mockReset();
    activities.createActivityForTenant.mockReset().mockResolvedValue({ id: "act-1" });
  });
  it("the agent sees their own call", async () => {
    db.queryOne.mockResolvedValueOnce({ ...call, agentId: "rep" });
    expect((await getCallLogForUser(rep as any, "c1")).terminal).toBe(true);
  });
  it("a user who got the incoming-call popup sees the unmatched call", async () => {
    db.queryOne.mockResolvedValueOnce(call).mockResolvedValueOnce({ found: 1 });
    expect((await getCallLogForUser(rep as any, "c1")).id).toBe("c1");
    expect(db.queryOne.mock.calls[1][0]).toContain(`data->>'callLogId'`);
  });
  it("anyone else is refused, and another workspace's call is not found", async () => {
    db.queryOne.mockResolvedValueOnce(call).mockResolvedValueOnce(null);
    await expect(getCallLogForUser(rep as any, "c1")).rejects.toThrow("FORBIDDEN");
    db.queryOne.mockResolvedValueOnce(null);
    await expect(getCallLogForUser(rep as any, "c1")).rejects.toThrow("CALL_LOG_NOT_FOUND");
  });
  it("links an unmatched call to a lead the user can open and logs its call activity", async () => {
    db.queryOne.mockResolvedValueOnce({ ...call, agentId: "rep" }).mockResolvedValueOnce({ ...call, agentId: "rep", leadId: "l1" });
    leads.getLeadForTenant.mockResolvedValue({ id: "l1" });
    db.execute.mockResolvedValue(1);
    const linked = await linkCallLogToLead(rep as any, "c1", "l1");
    expect(linked.leadId).toBe("l1");
    expect(db.execute.mock.calls[0][0]).toContain(`"leadId" is null`);
    expect(activities.createActivityForTenant).toHaveBeenCalledWith(rep, expect.objectContaining({ typeId: "call-type", leadId: "l1", outcome: "missed" }), { system: true });
  });
  it("refuses to move a call that is already linked to another lead", async () => {
    db.queryOne.mockResolvedValueOnce({ ...call, agentId: "rep", leadId: "l2" });
    await expect(linkCallLogToLead(rep as any, "c1", "l1")).rejects.toThrow("CALL_ALREADY_LINKED");
  });
});
