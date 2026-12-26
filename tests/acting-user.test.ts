import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Old parked minor (phase A security M2): background jobs rebuilt the person they act as without the
// two-factor gate, so a platform admin who had not turned two-factor on kept platform powers in jobs.

const repoMocks = vi.hoisted(() => ({ getCurrentUserById: vi.fn() }));
vi.mock("@/lib/repositories/auth-admin-postgres", () => repoMocks);

import { getActingUserById } from "@/lib/server/acting-user";
import { isPlatformAdminMfaPending, platformAdminMfaWaived } from "@/lib/server/platform-admin-mfa";

beforeEach(() => {
  repoMocks.getCurrentUserById.mockReset();
  vi.unstubAllEnvs();
});

describe("getActingUserById", () => {
  it("makes a platform admin without two-factor an ordinary user, as a request does", async () => {
    repoMocks.getCurrentUserById.mockResolvedValue({ id: "u1", tenantId: "t1", isPlatformAdmin: true, mfaEnabled: false, isTenantAdmin: false });
    await expect(getActingUserById("u1")).resolves.toMatchObject({ id: "u1", isPlatformAdmin: false, platformAdminMfaPending: true, isTenantAdmin: false });
  });

  it("keeps a platform admin who has two-factor on", async () => {
    repoMocks.getCurrentUserById.mockResolvedValue({ id: "u1", tenantId: null, isPlatformAdmin: true, mfaEnabled: true });
    await expect(getActingUserById("u1")).resolves.toMatchObject({ isPlatformAdmin: true });
  });

  it("returns everyone else, and a missing account, unchanged", async () => {
    const rep = { id: "u2", tenantId: "t1", isPlatformAdmin: false, mfaEnabled: false, status: "INACTIVE" };
    repoMocks.getCurrentUserById.mockResolvedValue(rep);
    await expect(getActingUserById("u2")).resolves.toBe(rep);
    repoMocks.getCurrentUserById.mockResolvedValue(null);
    await expect(getActingUserById("gone")).resolves.toBeNull();
  });

  it("waives the gate only outside production, with the development switch", async () => {
    repoMocks.getCurrentUserById.mockResolvedValue({ id: "u1", tenantId: null, isPlatformAdmin: true, mfaEnabled: false });
    vi.stubEnv("ALLOW_PLATFORM_ADMIN_WITHOUT_MFA", "true");
    vi.stubEnv("NODE_ENV", "development");
    expect(platformAdminMfaWaived()).toBe(true);
    await expect(getActingUserById("u1")).resolves.toMatchObject({ isPlatformAdmin: true });
    vi.stubEnv("NODE_ENV", "production");
    expect(isPlatformAdminMfaPending({ isPlatformAdmin: true, mfaEnabled: false })).toBe(true);
    await expect(getActingUserById("u1")).resolves.toMatchObject({ isPlatformAdmin: false });
  });
});

describe("background jobs act as the gated user", () => {
  const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");
  // Every job that reads a person again to act as them. A request (auth.ts) and leaving
  // impersonation (which checks the admin row itself) are the only readers of the raw user.
  const JOB_FILES = [
    "src/lib/server/exports.ts",
    "src/lib/server/crm.ts",
    "src/lib/server/marketing-communications.ts",
    "src/lib/server/marketing-journeys.ts",
    "src/lib/repositories/applications-postgres.ts",
    "src/lib/repositories/report-schedules-postgres.ts",
    "src/lib/server/communication-audience-expansion.ts",
    "src/lib/server/manual-email.ts",
    "src/lib/server/telephony-webhook.ts",
    "src/lib/server/note-mentions.ts",
    "src/lib/server/report-schedule-owners.ts",
    "src/lib/server/reports/calls/email.ts",
    "src/lib/server/comm-email-routing-send.ts",
  ];

  it.each(JOB_FILES)("%s", (path) => {
    const code = read(path).split("\n").filter((line) => !line.trim().startsWith("//")).join("\n");
    expect(code).toContain("getActingUserById(");
    expect(code).not.toContain("getCurrentUserById(");
  });

  it("the request path uses the same rule", () => {
    expect(read("src/lib/server/auth.ts")).toContain("isPlatformAdminMfaPending(user)");
  });
});
