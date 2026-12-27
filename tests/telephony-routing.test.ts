import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn() }));
vi.mock("@/lib/db/query", () => db);
vi.mock("@/lib/server/module-entitlements", () => ({ isModuleEnabledForTenant: vi.fn(async () => true) }));

import { callerIdForUser, externalPopupUrl, resolveInboundPopupRecipients, teamForInboundNumber, teamForUser } from "@/lib/server/telephony-routing";

type Fixture = {
  leadOwner?: string | null;
  teamMembers?: Record<string, string[]>;
  admins?: string[];
  tenantUsers?: string[];
  primaryTeam?: Record<string, string>;
  memberTeams?: Record<string, string[]>;
  atCallCap?: string[];
};

// Answers each query by what it asks for, so the tests don't depend on call order.
function primeDb(fixture: Fixture) {
  db.queryOne.mockImplementation(async (sql: string) => (sql.includes('from "Lead"') ? { ownerId: fixture.leadOwner ?? null } : null));
  db.query.mockImplementation(async (sql: string, params: unknown[]) => {
    if (sql.includes('from "Role"') || sql.includes('join "Role"')) return (fixture.admins ?? []).map((id) => ({ id }));
    if (sql.includes('from "AgentAvailability"')) return (fixture.atCallCap ?? []).filter((id) => (params[1] as string[]).includes(id)).map((userId) => ({ userId, dailyCallCap: 0 }));
    if (sql.includes('from "TelephonyCallLog"')) return [];
    if (sql.includes("any($2::text[])")) return (params[1] as string[]).filter((id) => (fixture.tenantUsers ?? []).includes(id)).map((id) => ({ id }));
    if (sql.includes('"TeamMember" tm where tm."userId" = u.id')) return (fixture.teamMembers?.[String(params[1])] ?? []).map((id) => ({ id }));
    if (sql.includes("rank")) {
      const userId = String(params[0]);
      return [...(fixture.primaryTeam?.[userId] ? [fixture.primaryTeam[userId]] : []), ...(fixture.memberTeams?.[userId] ?? [])].map((teamId) => ({ teamId }));
    }
    return [];
  });
}

describe("inbound popup recipients", () => {
  beforeEach(() => {
    db.query.mockReset().mockResolvedValue([]);
    db.queryOne.mockReset().mockResolvedValue(null);
  });

  it.each([
    ["mapped agent", { agentUserId: "u-agent", leadId: "lead-1", toNumber: null }, {}, { userIds: ["u-agent"], reason: "agent-mapping" }],
    ["lead owner", { agentUserId: null, leadId: "lead-1", toNumber: null }, {}, { userIds: ["owner-1"], reason: "lead-owner" }],
    ["queue team", { agentUserId: null, leadId: null, toNumber: null }, { defaultCallQueueTeamId: "team-q" }, { userIds: ["q-1", "q-2"], reason: "queue-team" }],
    ["admins", { agentUserId: null, leadId: null, toNumber: null }, {}, { userIds: ["admin-1"], reason: "admins" }],
  ])("sends the popup to the %s", async (_label, call, config, expected) => {
    primeDb({ leadOwner: "owner-1", teamMembers: { "team-q": ["q-1", "q-2"] }, admins: ["admin-1"], tenantUsers: ["u-agent", "owner-1", "q-1", "q-2", "admin-1"] });
    expect(await resolveInboundPopupRecipients("tenant-1", config, call)).toEqual(expected);
  });

  it("rings the team of the dialled number first, preferring the lead owner when they are on it", async () => {
    const config = { enableTeamAssignment: true, teamTelephony: [{ teamId: "team-s", callerId: "", inboundNumber: "+918045000001", agentPanelUrl: "" }] };
    primeDb({ leadOwner: "s-2", teamMembers: { "team-s": ["s-1", "s-2"] }, tenantUsers: ["s-1", "s-2"] });
    expect(await resolveInboundPopupRecipients("tenant-1", config, { agentUserId: null, leadId: "lead-1", toNumber: "+918045000001" })).toEqual({ userIds: ["s-2"], reason: "team-number" });
    primeDb({ leadOwner: "other", teamMembers: { "team-s": ["s-1", "s-2"] }, tenantUsers: ["s-1", "s-2", "other"] });
    expect(await resolveInboundPopupRecipients("tenant-1", config, { agentUserId: null, leadId: "lead-1", toNumber: "+918045000001" })).toEqual({ userIds: ["s-1", "s-2"], reason: "team-number" });
  });

  it("matches a team number written without the country code", async () => {
    const config = { enableTeamAssignment: true, teamTelephony: [{ teamId: "team-s", callerId: "", inboundNumber: "08045000001", agentPanelUrl: "" }] };
    expect(teamForInboundNumber(config, "+918045000001")?.teamId).toBe("team-s");
    expect(teamForInboundNumber(config, "+918045000002")).toBeNull();
    expect(teamForInboundNumber(config, null)).toBeNull();
  });

  it("ignores team numbers while team assignment is off", async () => {
    const config = { enableTeamAssignment: false, teamTelephony: [{ teamId: "team-s", callerId: "", inboundNumber: "+918045000001", agentPanelUrl: "" }] };
    primeDb({ leadOwner: "owner-1", teamMembers: { "team-s": ["s-1"] }, tenantUsers: ["owner-1", "s-1"] });
    expect(await resolveInboundPopupRecipients("tenant-1", config, { agentUserId: null, leadId: "lead-1", toNumber: "+918045000001" })).toEqual({ userIds: ["owner-1"], reason: "lead-owner" });
  });

  it("ignores a mapped agent who has left the workspace", async () => {
    primeDb({ leadOwner: "owner-1", tenantUsers: ["owner-1"] });
    expect(await resolveInboundPopupRecipients("tenant-1", {}, { agentUserId: "gone", leadId: "lead-1", toNumber: null })).toEqual({ userIds: ["owner-1"], reason: "lead-owner" });
  });

  it("falls through an empty team to the lead owner", async () => {
    const config = { enableTeamAssignment: true, teamTelephony: [{ teamId: "team-s", callerId: "", inboundNumber: "+918045000001", agentPanelUrl: "" }] };
    primeDb({ leadOwner: "owner-1", teamMembers: {}, tenantUsers: ["owner-1"] });
    expect(await resolveInboundPopupRecipients("tenant-1", config, { agentUserId: null, leadId: "lead-1", toNumber: "+918045000001" })).toEqual({ userIds: ["owner-1"], reason: "lead-owner" });
  });
});

