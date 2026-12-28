import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { summarizeAutomationChanges } from "@/app/dashboard/automations-v2/[id]/builder-shared";
import { isOnOpportunityTrigger, needsPublishingAgain, PUBLISHED_FOR_OPPORTUNITY, TRIGGER_TYPES, TRIGGERS_NOTHING_STARTS } from "@/components/automations/trigger-types";
import { aiMarkFor, aiMarkNote, aiMarkOf } from "@/lib/automation-ai-mark";
import { automationRouteError } from "@/lib/server/automation-route-errors";

const repository = vi.hoisted(() => ({ publishAutomationForTenant: vi.fn(), saveAutomationDraftForTenant: vi.fn(), withDraftVersion: vi.fn((row: object) => ({ ...row, draftVersion: "v2" })) }));
vi.mock("@/lib/repositories/automations-postgres", () => repository);
vi.mock("@/lib/server/crm", () => ({ archiveAutomationForTenant: vi.fn(), deleteAutomationForTenant: vi.fn(), getAutomationForTenant: vi.fn(), updateAutomationForTenant: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ requireInternalUser: vi.fn(async () => ({ id: "u", tenantId: "t" })) }));

const answer = async (code: string) => { const response = automationRouteError(new Error(code), "Failed"); return { status: response.status, ...(await response.json()) }; };
const at = { params: Promise.resolve({ id: "a1" }) };
const send = (method: string, body: unknown) => new Request("http://localhost/api/automation-v2/a1", { method, body: JSON.stringify(body) });

describe("what the admin saw is what is published (28 Dec 2026)", () => {
  beforeEach(() => vi.clearAllMocks());
  it("sends the version of the screen along, and never publishes without one", async () => {
    const { POST } = await import("@/app/api/automation-v2/[id]/publish/route");
    repository.publishAutomationForTenant.mockResolvedValue({ id: "a1" });
    expect(await (await POST(send("POST", { notes: "x", version: "v1" }), at)).json()).toEqual({ id: "a1", draftVersion: "v2" });
    await POST(send("POST", {}), at);
    expect(repository.publishAutomationForTenant.mock.calls.map((call) => call[3])).toEqual([{ expected: "v1" }, { expected: "none" }]);
  });
  it("saves a draft against the version it was loaded with", async () => {
    const { PATCH } = await import("@/app/api/automation-v2/[id]/route");
    repository.saveAutomationDraftForTenant.mockResolvedValue({ id: "a1" });
    await PATCH(send("PATCH", { draft: { name: "x" }, version: "v1" }), at);
    expect(repository.saveAutomationDraftForTenant).toHaveBeenCalledWith(expect.anything(), "a1", { name: "x" }, { expected: "v1" });
    repository.saveAutomationDraftForTenant.mockRejectedValue(new Error("AUTOMATION_DRAFT_CHANGED"));
    const refused = await PATCH(send("PATCH", { draft: { name: "x" }, version: "v0" }), at);
    expect([refused.status, await refused.json()]).toEqual([409, expect.objectContaining({ reason: "DRAFT_CHANGED", message: "Somebody changed this draft after you opened it. Reload to see the changes." })]);
  });
});

describe("the mark of an AI app", () => {
  const user = { id: "u1", name: "Asha", changeSource: { kind: "AI_APP", id: "c1", label: "Claude" } } as never;
  it("comes only from how the caller signed in", () => {
    expect(aiMarkFor(user, "2026-12-28T10:00:00.000Z")).toEqual({ app: "Claude", forId: "u1", forName: "Asha", at: "2026-12-28T10:00:00.000Z" });
    expect(aiMarkFor({ id: "u1", name: "Asha" }, "2026-12-28T10:00:00.000Z")).toBeNull();
    expect(aiMarkNote({ app: "Claude", forId: "u1", forName: "Asha", at: "x" })).toBe("Written with Claude, an AI app, for Asha.");
    for (const draft of [null, undefined, {}, { writtenWithAi: "yes" }, { writtenWithAi: { app: "x" } }]) expect(aiMarkOf(draft)).toBeNull();
  });
});

describe("triggers", () => {
  const files = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? files(join(folder, entry.name)) : /\.tsx?$/.test(entry.name) ? [join(folder, entry.name)] : []));
  it("that nothing starts really are started by nothing", () => {
    const code = files("src/lib").filter((file) => !file.includes("/mcp/")).map((file) => readFileSync(file, "utf8")).join("\n");
    for (const type of TRIGGERS_NOTHING_STARTS) expect(code.includes(`"${type}"`) || code.includes(`'${type}'`), type).toBe(false);
  });
  it("that nothing starts are refused in words", async () => {
    expect(await answer("AUTOMATION_TRIGGER_NEVER_STARTS:LEAD_DATE")).toMatchObject({ message: 'Nothing in the CRM starts "Lead specific date" yet, so this automation would never run. Choose another trigger, then publish it.' });
  });
  it("on an opportunity need publishing again, only with a type and without the mark", () => {
    expect(TRIGGER_TYPES.filter((entry) => isOnOpportunityTrigger(entry.value)).map((entry) => entry.scope)).toEqual([...Array(2).fill("activity_opportunity"), ...Array(5).fill("task_opportunity")]);
    const live = { type: "TASK_OVERDUE_ON_OPPORTUNITY", opportunityTypeId: "o1" };
    expect([live, { type: live.type }, { ...live, [PUBLISHED_FOR_OPPORTUNITY]: "2026-12-28" }, { ...live, type: "TASK_OVERDUE_ON_LEAD" }, null].map((trigger) => needsPublishingAgain(trigger))).toEqual([true, false, false, false, false]);
  });
  it("on an opportunity say in the publish window what publishing again does", () => {
    const definition = { name: "x", description: "", trigger: { type: "TASK_CREATED_ON_OPPORTUNITY", opportunityTypeId: "o1" }, workflow: { nodes: [], edges: [] } };
    expect(summarizeAutomationChanges(definition, 1, definition)).toEqual(['It begins to start by itself: "Task created on opportunity" started nothing until now. Messages may go out']);
    expect(summarizeAutomationChanges({ ...definition, trigger: { ...definition.trigger, [PUBLISHED_FOR_OPPORTUNITY]: "2026-12-28" } }, 2, definition)).toEqual(["No changes from what runs now"]);
  });
});
