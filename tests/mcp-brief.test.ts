import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ people: vi.fn() }));
vi.mock("@/lib/server/reports/people", () => ({ visiblePeople: mocks.people }));

import { appBaseUrlString } from "@/lib/app-url";
import { agentSeesMore, MAX_BRIEF, plainBrief, workingDayBefore } from "@/lib/server/mcp/brief";
import { briefModule } from "@/mcp/modules/brief";

const agentOf = (user: any, tools: string[] = ["get_brief_numbers", "leave_brief"]) => ({ kind: "AGENT", tenantId: "t", user, tools, canChange: true }) as any;
const user = (more: Record<string, unknown> = {}, templates: unknown[] = []) => ({ id: "u", tenantId: "t", role: { permissions: { recordAccess: "OWN", ...more } }, permissionTemplates: templates.map((fieldPermissions) => ({ permissions: { fieldPermissions } })) }) as any;

beforeEach(() => mocks.people.mockResolvedValue(new Set(["u"])));

describe("the working day before", () => {
  it("skips days the workspace doesn't work; without hours every day counts", () => {
    // 28 Dec 2026 is a Monday.
    expect(workingDayBefore("2026-12-28", [1, 2, 3, 4, 5, 6])).toBe("2026-12-26");
    expect(workingDayBefore("2026-12-28", [1, 2, 3, 4, 5])).toBe("2026-12-25");
    expect(workingDayBefore("2026-12-28", [])).toBe("2026-12-27");
    expect(workingDayBefore("2026-12-28", [1])).toBe("2026-12-21");
  });
});

describe("the text of a brief", () => {
  it("is one line of plain text", () => {
    expect(plainBrief("First\n\n- call\u200B Asha\u202E\t now\u0000")).toBe("First - call Asha now");
    expect(plainBrief("Won 3 of 4.Next: call Asha, e.g. today")).toBe("Won 3 of 4.Next: call Asha, e.g. today");
  });
  it("holds links to the CRM only", () => {
    const link = `${appBaseUrlString()}/dashboard/leads/abc`;
    expect(plainBrief(`See ${link} first`)).toContain(link);
    for (const address of ["https://elsewhere.invalid/x", "www.elsewhere.invalid", "elsewhere.invalid/login", "javascript://x", `${appBaseUrlString()}.elsewhere.invalid/x`]) expect(() => plainBrief(`See ${address} first`), address).toThrow(/other websites/);
  });
  it("is short, and names nobody it is for", () => {
    const tool = briefModule.tools.find((entry) => entry.name === "leave_brief")!;
    expect(tool.input.safeParse({ text: "x".repeat(MAX_BRIEF + 1) }).success).toBe(false);
    expect(tool.input.safeParse({ text: "x".repeat(30), userId: "somebody" }).success).toBe(false);
    expect(Object.keys(tool.input.shape)).toEqual(["text"]);
  });
});

describe("an agent that sees more than the person", () => {
  it("is found by records, parts of the CRM and hidden fields", async () => {
    expect(await agentSeesMore(agentOf(user()), user())).toBe(false);
    expect(await agentSeesMore(agentOf(user()), user({ modules: { opportunities: "none" } }))).toBe(true);
    expect(await agentSeesMore(agentOf(user()), user({}, [{ lead: { company: "hidden" } }]))).toBe(true);
    expect(await agentSeesMore(agentOf(user({}, [{ lead: { company: "hidden" } }])), user({}, [{ lead: { company: "hidden" } }]))).toBe(false);
    expect(await agentSeesMore(agentOf(user()), user({}, [{ "opportunity:t1": { amount: "hidden" } }]))).toBe(true);
    // Phone and email are taken out of the text instead.
    expect(await agentSeesMore(agentOf(user()), user({}, [{ lead: { phone: "hidden", email: "hidden" } }]))).toBe(false);
    mocks.people.mockResolvedValueOnce(null).mockResolvedValueOnce(new Set(["u"]));
    expect(await agentSeesMore(agentOf(user()), user())).toBe(true);
    mocks.people.mockResolvedValueOnce(new Set(["u", "v"])).mockResolvedValueOnce(new Set(["u"]));
    expect(await agentSeesMore(agentOf(user()), user())).toBe(true);
    mocks.people.mockResolvedValueOnce(new Set(["u"])).mockResolvedValueOnce(null);
    expect(await agentSeesMore(agentOf(user()), user())).toBe(false);
  });

  const typed = (kind: string, id: string, view: boolean) => ({ ...user(), permissionTemplates: [{ permissions: { actions: { [`${kind}:${id}`]: { view, create: true } } } }] });
  it("is found by types whose View is off, unless the agent's template closes them too", async () => {
    for (const kind of ["opportunity", "activity"]) {
      expect(await agentSeesMore(agentOf(user()), typed(kind, "t1", false)), kind).toBe(true);
      expect(await agentSeesMore(agentOf(user()), typed(kind, "t1", true)), kind).toBe(false);
      expect(await agentSeesMore(agentOf(typed(kind, "t1", false)), typed(kind, "t1", false)), kind).toBe(false);
      expect(await agentSeesMore(agentOf(typed(kind, "t2", false)), typed(kind, "t1", false)), kind).toBe(true);
    }
    expect(await agentSeesMore(agentOf(user({ modules: { opportunities: "none" } })), typed("opportunity", "t1", false))).toBe(false);
    const noLeads = { ...user(), permissionTemplates: [{ permissions: { actions: { lead: { view: false } } } }] };
    expect(await agentSeesMore(agentOf(user()), noLeads)).toBe(true);
  });

  it("is found by the tools it reads with: Reports, applications, marketing results", async () => {
    const noReports = user({ modules: { reports: "none" } });
    expect(await agentSeesMore(agentOf(user(), ["leave_brief", "run_report"]), noReports)).toBe(true);
    mocks.people.mockResolvedValue(null);
    const all = (more = {}) => user({ recordAccess: "ALL", ...more });
    expect(await agentSeesMore(agentOf(all(), ["leave_brief", "marketing_results"]), all({ modules: { reports: "none" } }))).toBe(true);
    expect(await agentSeesMore(agentOf(all(), ["leave_brief", "marketing_results"]), all())).toBe(false);
    // Without a tool that reads reports there is nothing of them to pass on.
    expect(await agentSeesMore(agentOf(user()), noReports)).toBe(false);
    expect(await agentSeesMore(agentOf(user({ modules: { applications: { read: true } } })), user())).toBe(true);
  });

  it("is found by a field only one type of its own template opens again", async () => {
    const closed = user({}, [{ opportunity: { amount: "hidden" } }]);
    expect(await agentSeesMore(agentOf(user({}, [{ opportunity: { amount: "hidden" }, "opportunity:t1": { amount: "editable" } }])), closed)).toBe(true);
    expect(await agentSeesMore(agentOf(closed), closed)).toBe(false);
  });
});
