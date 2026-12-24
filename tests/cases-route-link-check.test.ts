import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ requireInternalUser: vi.fn() }));
const cases = vi.hoisted(() => ({ assertCaseLinksVisible: vi.fn(), createCaseForTenant: vi.fn(), listCasesForTenant: vi.fn(), withCreatorAsOwnerIfUnreachable: vi.fn(async (_user: unknown, input: unknown) => input) }));
const access = vi.hoisted(() => ({ canOpenCase: vi.fn(async () => true) }));
vi.mock("@/lib/server/auth", () => auth);
vi.mock("@/lib/repositories/cases-postgres", () => cases);
vi.mock("@/lib/server/case-access", () => access);

import { POST } from "@/app/api/cases/route";

const post = (body: unknown) => POST(new Request("http://localhost/api/cases", { method: "POST", body: JSON.stringify(body) }));

describe("POST /api/cases link check", () => {
  beforeEach(() => {
    auth.requireInternalUser.mockReset().mockResolvedValue({ id: "rep", tenantId: "t1" });
    cases.assertCaseLinksVisible.mockReset().mockResolvedValue(undefined);
    cases.createCaseForTenant.mockReset().mockResolvedValue({ id: "c1", caseNumber: 1 });
  });

  it("creates the case when the linked lead is visible", async () => {
    const response = await post({ subject: "Fee", relatedLeadId: "lead-1" });
    expect(response.status).toBe(200);
    expect(cases.assertCaseLinksVisible).toHaveBeenCalledWith(expect.objectContaining({ id: "rep" }), expect.objectContaining({ relatedLeadId: "lead-1" }));
  });

  it("says when the new case isn't the creator's to open", async () => {
    access.canOpenCase.mockResolvedValueOnce(false);
    expect(await (await post({ subject: "Fee", queueId: "visa" })).json()).toMatchObject({ id: "c1", viewerCanOpen: false });
  });

  it("refuses with 403 and creates nothing when the lead or opportunity can't be opened", async () => {
    cases.assertCaseLinksVisible.mockRejectedValue(new Error("CASE_LINK_NOT_ACCESSIBLE"));
    const response = await post({ subject: "Fee", relatedOpportunityId: "opp-9" });
    expect(response.status).toBe(403);
    expect(cases.createCaseForTenant).not.toHaveBeenCalled();
  });
});
