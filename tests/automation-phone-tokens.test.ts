import { beforeEach, describe, expect, it, vi } from "vitest";

const queryMock = vi.fn();
const queryOneMock = vi.fn();
const executeMock = vi.fn();
const invokeAppAction = vi.fn(async (..._args: unknown[]) => ({}));
const safeOutboundFetch = vi.fn(async (..._args: any[]) => ({ status: 200, ok: true, headers: new Headers(), text: "", truncated: false }));

vi.mock("@/lib/db/query", () => ({ query: queryMock, queryOne: queryOneMock, execute: executeMock, queryAsSystem: queryMock, queryOneAsSystem: queryOneMock, executeAsSystem: executeMock }));
vi.mock("@/lib/db/transaction", () => ({ withTransaction: vi.fn(async (_u, cb) => cb(undefined)), withAdvisoryLock: vi.fn(async (_c, _k, cb) => cb()) }));
vi.mock("@/lib/repositories/marketplace-postgres", () => ({ invokeAppAction }));
vi.mock("@/lib/server/safe-fetch", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/safe-fetch")>()), safeOutboundFetch }));

async function run(nodeData: Record<string, unknown>, record: Record<string, unknown>) {
  const { executeAutomationWorkflow } = await import("@/lib/repositories/automations-postgres");
  await executeAutomationWorkflow(
    { id: "user-1", tenantId: "tenant-1" },
    { id: "automation-1", workflow: { nodes: [{ id: "n", data: nodeData }], edges: [] } },
    "LEAD", "lead-1", record, "LIVE", { startNodeIds: ["n"] },
  );
}

describe("automation field updates re-score the lead", () => {
  it("update_lead recomputes the rule score after the write", async () => {
    queryMock.mockReset().mockImplementation(async (sql: string) => (String(sql).includes('"LeadScoringRule"') ? [{ fieldKey: "company", operator: "IS_SET", value: null, scoreChange: 25 }] : []));
    queryOneMock.mockReset().mockImplementation(async (sql: string) => (String(sql).includes('select * from "Lead"') ? { id: "lead-1", company: "Acme", score: 0 } : null));
    await run({ type: "update_lead", field: "company", value: "Acme" }, { id: "lead-1", company: null });
    const scoreWrite = queryMock.mock.calls.find(([sql]) => String(sql).includes('update "Lead" set score'));
    expect(scoreWrite?.[1]).toEqual([25, "tenant-1", "lead-1"]);
  });
});

describe("automation phone tokens", () => {
  beforeEach(() => {
    queryMock.mockReset().mockResolvedValue([]);
    queryOneMock.mockReset().mockResolvedValue(null);
    executeMock.mockReset().mockResolvedValue(undefined);
    invokeAppAction.mockClear();
  });

  it("call_app_action resolves full-string phone tokens exactly and the bare token in the step format", async () => {
    await run(
      { type: "call_app_action", appId: "app", actionKey: "act", phoneFormat: "DIGITS", input: { to: "{{lead.phone.e164}}", cc: "{{lead.phone.countryCodeDigits}}", name: "{{name}}", bare: "{{phone}}" } },
      { id: "lead-1", name: "Asha", phone: "+919876543210" },
    );
    expect(invokeAppAction).toHaveBeenCalledTimes(1);
    expect(invokeAppAction.mock.calls[0][3]).toEqual({ to: "+919876543210", cc: "91", name: "Asha", bare: "919876543210" });
  });

  // Old parked minor (final-review messaging M-9): the bare token threw on a number that needs review,
  // which stopped the run before the action was called.
  it("call_app_action sends a phone that needs review as stored instead of failing the step", async () => {
    await run(
      { type: "call_app_action", appId: "app", actionKey: "act", phoneFormat: "DIGITS", input: { bare: "{{phone}}", viaLead: "{{lead.phone}}", name: "{{name}}" } },
      { id: "lead-1", name: "Asha", phone: "98765 (old office line)", phoneReviewReason: "INVALID" },
    );
    expect(invokeAppAction).toHaveBeenCalledTimes(1);
    expect(invokeAppAction.mock.calls[0][3]).toEqual({ bare: "98765 (old office line)", viaLead: "98765 (old office line)", name: "Asha" });
  });

  it("a prototype key such as {{constructor}} is not treated as a phone token", async () => {
    await run({ type: "call_app_action", appId: "app", actionKey: "act", input: { a: "{{constructor}}", b: "{{toString}}" } }, { id: "lead-1", phone: "+919876543210" });
    const input = invokeAppAction.mock.calls[0][3] as Record<string, unknown>;
    expect(typeof input.a).not.toBe("function");
    expect(typeof input.b).not.toBe("function");
  });

  it("the webhook step adds phoneFormats siblings and keeps the step format", async () => {
    safeOutboundFetch.mockClear();
    await run({ type: "webhook", url: "https://hook.example/x", phoneFormat: "E164" }, { id: "lead-1", phone: "+919876543210" });
    const body = JSON.parse(safeOutboundFetch.mock.calls[0][1].body);
    expect(body.record.phone).toBe("+919876543210");
    expect(body.record.phoneFormats.digits).toBe("919876543210");
  });

  describe("message steps", () => {
    const queueCommunicationForTenant = vi.fn(async (..._args: unknown[]) => ({ id: "outbox-1" }));
    beforeEach(() => {
      queueCommunicationForTenant.mockClear();
      vi.doMock("@/lib/server/communications", () => ({ queueCommunicationForTenant }));
      queryOneMock.mockImplementation(async (sql: string) => {
        if (String(sql).includes('select phone from "User"')) return { phone: "+919000000001" };
        if (String(sql).includes('select name from "User"')) return { name: "Ravi" };
        return null;
      });
    });

    it("an SMS step merges lead and owner tokens, owner phone in the workspace format", async () => {
      await run(
        { type: "send_email", channel: "SMS", message: "Hi {{lead.name}}, your counsellor is on {{owner.phone}}", fallbackChannel: "SMS", fallbackMessage: "Hi {{lead.name}}, {{lead.unknown}}" },
        { id: "lead-1", name: "Asha", phone: "+919876543210", ownerId: "owner-1" },
      );
      const input = queueCommunicationForTenant.mock.calls[0][1] as any;
      expect(input.body).toBe("Hi Asha, your counsellor is on +91-9000000001");
      expect(input.fallback.body).toBe("Hi Asha, {{lead.unknown}}");
    });

    it("an email step sends plain text: body values are not html-escaped, the subject loses line breaks", async () => {
      await run(
        { type: "send_email", channel: "EMAIL", subject: "For {{lead.name}} / {{lead.company}}", message: "<p>Hello {{lead.name}} of {{lead.company}}</p>" },
        { id: "lead-1", name: "<b>", email: "a@x.test", company: "Acme & Co\r\nBcc: x" },
      );
      const input = queueCommunicationForTenant.mock.calls[0][1] as any;
      expect(input.body).toBe("<p>Hello <b> of Acme & Co\r\nBcc: x</p>");
      expect(input.subject).toBe("For <b> / Acme & CoBcc: x");
    });
  });
});
