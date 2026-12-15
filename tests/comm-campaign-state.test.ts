import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CAMPAIGN_STATUSES,
  CAMPAIGN_TRANSITIONS,
  CAMPAIGN_USER_ACTIONS,
  campaignRightsFor,
  campaignTransitionAllowed,
  decideCampaignTransition,
  targetStatusFor,
  type CampaignAction,
  type CampaignStateSnapshot,
  type CampaignStatus,
} from "@/lib/communication-campaigns/state-machine";
import { COMMUNICATION_ACTIONS, COMMUNICATION_NOT_BUILT_MODULE_KEYS, communicationActionPermitted, communicationFeature } from "@/lib/communication-gates/registry";

// Communications P3 WP-3A: the campaign state machine (spec §14, P3_PLAN §6.1), the self-approval rule
// (P3-Q3), no approvals by default (P3-Q4) and the "not available yet" refusal of RUNNING.

const NOW = new Date("2027-01-10T10:00:00Z");
const FUTURE = "2027-01-20T09:00:00.000Z";
const BOTH = { manage: true, approve: true };

// The spec §14 / plan §6.1 table, written out independently of the code.
const EXPECTED: Array<[CampaignStatus, CampaignStatus]> = [
  ["DRAFT", "VALIDATING"], ["DRAFT", "CANCELLED"],
  ["VALIDATING", "DRAFT"], ["VALIDATING", "PENDING_APPROVAL"], ["VALIDATING", "APPROVED"],
  ["PENDING_APPROVAL", "APPROVED"], ["PENDING_APPROVAL", "REJECTED"], ["PENDING_APPROVAL", "DRAFT"],
  ["REJECTED", "DRAFT"],
  ["APPROVED", "SCHEDULED"], ["APPROVED", "RUNNING"], ["APPROVED", "DRAFT"], ["APPROVED", "CANCELLED"],
  ["SCHEDULED", "RUNNING"], ["SCHEDULED", "PAUSED"], ["SCHEDULED", "CANCELLED"], ["SCHEDULED", "DRAFT"],
  ["SCHEDULED", "FAILED"], // system only (occurrence_missed; WP-3H, coordinator ruling 14 Dec 2026)
  ["RUNNING", "SCHEDULED"], ["RUNNING", "COMPLETED"], ["RUNNING", "PARTIAL"], ["RUNNING", "FAILED"], ["RUNNING", "PAUSED"], ["RUNNING", "CANCELLED"],
  ["PAUSED", "RUNNING"], ["PAUSED", "SCHEDULED"], ["PAUSED", "CANCELLED"],
];

function state(over: Partial<CampaignStateSnapshot> = {}): CampaignStateSnapshot {
  return { status: "DRAFT", lockVersion: 3, createdBy: "author", submittedBy: null, currentVersionAuthor: null, currentVersionId: null, scheduledAt: null, pausedFrom: null, ...over };
}
function asUser(id: string, rights = BOTH) {
  return { kind: "USER" as const, id, rights };
}
function decide(s: CampaignStateSnapshot, action: CampaignAction, over: Partial<Parameters<typeof decideCampaignTransition>[1]> = {}) {
  return decideCampaignTransition(s, { action, actor: asUser("someone"), expectedLockVersion: s.lockVersion, now: NOW, ...over });
}

