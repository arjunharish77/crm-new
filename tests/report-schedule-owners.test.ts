import { beforeEach, describe, expect, it, vi } from "vitest";

const owners = vi.hoisted(() => ({ pauseSchedulesWithoutOwner: vi.fn(), listSchedulesWithoutOwner: vi.fn(), handOverSchedule: vi.fn() }));
const repo = vi.hoisted(() => ({ processDueReportSchedules: vi.fn(), retryFailedReportSchedules: vi.fn(), sendApprovedReportFiles: vi.fn(async () => ({ settled: [] })) }));
const auth = vi.hoisted(() => ({ requireTenantAdmin: vi.fn() }));
vi.mock("@/lib/server/report-schedule-owners", () => owners);
vi.mock("@/lib/repositories/report-schedules-postgres", () => repo);
vi.mock("@/lib/server/auth", () => auth);
vi.mock("@/lib/server/entitlements", () => ({ assertFeatureEnabled: vi.fn() }));

import { POST } from "@/app/api/reports/schedules/[id]/hand-over/route";
import { GET } from "@/app/api/reports/schedules/without-owner/route";
import { processDueReportSchedules } from "@/lib/server/report-schedules";
import { parseRecipients, remainingRecipients } from "@/app/dashboard/reports/_components/schedules-without-owner";
import { resolveNotificationLink } from "@/components/layout/notification-bell";
import { fileGoesToOthers } from "@/app/dashboard/reports/_components/report-schedules-section";

const post = (body: unknown) => POST(new Request("http://x/api/reports/schedules/s1/hand-over", { method: "POST", body: JSON.stringify(body) }), { params: Promise.resolve({ id: "s1" }) });

beforeEach(() => {
  vi.clearAllMocks();
  owners.pauseSchedulesWithoutOwner.mockResolvedValue({ paused: 0 });
  repo.processDueReportSchedules.mockResolvedValue({ processed: [] });
  auth.requireTenantAdmin.mockResolvedValue({ id: "admin", tenantId: "t1", isTenantAdmin: true });
});

describe("report schedules of people who left", () => {
  it("pauses them before anything is sent", async () => {
    await processDueReportSchedules();
    expect(owners.pauseSchedulesWithoutOwner.mock.invocationCallOrder[0]).toBeLessThan(repo.processDueReportSchedules.mock.invocationCallOrder[0]);
  });

  it("still sends everyone else's when pausing fails", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    owners.pauseSchedulesWithoutOwner.mockRejectedValue(new Error("down"));
    await expect(processDueReportSchedules()).resolves.toEqual({ processed: [] });
    logged.mockRestore();
  });

  it("only an admin can list or hand over", async () => {
    auth.requireTenantAdmin.mockRejectedValue(new Error("FORBIDDEN"));
    expect((await GET(new Request("http://x"))).status).toBe(403);
    expect((await post({ ownerId: "u2" })).status).toBe(403);
    expect(owners.handOverSchedule).not.toHaveBeenCalled();
  });

  it("passes on only the new owner and the addresses", async () => {
    owners.handOverSchedule.mockResolvedValue({ id: "s1" });
    expect((await post({ ownerId: "u2", recipients: ["a@x.com"], tenantId: "t2", isActive: false })).status).toBe(200);
    expect(owners.handOverSchedule).toHaveBeenCalledWith(expect.objectContaining({ id: "admin" }), "s1", { ownerId: "u2", recipients: ["a@x.com"] });
  });

  it.each([["SCHEDULE_NOT_FOUND", 404], ["SCHEDULE_OWNER_INVALID", 400], ["SCHEDULE_REPORT_HIDDEN", 400], ["REPORT_ACCESS_DENIED", 400], ["RECIPIENTS_REQUIRED", 400]])("explains %s in plain words", async (code, status) => {
    owners.handOverSchedule.mockRejectedValue(new Error(code));
    const response = await post({});
    expect(response.status).toBe(status);
    const body = await response.json();
    expect(body.code).toBe("USER_MESSAGE");
    expect(body.message).not.toContain("_");
  });

  it("marks a file that has other people on its list", () => {
    expect(fileGoesToOthers({ format: "CSV", recipients: ["Me@x.com "] }, "me@x.com")).toBe(false);
    expect(fileGoesToOthers({ format: "CSV", recipients: ["me@x.com", "b@x.com"] }, "me@x.com")).toBe(true);
    expect(fileGoesToOthers({ format: "LINK", recipients: ["b@x.com"] }, "me@x.com")).toBe(false);
  });
  it("takes the person who left off the address list", () => {
    expect(remainingRecipients({ recipients: ["left@x.com", "Boss@x.com"], ownerEmail: "Left@x.com" })).toEqual(["Boss@x.com"]);
    expect(parseRecipients("a@x.com; b@x.com")).toEqual({ emails: ["a@x.com", "b@x.com"], invalid: undefined });
    expect(parseRecipients("a@x.com, nonsense").invalid).toBe("nonsense");
  });

  it("opens the schedules page from the notification", () => {
    expect(resolveNotificationLink({ event: "REPORT_SCHEDULES_PAUSED", count: 2 })).toBe("/dashboard/reports/schedules");
    expect(resolveNotificationLink({ event: "REPORT_SCHEDULE_REJECTED", scheduleId: "s1" })).toBe("/dashboard/reports/schedules");
    expect(resolveNotificationLink({ event: "REPORT_SCHEDULE_APPROVAL", scheduleId: "s1" })).toBe("/dashboard/approvals");
  });
});
