import { beforeEach, describe, expect, it, vi } from "vitest";
import { peopleActions, signInState, type PersonFound } from "@/lib/platform-people";

const auth = vi.hoisted(() => ({ requirePlatformAdmin: vi.fn() }));
const db = vi.hoisted(() => ({ queryAsSystem: vi.fn(async (_sql: string, _values: unknown[]) => [] as any[]) }));
vi.mock("@/lib/server/auth", () => auth);
vi.mock("@/lib/server/platform-actor", () => ({ requireSavedPlatformAdmin: vi.fn(async () => undefined) }));
vi.mock("@/lib/db/query", async (original) => ({ ...(await original<typeof import("@/lib/db/query")>()), ...db }));

const person = (more: Partial<PersonFound> = {}): PersonFound => ({ id: "u1", name: "Demo Counsellor 1", email: "demo.counsellor1@example.com", role: "Counsellor", workspace: { id: "t1", name: "Demo Institute", suspended: false }, platformAdmin: false, active: true, deleted: false, twoStep: false, mustChangePassword: false, lastSignInAt: null, invitation: null, lockedUntil: null, ...more });
const ask = async (query: string) => { const { GET } = await import("@/app/api/platform-admin/people/route"); return GET(new Request(`http://localhost/api/platform-admin/people?${query}`)); };

describe("why somebody can't sign in", () => {
  it("names the first thing that stops them", () => {
    const label = (more: Partial<PersonFound>) => signInState(person(more)).label;
    expect(label({})).toBe("Can sign in");
    expect(label({ active: false, deleted: true })).toBe("Deleted");
    expect(label({ active: false, invitation: "PENDING" })).toBe("Switched off");
    expect(label({ workspace: { id: "t1", name: "Demo", suspended: true }, mustChangePassword: true })).toBe("Workspace suspended");
    expect(label({ invitation: "PENDING" })).toBe("Invited");
    expect(label({ invitation: "EXPIRED" })).toBe("Invitation ran out");
    // Somebody who has signed in since then doesn't need the old invitation.
    expect(label({ invitation: "EXPIRED", lastSignInAt: "2026-12-01T00:00:00Z" })).toBe("Can sign in");
    expect(label({ mustChangePassword: true })).toBe("Has to choose a password");
    expect(signInState(person({ twoStep: true })).help).toContain("authenticator");
    expect(label({ lockedUntil: "2027-01-01T10:00:00Z" })).toBe("Locked");
    expect(signInState(person({ lockedUntil: "2027-01-01T10:00:00Z" })).help).toMatch(/Unlock/);
    // What an unlock doesn't help with comes first.
    expect(label({ lockedUntil: "2027-01-01T10:00:00Z", active: false })).toBe("Switched off");
  });
});

describe("GET /api/platform-admin/people", () => {
  beforeEach(() => { vi.clearAllMocks(); auth.requirePlatformAdmin.mockResolvedValue({ id: "p1", isPlatformAdmin: true }); });

  it("is for platform admins only", async () => {
    auth.requirePlatformAdmin.mockRejectedValue(new Error("FORBIDDEN"));
    expect((await ask("search=demo")).status).toBe(403);
    expect(db.queryAsSystem).not.toHaveBeenCalled();
  });

  it("wants three letters, and reads a typed % as a letter", async () => {
    expect((await ask("search=%20ab%20")).status).toBe(400);
    expect(db.queryAsSystem).not.toHaveBeenCalled();
    expect((await ask(`search=${encodeURIComponent("50%_x")}`)).status).toBe(200);
    expect(db.queryAsSystem.mock.calls[0]![1][0]).toBe("%50\\%\\_x%");
  });

  it("says when there are more, and never sends what isn't shown", async () => {
    db.queryAsSystem.mockResolvedValueOnce(Array.from({ length: 51 }, (_, index) => ({ id: `u${index}`, name: "Demo", email: `demo${index}@example.com`, status: "ACTIVE", tenantId: "t1", workspaceName: "Demo", workspaceStatus: "ACTIVE", password: "x", phone: "1" })));
    const body = await (await ask("search=demo")).json();
    expect([body.people.length, body.more]).toEqual([50, true]);
    expect(Object.keys(body.people[0]).sort()).toEqual(["active", "deleted", "email", "id", "invitation", "lastSignInAt", "lockedUntil", "mustChangePassword", "name", "platformAdmin", "role", "twoStep", "workspace"]);
  });
});

describe("what Super Admin can do for somebody", () => {
  it("offers an invitation only while it can still be used, and a reset only when two-factor is on", () => {
    expect(peopleActions(person({ invitation: "EXPIRED" }))).toEqual({ resendInvitation: true, resetTwoFactor: false, unlock: false });
    expect(peopleActions(person({ invitation: "REVOKED" })).resendInvitation).toBe(true);
    for (const more of [{ invitation: null }, { invitation: "ACCEPTED" }, { invitation: "PENDING", active: false }, { invitation: "PENDING", workspace: { id: "t1", name: "Demo", suspended: true } }] as Partial<PersonFound>[]) {
      expect(peopleActions(person(more)).resendInvitation).toBe(false);
    }
    expect(peopleActions(person({ twoStep: true })).resetTwoFactor).toBe(true);
    // Unlock is for anybody who is locked: also another Super Admin, and an account without a workspace.
    const lockedUntil = "2027-01-01T10:00:00Z";
    for (const more of [{}, { platformAdmin: true }, { workspace: null }] as Partial<PersonFound>[]) expect(peopleActions(person({ lockedUntil, ...more })).unlock).toBe(true);
    expect(peopleActions(person({ lockedUntil, deleted: true, active: false })).unlock).toBe(false);
  });

  it("offers nothing for a Super Admin, a deleted person or an account without a workspace", () => {
    for (const more of [{ platformAdmin: true }, { deleted: true }, { workspace: null }] as Partial<PersonFound>[]) {
      expect(peopleActions(person({ twoStep: true, invitation: "PENDING", ...more }))).toEqual({ resendInvitation: false, resetTwoFactor: false, unlock: false });
    }
  });
});