describe("transition table", () => {
  it("allows exactly the spec §14 transitions, for every pair of the 12 states", () => {
    const allowed = new Set(EXPECTED.map(([a, b]) => `${a}>${b}`));
    let checked = 0;
    for (const from of CAMPAIGN_STATUSES) for (const to of CAMPAIGN_STATUSES) {
      expect(campaignTransitionAllowed(from, to), `${from} -> ${to}`).toBe(allowed.has(`${from}>${to}`));
      checked += 1;
    }
    expect(checked).toBe(144);
    expect(Object.values(CAMPAIGN_TRANSITIONS).flat()).toHaveLength(EXPECTED.length);
  });

  it("terminal states have no way out", () => {
    for (const terminal of ["COMPLETED", "PARTIAL", "FAILED", "CANCELLED"] as const) expect(CAMPAIGN_TRANSITIONS[terminal]).toEqual([]);
  });

  it("the database guard (latest definition: migration 0193, superseding 0186) carries the same table", () => {
    const sql = readFileSync(join(__dirname, "..", "migrations", "0193_communication_campaign_approvals.sql"), "utf8");
    const block = sql.slice(sql.indexOf("-- BEGIN CAMPAIGN_TRANSITIONS"), sql.indexOf("-- END CAMPAIGN_TRANSITIONS"));
    const pairs = [...block.matchAll(/\('([A-Z_]+)', '([A-Z_]+)'\)/g)].map(m => `${m[1]}>${m[2]}`).sort();
    expect(pairs).toEqual(EXPECTED.map(([a, b]) => `${a}>${b}`).sort());
  });
});

describe("decideCampaignTransition: every user action from every state", () => {
  it("an action is refused (INVALID_TRANSITION) from every state it doesn't apply to, and never leaves the table", () => {
    for (const status of CAMPAIGN_STATUSES) for (const action of CAMPAIGN_USER_ACTIONS) {
      const s = state({ status, currentVersionId: "v1", scheduledAt: FUTURE, pausedFrom: "SCHEDULED", submittedBy: "submitter" });
      const target = targetStatusFor(action, s);
      const result = decide(s, action, { reason: "because" });
      if (!target) {
        expect(result, `${action} from ${status}`).toEqual({ ok: false, code: "INVALID_TRANSITION" });
        continue;
      }
      expect(campaignTransitionAllowed(status, target), `${action}: ${status} -> ${target}`).toBe(true);
      expect(result, `${action} from ${status}`).toEqual({ ok: true, from: status, to: target });
    }
  });

  it("submit -> VALIDATING; the validation step goes to APPROVED by default (P3-Q4) or PENDING_APPROVAL on request", () => {
    expect(decide(state(), "submit")).toEqual({ ok: true, from: "DRAFT", to: "VALIDATING" });
    const validating = state({ status: "VALIDATING", currentVersionId: "v1" });
    expect(decide(validating, "validation_passed", { actor: { kind: "SYSTEM" } })).toEqual({ ok: true, from: "VALIDATING", to: "APPROVED" });
    expect(decide(validating, "validation_passed", { actor: { kind: "SYSTEM" }, requestApproval: true })).toEqual({ ok: true, from: "VALIDATING", to: "PENDING_APPROVAL" });
    expect(decide(validating, "validation_failed", { actor: { kind: "SYSTEM" } })).toEqual({ ok: true, from: "VALIDATING", to: "DRAFT" });
  });

  it("a person can't trigger a system outcome", () => {
    for (const action of ["validation_passed", "validation_failed", "run_completed", "run_partial", "run_failed", "occurrences_remain"] as const) {
      expect(decide(state({ status: action.startsWith("validation") ? "VALIDATING" : "RUNNING", currentVersionId: "v1" }), action)).toEqual({ ok: false, code: "FORBIDDEN" });
    }
  });

  it("system run outcomes move a RUNNING campaign to its terminal state or back to SCHEDULED", () => {
    const running = state({ status: "RUNNING", currentVersionId: "v1" });
    expect(decide(running, "run_completed", { actor: { kind: "SYSTEM" } })).toMatchObject({ ok: true, to: "COMPLETED" });
    expect(decide(running, "run_partial", { actor: { kind: "SYSTEM" } })).toMatchObject({ ok: true, to: "PARTIAL" });
    expect(decide(running, "run_failed", { actor: { kind: "SYSTEM" } })).toMatchObject({ ok: true, to: "FAILED" });
    expect(decide(running, "occurrences_remain", { actor: { kind: "SYSTEM" } })).toMatchObject({ ok: true, to: "SCHEDULED" });
  });

  it("refuses a stale lockVersion (CAMPAIGN_VERSION_CONFLICT)", () => {
    expect(decide(state(), "submit", { expectedLockVersion: 2 })).toEqual({ ok: false, code: "CAMPAIGN_VERSION_CONFLICT" });
    expect(decide(state(), "submit", { expectedLockVersion: 3.5 })).toEqual({ ok: false, code: "CAMPAIGN_VERSION_CONFLICT" });
  });
});

