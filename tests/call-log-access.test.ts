import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
const leads = vi.hoisted(() => ({ getLeadForTenant: vi.fn(), updateLeadForTenant: vi.fn() }));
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
    leads.updateLeadForTenant.mockReset().mockResolvedValue({ id: "l1" });
    opportunities.getOpportunityForTenant.mockReset();
    activities.createActivityForTenant.mockReset().mockResolvedValue({ id: "act-1" });
  });
  it("the agent sees their own call", async () => {
    db.queryOne.mockResolvedValueOnce({ ...call, agentId: "rep" });
    expect((await getCallLogForUser(rep as any, "c1")).terminal).toBe(true);
  });
  it("a manager sees the calls of the people below them (hierarchy, 23 Dec 2026)", async () => {
    db.queryOne.mockResolvedValueOnce(call).mockResolvedValueOnce({ id: "someone" });
    expect((await getCallLogForUser(rep as any, "c1")).id).toBe("c1");
    expect(db.queryOne.mock.calls[1][1]).toEqual(["t1", "rep", "someone"]);
  });
  it("a user who got the incoming-call popup sees the unmatched call", async () => {
    db.queryOne.mockResolvedValueOnce(call).mockResolvedValueOnce(null).mockResolvedValueOnce({ found: 1 });
    expect((await getCallLogForUser(rep as any, "c1")).id).toBe("c1");
    expect(db.queryOne.mock.calls[2][0]).toContain(`data->>'callLogId'`);
  });
  it("anyone else is refused, and another workspace's call is not found", async () => {
    db.queryOne.mockResolvedValueOnce(call).mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    await expect(getCallLogForUser(rep as any, "c1")).rejects.toThrow("FORBIDDEN");
    db.queryOne.mockResolvedValueOnce(null);
    await expect(getCallLogForUser(rep as any, "c1")).rejects.toThrow("CALL_LOG_NOT_FOUND");
  });
  it("links an unmatched call to a lead the user can open and logs its call activity", async () => {
    db.queryOne.mockResolvedValueOnce({ ...call, agentId: "rep" }).mockResolvedValueOnce({ phone: "+919800000000" }).mockResolvedValueOnce({ ...call, agentId: "rep", leadId: "l1" });
    leads.getLeadForTenant.mockResolvedValue({ id: "l1" });
    db.query.mockResolvedValue([{ id: "l1" }]); // the lead is theirs to open
    db.execute.mockResolvedValue(1);
    const linked = await linkCallLogToLead(rep as any, "c1", "l1");
    expect(linked.leadId).toBe("l1");
    expect(leads.updateLeadForTenant).not.toHaveBeenCalled(); // the lead already has a phone
    expect(db.execute.mock.calls[0][0]).toContain(`"leadId" is null`);
    expect(activities.createActivityForTenant).toHaveBeenCalledWith(rep, expect.objectContaining({ typeId: "call-type", leadId: "l1", outcome: "missed" }), { system: true });
  });
  it("a lead created without a phone (hidden numbers) takes the caller's number, as a system action", async () => {
    db.queryOne.mockResolvedValueOnce({ ...call, agentId: "rep" }).mockResolvedValueOnce({ phone: null }).mockResolvedValueOnce({ ...call, agentId: "rep", leadId: "l1" });
    leads.getLeadForTenant.mockResolvedValue({ id: "l1" });
    db.query.mockResolvedValue([{ id: "l1" }]); // the lead is theirs to open
    db.execute.mockResolvedValue(1);
    await linkCallLogToLead(rep as any, "c1", "l1");
    expect(db.queryOne.mock.calls[1][0]).toContain(`select phone from "Lead"`);
    expect(leads.updateLeadForTenant).toHaveBeenCalledWith(
      { id: "rep", tenantId: "t1", changeSource: { kind: "SYSTEM", id: "c1", label: "Linked call" } },
      "l1",
      { phone: "+919812345678" },
    );
  });
  it("an outbound call fills the number dialled; a failed fill never undoes the link", async () => {
    const outbound = { ...call, direction: "OUTBOUND", fromNumber: "+911140000000", toNumber: "+971547908902" };
    db.queryOne.mockResolvedValueOnce({ ...outbound, agentId: "rep" }).mockResolvedValueOnce({ phone: "" }).mockResolvedValueOnce({ ...outbound, agentId: "rep", leadId: "l1" });
    leads.getLeadForTenant.mockResolvedValue({ id: "l1" });
    db.query.mockResolvedValue([{ id: "l1" }]); // the lead is theirs to open
    leads.updateLeadForTenant.mockRejectedValueOnce(Object.assign(new Error("Enter a valid phone number +971547908902"), { code: "PHONE_INVALID" }));
    db.execute.mockResolvedValue(1);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const linked = await linkCallLogToLead(rep as any, "c1", "l1");
    expect(linked.leadId).toBe("l1");
    expect(leads.updateLeadForTenant.mock.calls[0][2]).toEqual({ phone: "+971547908902" });
    expect(String(warn.mock.calls[0][0])).toContain("PHONE_INVALID");
    expect(String(warn.mock.calls[0][0])).not.toContain("971547908902"); // no phone numbers in logs
    warn.mockRestore();
  });
  it("a failed phone lookup never fails the link (review, 21 Dec)", async () => {
    db.queryOne.mockResolvedValueOnce({ ...call, agentId: "rep" }).mockRejectedValueOnce(new Error("timeout")).mockResolvedValueOnce({ ...call, agentId: "rep", leadId: "l1" });
    leads.getLeadForTenant.mockResolvedValue({ id: "l1" });
    db.query.mockResolvedValue([{ id: "l1" }]); // the lead is theirs to open
    db.execute.mockResolvedValue(1);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect((await linkCallLogToLead(rep as any, "c1", "l1")).leadId).toBe("l1");
    expect(String(warn.mock.calls[0][0])).toContain("LOOKUP_FAILED");
    warn.mockRestore();
  });
  it("refuses to move a call that is already linked to another lead", async () => {
    db.queryOne.mockResolvedValueOnce({ ...call, agentId: "rep", leadId: "l2" });
    await expect(linkCallLogToLead(rep as any, "c1", "l1")).rejects.toThrow("CALL_ALREADY_LINKED");
  });
});
