import { beforeEach, describe, expect, it, vi } from "vitest";

// F06 fix (WP05): the impersonation token used to come back in the JSON body for the client to
// store (sessionStorage/js-cookie) and re-apply itself. It's now set as the same HttpOnly
// session cookie a normal login uses; the client never sees the raw value.
const authMocks = vi.hoisted(() => ({ requirePlatformAdmin: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ requirePlatformAdmin: authMocks.requirePlatformAdmin }));

const adminMocks = vi.hoisted(() => ({ impersonateTenantUser: vi.fn() }));
vi.mock("@/lib/server/admin", () => ({ impersonateTenantUser: adminMocks.impersonateTenantUser }));

const privilegedActionMocks = vi.hoisted(() => ({
  isPrivilegedActionApprovalRequired: vi.fn().mockResolvedValue(false),
  createPrivilegedActionRequest: vi.fn(),
}));
vi.mock("@/lib/server/privileged-actions", () => privilegedActionMocks);

beforeEach(() => {
  vi.clearAllMocks();
  privilegedActionMocks.isPrivilegedActionApprovalRequired.mockResolvedValue(false);
  authMocks.requirePlatformAdmin.mockResolvedValue({ id: "admin-1", isImpersonating: false });
  adminMocks.impersonateTenantUser.mockResolvedValue({
    token: "impersonation-token",
    user: { id: "target-user", email: "target@example.invalid" },
    expiresInSeconds: 14400,
  });
});

function request(body: object) {
  return new Request("http://localhost/api/platform-admin/impersonate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/platform-admin/impersonate", () => {
  it("sets the impersonation session as an HttpOnly cookie and never returns the token in the JSON body", async () => {
    const { POST } = await import("@/app/api/platform-admin/impersonate/route");
    const response = await POST(request({ userId: "target-user", tenantId: "tenant-1", reason: "Support ticket #42" }));

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.user).toMatchObject({ id: "target-user" });
    expect(body.token).toBeUndefined();

    const cookie = response.cookies.get("token");
    expect(cookie).toBeDefined();
    expect(cookie!.httpOnly).toBe(true);
    expect(cookie!.value).toBe("impersonation-token");
  });

  // Audit Jan 2027, AUTH-03: the visit remembers the admin's own session, which is what leaving it goes back to.
  it("starts the visit from the admin's own session and passes the request's address", async () => {
    authMocks.requirePlatformAdmin.mockResolvedValue({ id: "admin-1", isImpersonating: false, sessionId: "admin-session-1" });
    const { POST } = await import("@/app/api/platform-admin/impersonate/route");
    const response = await POST(new Request("http://localhost/api/platform-admin/impersonate", {
      method: "POST", headers: { "Content-Type": "application/json", "x-forwarded-for": "203.0.113.9", "user-agent": "Test browser" },
      body: JSON.stringify({ userId: "target-user", tenantId: "tenant-1", reason: "Support ticket #42" }),
    }));
    expect(response.status).toBe(200);
    expect(adminMocks.impersonateTenantUser).toHaveBeenCalledWith("admin-1", "tenant-1", "target-user", "Support ticket #42", { sessionId: "admin-session-1", ipAddress: "203.0.113.9", userAgent: "Test browser" });
  });

  it("refuses a second visit from inside a support session, so the way back is never replaced", async () => {
    authMocks.requirePlatformAdmin.mockResolvedValue({ id: "admin-1", isImpersonating: true, sessionId: "support-session-1" });
    const { POST } = await import("@/app/api/platform-admin/impersonate/route");
    const response = await POST(request({ userId: "target-user", tenantId: "tenant-1", reason: "Support ticket #42" }));
    expect(response.status).toBe(403);
    expect(adminMocks.impersonateTenantUser).not.toHaveBeenCalled();
    expect(response.cookies.get("token")).toBeUndefined();
  });

  it("does not set a cookie when the action is pending approval instead of executed", async () => {
    privilegedActionMocks.isPrivilegedActionApprovalRequired.mockResolvedValueOnce(true);
    privilegedActionMocks.createPrivilegedActionRequest.mockResolvedValueOnce({ id: "request-1" });

    const { POST } = await import("@/app/api/platform-admin/impersonate/route");
    const response = await POST(request({ userId: "target-user", tenantId: "tenant-1", reason: "Needs approval" }));

    const body = await response.json();
    expect(body.pendingApproval).toBe(true);
    expect(response.cookies.get("token")).toBeUndefined();
    expect(adminMocks.impersonateTenantUser).not.toHaveBeenCalled();
  });
});