describe("rights (P3-Q3)", () => {
  const pending = state({ status: "PENDING_APPROVAL", currentVersionId: "v1", submittedBy: "submitter", currentVersionAuthor: "submitter" });
  it("approve/reject need Approve; everything else needs Manage", () => {
    expect(decide(pending, "approve", { actor: asUser("reviewer", { manage: true, approve: false }) })).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(decide(pending, "approve", { actor: asUser("reviewer", { manage: false, approve: true }) })).toMatchObject({ ok: true, to: "APPROVED" });
    expect(decide(state(), "submit", { actor: asUser("x", { manage: false, approve: true }) })).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(decide(state(), "cancel", { actor: asUser("x", { manage: true, approve: false }) })).toMatchObject({ ok: true, to: "CANCELLED" });
  });

  it("the rights check comes before anything that would reveal the state", () => {
    expect(decide(state({ status: "COMPLETED" }), "approve", { actor: asUser("x", { manage: true, approve: false }), expectedLockVersion: 0 })).toEqual({ ok: false, code: "FORBIDDEN" });
  });

  it("no self-approval: the author, the submitter and the version's author are refused, admins included", () => {
    for (const id of ["author", "submitter"]) {
      expect(decide(pending, "approve", { actor: asUser(id) })).toEqual({ ok: false, code: "SELF_APPROVAL_FORBIDDEN" });
      expect(decide(pending, "reject", { actor: asUser(id), reason: "no" })).toEqual({ ok: false, code: "SELF_APPROVAL_FORBIDDEN" });
    }
    expect(decide({ ...pending, currentVersionAuthor: "editor" }, "approve", { actor: asUser("editor") })).toEqual({ ok: false, code: "SELF_APPROVAL_FORBIDDEN" });
    expect(decide(pending, "approve", { actor: asUser("reviewer") })).toEqual({ ok: true, from: "PENDING_APPROVAL", to: "APPROVED" });
    // The author can still withdraw their own request.
    expect(decide(pending, "withdraw", { actor: asUser("author") })).toMatchObject({ ok: true, to: "DRAFT" });
  });

  it("rejecting needs a reason", () => {
    expect(decide(pending, "reject", { actor: asUser("reviewer") })).toEqual({ ok: false, code: "REASON_REQUIRED" });
    expect(decide(pending, "reject", { actor: asUser("reviewer"), reason: "  " })).toEqual({ ok: false, code: "REASON_REQUIRED" });
    expect(decide(pending, "reject", { actor: asUser("reviewer"), reason: "wrong list" })).toMatchObject({ ok: true, to: "REJECTED" });
  });

  it("campaignRightsFor: admins hold both; role and template switches; missing = no; partners never", () => {
    expect(campaignRightsFor({ isTenantAdmin: true })).toEqual(BOTH);
    expect(campaignRightsFor({ isTenantAdmin: true, isPartner: true })).toEqual({ manage: false, approve: false });
    expect(campaignRightsFor({ role: { permissions: { modules: { admin: "write" } } } })).toEqual({ manage: false, approve: false });
    expect(campaignRightsFor({ role: { permissions: { emailCampaignsManage: true } } })).toEqual({ manage: true, approve: false });
    expect(campaignRightsFor({ role: { permissions: { emailCampaignsManage: "true" } } })).toEqual({ manage: false, approve: false });
    expect(campaignRightsFor({ role: { permissions: {} }, permissionTemplates: [{ permissions: { emailCampaignsApprove: true } }] })).toEqual({ manage: false, approve: true });
    expect(campaignRightsFor({ role: "Admin" })).toEqual({ manage: false, approve: false });
    expect(campaignRightsFor(null)).toEqual({ manage: false, approve: false });
  });

  it("the WP-A registry maps the two actions onto the role rights and the campaigns key is built (still default off)", () => {
    expect(COMMUNICATION_ACTIONS["communication.campaign.manage"]).toMatchObject({ built: true, permission: { kind: "ROLE_RIGHT", right: "emailCampaignsManage" } });
    expect(COMMUNICATION_ACTIONS["communication.campaign.approve"]).toMatchObject({ built: true, permission: { kind: "ROLE_RIGHT", right: "emailCampaignsApprove" } });
    expect(communicationActionPermitted("communication.campaign.manage", { kind: "USER" })).toBe(false);
    expect(communicationActionPermitted("communication.campaign.manage", { kind: "USER", rights: { emailCampaignsManage: true } })).toBe(true);
    expect(communicationActionPermitted("communication.campaign.approve", { kind: "USER", rights: { emailCampaignsManage: true } })).toBe(false);
    expect(communicationActionPermitted("communication.campaign.approve", { kind: "USER", isTenantAdmin: true })).toBe(true);
    expect(communicationActionPermitted("communication.campaign.approve", { kind: "USER", isTenantAdmin: true, isPartner: true })).toBe(false);
    expect(communicationActionPermitted("communication.campaign.manage", { kind: "PLATFORM_ADMIN" })).toBe(false);
    expect(communicationFeature("COMMUNICATIONS_EMAIL_CAMPAIGNS")?.built).toBe(true);
    // WP-3B's template actions (added with WP-3A): workspace admins by default.
    for (const action of ["communication.template.manage", "communication.template.html"] as const) {
      expect(COMMUNICATION_ACTIONS[action]).toMatchObject({ built: true, permission: { kind: "TENANT_ADMIN" }, features: ["COMMUNICATIONS_EMAIL"] });
      expect(communicationActionPermitted(action, { kind: "USER", rights: { emailCampaignsManage: true } })).toBe(false);
      expect(communicationActionPermitted(action, { kind: "USER", isTenantAdmin: true })).toBe(true);
    }
    expect(COMMUNICATION_NOT_BUILT_MODULE_KEYS).toEqual([]);
  });
});

