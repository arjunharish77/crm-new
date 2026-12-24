import { beforeEach, describe, expect, it, vi } from "vitest";

// Release review, 24 Dec 2026: the check answers "does this email or phone number already exist here?"
// without saving anything, so each person gets a limit that typing a lead never reaches.
const auth = vi.hoisted(() => ({ requireCurrentUser: vi.fn() }));
vi.mock("@/lib/server/auth", () => auth);
const limits = vi.hoisted(() => ({ checkRateLimit: vi.fn() }));
vi.mock("@/lib/server/rate-limit", async (original) => ({ ...(await original<object>()), ...limits }));
const check = vi.hoisted(() => ({ checkDuplicateLead: vi.fn() }));
vi.mock("@/lib/server/lead-duplicate-check", () => check);

import { POST } from "@/app/api/leads/duplicate-check/route";

const request = () => new Request("http://localhost/api/leads/duplicate-check", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "asha@mail.example" }) });
const allowed = { allowed: true, remaining: 10, resetSeconds: 60 };

beforeEach(() => {
  auth.requireCurrentUser.mockReset().mockResolvedValue({ id: "u1", tenantId: "t1" });
  limits.checkRateLimit.mockReset().mockResolvedValue(allowed);
  check.checkDuplicateLead.mockReset().mockResolvedValue({ fields: ["email"], rules: [], leads: [], hiddenMatch: false });
});

describe("POST /api/leads/duplicate-check", () => {
  it("counts each check against the person, by the minute and by the hour", async () => {
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(limits.checkRateLimit.mock.calls.map(([options]) => options)).toEqual([
      { key: "lead-duplicate-check:t1:u1:minute", limit: 120, windowSeconds: 60 },
      { key: "lead-duplicate-check:t1:u1:hour", limit: 1500, windowSeconds: 3600 },
    ]);
    expect(check.checkDuplicateLead).toHaveBeenCalledTimes(1);
  });

  it.each(["minute", "hour"])("answers 429 without looking anything up once the %s limit is passed", async (name) => {
    limits.checkRateLimit.mockImplementation(async ({ key }: { key: string }) => (key.endsWith(name) ? { allowed: false, remaining: 0, resetSeconds: 42 } : allowed));
    const response = await POST(request());
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("42");
    expect(check.checkDuplicateLead).not.toHaveBeenCalled();
  });
});
