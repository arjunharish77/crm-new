import { describe, expect, it } from "vitest";
import { resolveNotificationLink } from "@/components/layout/notification-bell";

// Gap checklist Module 10's tests bullet -- "notification deep links."
describe("resolveNotificationLink", () => {
  it("links application reminders with encoded record IDs", () => { expect(resolveNotificationLink({entityType:"APPLICATION",entityId:"a/b"})).toBe("/dashboard/applications/a%2Fb"); });
  it("opens an AI request, and the AI app activity for a limit", () => {
    expect(resolveNotificationLink({ event: "MCP_REQUEST", requestId: "r/1" })).toBe("/dashboard/ai-requests?request=r%2F1");
    expect(resolveNotificationLink({ event: "MCP_AGENT_ENDING", agentId: "a1" })).toBe("/dashboard/settings/integrations/ai-apps?section=agents");
    expect(resolveNotificationLink({ event: "MCP_CONNECTED" })).toBe("/dashboard/account/ai-apps?section=connections");
    expect(resolveNotificationLink({ event: "MCP_DAILY_LIMIT" })).toBe("/dashboard/settings/integrations/ai-apps?section=activity");
  });
  it("opens the internal ticket itself, whatever happened on it", () => {
    for (const type of ["MESSAGE", "APPROVAL", "RAISED_FOR_YOU", "PRIORITY", "FOLLOWED_CLOSED"]) {
      expect(resolveNotificationLink({ type: `INTERNAL_TICKET_${type}`, entityType: "INTERNAL_TICKET", ticketId: "t1", entityId: "t1", link: "/dashboard/internal-tickets/t1" })).toBe("/dashboard/internal-tickets/t1");
    }
    // Never an address taken from the alert, only its ticket.
    expect(resolveNotificationLink({ type: "INTERNAL_TICKET_MESSAGE", link: "https://example.com" })).toBeNull();
    expect(resolveNotificationLink({ type: "INTERNAL_TICKET_MESSAGE", ticketId: "../a" })).toBe("/dashboard/internal-tickets/..%2Fa");
  });
  it("opens what was sent in on a portal, or the list when there isn't one", () => {
    expect(resolveNotificationLink({ entityType: "PORTAL_SUBMISSION", entityId: "s/1", submissionId: "s/1" })).toBe("/dashboard/portals?tab=submissions&submission=s%2F1");
    expect(resolveNotificationLink({ entityType: "PORTAL_SUBMISSION", entityId: null })).toBe("/dashboard/portals?tab=submissions");
  });
  it("opens My day for a morning brief", () => expect(resolveNotificationLink({ event: "MCP_BRIEF", briefId: "b1" })).toBe("/dashboard"));
  it("opens Approvals for points that wait, and My points once they are decided", () => {
    expect(resolveNotificationLink({ event: "POINTS_REVIEW", reviewId: "r1" })).toBe("/dashboard/approvals");
    expect(resolveNotificationLink({ event: "POINTS_REVIEW_DECIDED", reviewId: "r1" })).toBe("/dashboard/my-points");
  });
  it("returns null for null/undefined/non-object data", () => {
    expect(resolveNotificationLink(null)).toBeNull();
    expect(resolveNotificationLink(undefined)).toBeNull();
    expect(resolveNotificationLink("a string")).toBeNull();
  });

  it("returns null when no recognized field is present", () => {
    expect(resolveNotificationLink({})).toBeNull();
    expect(resolveNotificationLink({ somethingElse: "x" })).toBeNull();
  });

  it("prioritizes viewId above everything else", () => {
    expect(resolveNotificationLink({ viewId: "view-1", entityType: "LEAD", entityId: "lead-1" })).toBe("/dashboard/views?viewId=view-1");
  });

  it("resolves entityType OPPORTUNITY + entityId to the opportunity detail page", () => {
    expect(resolveNotificationLink({ entityType: "OPPORTUNITY", entityId: "opp-1" })).toBe("/dashboard/opportunities/opp-1");
  });

  it("resolves entityType LEAD + entityId to the lead detail page", () => {
    expect(resolveNotificationLink({ entityType: "LEAD", entityId: "lead-1" })).toBe("/dashboard/leads/lead-1");
  });

  it("does not resolve an unrecognized entityType via the entityType+entityId branch, falling through to null when nothing else matches", () => {
    expect(resolveNotificationLink({ entityType: "TASK", entityId: "task-1" })).toBeNull();
  });

  it("falls back to the legacy opportunityId field when entityType/entityId aren't set", () => {
    expect(resolveNotificationLink({ opportunityId: "opp-2" })).toBe("/dashboard/opportunities/opp-2");
  });

  it("falls back to the legacy leadId field when entityType/entityId aren't set", () => {
    expect(resolveNotificationLink({ leadId: "lead-2" })).toBe("/dashboard/leads/lead-2");
  });

  it("opens the task itself in the tasks page's editor for taskId", () => {
    expect(resolveNotificationLink({ taskId: "task-1" })).toBe("/dashboard/tasks?taskId=task-1");
  });

  it("prefers entityType/entityId over the legacy leadId/opportunityId fallback fields when both are present", () => {
    expect(resolveNotificationLink({ entityType: "LEAD", entityId: "lead-real", leadId: "lead-legacy" })).toBe("/dashboard/leads/lead-real");
  });
});