describe("scheduling and execution", () => {
  it("schedule needs a future send time from the approved version", () => {
    const approved = state({ status: "APPROVED", currentVersionId: "v1" });
    expect(decide(approved, "schedule")).toEqual({ ok: false, code: "SCHEDULE_REQUIRED" });
    expect(decide({ ...approved, scheduledAt: "2027-01-01T00:00:00.000Z" }, "schedule")).toEqual({ ok: false, code: "SCHEDULE_IN_PAST" });
    expect(decide({ ...approved, scheduledAt: FUTURE }, "schedule")).toEqual({ ok: true, from: "APPROVED", to: "SCHEDULED" });
  });

  it("WP-3F: launch and a resume into RUNNING are allowed; a due run starts a scheduled campaign (system only)", () => {
    expect(decide(state({ status: "APPROVED", currentVersionId: "v1" }), "launch")).toEqual({ ok: true, from: "APPROVED", to: "RUNNING" });
    expect(decide(state({ status: "SCHEDULED", currentVersionId: "v1", scheduledAt: FUTURE }), "launch")).toEqual({ ok: true, from: "SCHEDULED", to: "RUNNING" });
    expect(decide(state({ status: "PAUSED", currentVersionId: "v1", pausedFrom: "RUNNING" }), "resume")).toEqual({ ok: true, from: "PAUSED", to: "RUNNING" });
    expect(decide(state({ status: "PAUSED", currentVersionId: "v1", pausedFrom: null }), "resume")).toEqual({ ok: true, from: "PAUSED", to: "RUNNING" });
    const system = { actor: { kind: "SYSTEM" as const } };
    expect(decide(state({ status: "SCHEDULED", currentVersionId: "v1", scheduledAt: FUTURE }), "occurrence_started", system)).toEqual({ ok: true, from: "SCHEDULED", to: "RUNNING" });
    expect(decide(state({ status: "APPROVED", currentVersionId: "v1" }), "occurrence_started", system)).toEqual({ ok: true, from: "APPROVED", to: "RUNNING" });
    expect(decide(state({ status: "PAUSED", currentVersionId: "v1" }), "occurrence_started", system)).toEqual({ ok: false, code: "INVALID_TRANSITION" });
    expect(decide(state({ status: "SCHEDULED", currentVersionId: "v1" }), "occurrence_started")).toEqual({ ok: false, code: "FORBIDDEN" });
    // Run outcomes (system): the campaign follows its last run.
    for (const [action, to] of [["run_completed", "COMPLETED"], ["run_partial", "PARTIAL"], ["run_failed", "FAILED"], ["occurrences_remain", "SCHEDULED"]] as const) {
      expect(decide(state({ status: "RUNNING", currentVersionId: "v1" }), action, system)).toEqual({ ok: true, from: "RUNNING", to });
    }
  });

  it("pause and resume a scheduled campaign", () => {
    expect(decide(state({ status: "SCHEDULED", currentVersionId: "v1", scheduledAt: FUTURE }), "pause")).toEqual({ ok: true, from: "SCHEDULED", to: "PAUSED" });
    expect(decide(state({ status: "PAUSED", currentVersionId: "v1", pausedFrom: "SCHEDULED", scheduledAt: FUTURE }), "resume")).toEqual({ ok: true, from: "PAUSED", to: "SCHEDULED" });
    expect(decide(state({ status: "PAUSED", currentVersionId: "v1", pausedFrom: "SCHEDULED", scheduledAt: "2027-01-01T00:00:00.000Z" }), "resume")).toEqual({ ok: false, code: "SCHEDULE_IN_PAST" });
  });

  it("a material edit sends a submitted campaign back to DRAFT; terminal and in-flight states can't be edited", () => {
    for (const status of ["PENDING_APPROVAL", "APPROVED", "SCHEDULED", "REJECTED"] as const) {
      expect(decide(state({ status, currentVersionId: "v1" }), "edit")).toEqual({ ok: true, from: status, to: "DRAFT" });
    }
    for (const status of ["VALIDATING", "RUNNING", "PAUSED", "COMPLETED", "PARTIAL", "FAILED", "CANCELLED"] as const) {
      expect(decide(state({ status, currentVersionId: "v1" }), "edit")).toEqual({ ok: false, code: "INVALID_TRANSITION" });
    }
  });
});