describe("incoming calls and agent capacity", () => {
  const team = { enableTeamAssignment: true, teamTelephony: [{ teamId: "team-s", callerId: "", inboundNumber: "+911234567890", agentPanelUrl: "" }], defaultCallQueueTeamId: "team-q" };
  const people = { leadOwner: "owner-1", teamMembers: { "team-s": ["s-1", "s-2"], "team-q": ["q-1"] }, admins: ["admin-1"], tenantUsers: ["owner-1", "s-1", "s-2", "q-1"] };
  const toTeam = { agentUserId: null, leadId: "lead-1", toNumber: "+911234567890" };

  it.each([
    ["a team member at their limit is passed over", ["s-1"], team, toTeam, { userIds: ["s-2"], reason: "team-number" }],
    ["a whole team at its limit passes the call to the free owner", ["s-1", "s-2"], team, toTeam, { userIds: ["owner-1"], reason: "lead-owner" }],
    ["an owner at their limit passes the call to the queue team", ["owner-1"], team, { ...toTeam, toNumber: null }, { userIds: ["q-1"], reason: "queue-team" }],
    ["with nobody free it goes where it went before", ["s-1", "s-2", "owner-1", "q-1"], team, toTeam, { userIds: ["s-1", "s-2"], reason: "team-number" }],
    ["the owner still gets it when there is nobody else", ["owner-1"], {}, { ...toTeam, toNumber: null }, { userIds: ["owner-1"], reason: "lead-owner" }],
    ["the phone system's own choice always stands", ["s-1"], team, { ...toTeam, agentUserId: "s-1" }, { userIds: ["s-1"], reason: "agent-mapping" }],
  ])("%s", async (_label, atCallCap, config, call, expected) => {
    primeDb({ ...people, atCallCap });
    expect(await resolveInboundPopupRecipients("tenant-1", config, call)).toEqual(expected);
  });
});

describe("external popup URL", () => {
  it("builds the URL with escaped values, https only", () => {
    expect(externalPopupUrl({ useExternalAgentPopupUrl: true, agentPopupUrl: "https://crm-pop.example.com/c?phone={{phone}}&id={{call.id}}&lead={{lead.id}}" }, { callLogId: "log 1", fromNumber: "+919876543210", leadId: null }))
      .toBe("https://crm-pop.example.com/c?phone=%2B919876543210&id=log%201&lead=");
    expect(externalPopupUrl({ useExternalAgentPopupUrl: true, agentPopupUrl: "javascript:alert(1)" }, { callLogId: "x", fromNumber: "", leadId: null })).toBeNull();
    expect(externalPopupUrl({ useExternalAgentPopupUrl: true, agentPopupUrl: "http://x.example.com" }, { callLogId: "x", fromNumber: "", leadId: null })).toBeNull();
    expect(externalPopupUrl({ useExternalAgentPopupUrl: false, agentPopupUrl: "https://x.example.com" }, { callLogId: "x", fromNumber: "", leadId: null })).toBeNull();
  });
});

describe("team caller ID", () => {
  beforeEach(() => {
    db.query.mockReset().mockResolvedValue([]);
  });
  const config = { enableTeamAssignment: true, outboundCallerId: "+918045000000", teamTelephony: [{ teamId: "team-s", callerId: "+918045000001", inboundNumber: "", agentPanelUrl: "" }] };

  it("uses the rep's team caller ID, else the workspace caller ID", async () => {
    primeDb({ primaryTeam: { "u-1": "team-s" }, memberTeams: {} });
    expect(await callerIdForUser("tenant-1", config, "u-1")).toBe("+918045000001");
    primeDb({ primaryTeam: {}, memberTeams: {} });
    expect(await callerIdForUser("tenant-1", config, "u-2")).toBe("+918045000000");
    expect(await callerIdForUser("tenant-1", { ...config, enableTeamAssignment: false }, "u-1")).toBe("+918045000000");
    expect(await callerIdForUser("tenant-1", { inboundNumber: "+918045000009" }, "u-1")).toBe("+918045000009");
  });

  it("falls back to a secondary team that has a caller ID", async () => {
    primeDb({ primaryTeam: { "u-1": "team-none" }, memberTeams: { "u-1": ["team-s"] } });
    expect((await teamForUser("tenant-1", config, "u-1"))?.callerId).toBe("+918045000001");
    expect(await callerIdForUser("tenant-1", config, "u-1")).toBe("+918045000001");
  });
});
