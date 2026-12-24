import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ assertCaseOpenable: vi.fn(), submit: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ requireInternalUser: async () => ({ id: "u1", tenantId: "t1" }) }));
vi.mock("@/lib/server/case-access", () => ({ assertCaseOpenable: mocks.assertCaseOpenable }));
vi.mock("@/lib/repositories/knowledge-base-postgres", () => ({ submitKnowledgeBaseArticleFeedback: mocks.submit }));

import { POST } from "@/app/api/knowledge-base/articles/[id]/feedback/route";

const post = (body: unknown) => POST(new Request("http://localhost/x", { method: "POST", body: JSON.stringify(body) }), { params: Promise.resolve({ id: "a1" }) });

describe("article feedback on a case", () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it("refuses a case the person can't open and saves nothing", async () => {
    mocks.assertCaseOpenable.mockRejectedValue(new Error("CASE_NOT_FOUND"));
    expect((await post({ isHelpful: true, caseId: "c1" })).status).toBe(400);
    expect(mocks.submit).not.toHaveBeenCalled();
  });

  it("saves for a case they can open, and without a case", async () => {
    mocks.assertCaseOpenable.mockResolvedValue(undefined);
    expect((await post({ isHelpful: true, caseId: "c1" })).status).toBe(200);
    expect((await post({ isHelpful: false })).status).toBe(200);
    expect(mocks.submit).toHaveBeenCalledTimes(2);
    expect(mocks.assertCaseOpenable).toHaveBeenCalledTimes(1);
  });
});