// WP-3H (coordinator ruling, 14 Dec 2026): a one-time campaign whose only occurrence was skipped leaves
// SCHEDULED for FAILED through the system action occurrence_missed. No person can ask for it.
describe("occurrence_missed (system only)", () => {
  it("moves SCHEDULED to FAILED for the system, from no other state", () => {
    const s = state({ status: "SCHEDULED", currentVersionId: "v1", scheduledAt: FUTURE });
    expect(decideCampaignTransition(s, { action: "occurrence_missed", actor: { kind: "SYSTEM" }, expectedLockVersion: s.lockVersion, now: NOW, reason: "OCCURRENCE_MISSED" })).toEqual({ ok: true, from: "SCHEDULED", to: "FAILED" });
    for (const status of CAMPAIGN_STATUSES.filter(x => x !== "SCHEDULED")) {
      expect(targetStatusFor("occurrence_missed", { status, pausedFrom: null }), status).toBeNull();
    }
  });

  it("is refused to every person, admins included, and isn't a user action", () => {
    const s = state({ status: "SCHEDULED", currentVersionId: "v1", scheduledAt: FUTURE });
    expect(decide(s, "occurrence_missed")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect((CAMPAIGN_USER_ACTIONS as readonly string[]).includes("occurrence_missed")).toBe(false);
  });
});
