import { beforeEach, describe, expect, it, vi } from "vitest";

// The two open addresses of a form beside the entry itself (audit of January 2027, ATK-03 and ATK-05).
const made = vi.hoisted(() => ({ code: vi.fn(), step: vi.fn(), limited: "", keys: [] as string[] }));
vi.mock("@/lib/repositories/forms-postgres", () => ({ sendPublicFormCode: made.code }));
vi.mock("@/lib/server/crm", () => ({ recordFormProgressEvent: made.step }));
vi.mock("@/lib/server/public-form-context", () => ({ withPublicFormContext: async (_id: string, work: () => unknown) => work() }));
vi.mock("@/lib/server/rate-limit", async () => ({ ...(await vi.importActual<object>("@/lib/server/rate-limit")), checkRateLimit: async ({ key }: { key: string }) => { made.keys.push(key); return { allowed: !made.limited || !key.startsWith(made.limited), remaining: 0, resetSeconds: 60 }; } }));
import { POST as askCode } from "@/app/api/public/forms/[identifier]/code/route";
import { POST as step } from "@/app/api/public/forms/[identifier]/progress/route";
import { codeNeeded } from "@/lib/server/visitor-codes/entry";

type Route = (request: Request, context: { params: Promise<{ identifier: string }> }) => Promise<Response>;
const call = (work: Route, body: unknown, headers: Record<string, string> = {}) => work(new Request("https://crm.example/api/public/forms/form-1/code", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } }), { params: Promise.resolve({ identifier: "form-1" }) });
beforeEach(() => { made.code.mockReset().mockResolvedValue({ challenge: "half" }); made.step.mockReset().mockResolvedValue(undefined); made.limited = ""; made.keys = []; });

describe("asking for a code", () => {
  it("gives the browser's half in the body, sets no cookie and isn't kept", async () => {
    const answer = await call(askCode, { way: "EMAIL", answers: { "lead.email": "a@example.invalid" } });
    expect(answer.status).toBe(200); expect(await answer.json()).toEqual({ challenge: "half" });
    expect(answer.headers.get("set-cookie")).toBeNull(); expect(answer.headers.get("cache-control")).toBe("no-store");
  });
  it("is refused to another site's page, without answers, and beyond the limit of a connection", async () => {
    expect((await call(askCode, { way: "EMAIL", answers: {} }, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await call(askCode, { way: "EMAIL" })).status).toBe(400);
    made.limited = "form-code:from:"; expect((await call(askCode, { way: "EMAIL", answers: {} })).status).toBe(429);
    expect(made.code).not.toHaveBeenCalled();
  });
  it("hands a refusal on with what the page needs", async () => {
    made.code.mockRejectedValue(codeNeeded([{ way: "EMAIL", to: "a@example.invalid" }]));
    const answer = await call(askCode, { way: "EMAIL", answers: {} });
    expect(answer.status).toBe(428); expect(await answer.json()).toMatchObject({ code: "CODE_NEEDED", ways: [{ way: "EMAIL", to: "a@example.invalid" }], message: expect.stringContaining("load it again") });
  });
});

describe("the steps of a visit", () => {
  const visit = { sessionId: "3f0b7a52-6c1e-4f7e-9b1a-0d2c5e8f1a23", tabId: "tab_1" };
  it("are counted per connection, and a stranger never hears that it was too many", async () => {
    await call(step, visit); expect(made.step).toHaveBeenCalledWith("form-1", visit);
    made.step.mockClear(); made.limited = "form-progress:from:";
    const answer = await call(step, visit);
    expect(answer.status).toBe(200); expect(made.step).not.toHaveBeenCalled();
  });
});
