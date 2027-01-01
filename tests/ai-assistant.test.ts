import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// These tests exercise model-scoring behaviour, which is off by default.
beforeAll(() => { vi.stubEnv("MODEL_SCORING_ENABLED", "true"); });
afterAll(() => { vi.unstubAllEnvs(); });

const state = vi.hoisted(() => ({
  settings: null as any,
  templates: [] as any[],
  usageLogs: [] as any[],
  leads: [] as any[],
  users: [] as any[],
  scores: [] as any[],
  moduleEnabled: true,
}));

// Who hears of the month's limit. "VoiceProviderAlert" gives each level once.
const alerts = vi.hoisted(() => ({ sent: new Set<string>(), createUserNotification: vi.fn(async (_note: any) => undefined) }));
vi.mock("@/lib/server/notifications", () => ({ createUserNotification: alerts.createUserNotification }));
vi.mock("@/lib/server/voice-providers", () => ({ tenantAdminIds: vi.fn(async () => ["admin-1"]) }));

function resetState() {
  alerts.sent.clear();
  state.settings = null;
  state.templates = [];
  state.usageLogs = [];
  state.leads = [];
  state.users = [];
  state.scores = [];
  state.moduleEnabled = true;
}
resetState();

vi.mock("@/lib/db/query", () => ({
  // Identity passthrough -- this fake simulates real storage/retrieval round-trips (see
  // `execute` below, which pushes params straight into in-memory state read back later), so it
  // must not stringify jsonb-array params the way the real jsonbParam does; that serialization
  // behavior itself is verified separately (a pure function, tested directly + against real
  // Postgres, not the concern of this file's fake DB).
  jsonbParam: (v: unknown) => v,
  query: vi.fn(async (sql: string, params: any[] = []) => {
    if (sql.includes('from "AiPromptTemplate"')) {
      return state.templates.filter((t) => t.tenantId === params[0]);
    }
    if (sql.includes('select "userId", count(*)') || sql.includes('select module, count(*)')) {
      return [];
    }
    if (sql.includes('from "Activity"') || sql.includes('from "Task"') || sql.includes('from "Note"') || sql.includes('from "EmailLog"') || sql.includes('from "CommunicationOutbox"')) {
      return [];
    }
    if (sql.includes('from "RecordScore"')) {
      return state.scores.filter((s) => s.recordId === params[2]);
    }
    if (sql.includes('from "AiUsageLog"') && sql.includes("select id,")) {
      return state.usageLogs;
    }
    return [];
  }),
  queryOne: vi.fn(async (sql: string, params: any[] = []) => {
    if (sql.includes('from "AiProviderSettings"')) {
      return state.settings && state.settings.tenantId === params[0] ? state.settings : null;
    }
    if (sql.includes('from "AiPromptTemplate"') && sql.includes('"isActive" = true')) {
      const rows = state.templates.filter((t) => t.tenantId === params[0] && t.key === params[1] && t.isActive);
      return rows.sort((a, b) => b.version - a.version)[0] ?? null;
    }
    if (sql.includes('max(version) as version from "AiPromptTemplate"')) {
      const rows = state.templates.filter((t) => t.tenantId === params[0] && t.key === params[1]);
      return { version: rows.length ? Math.max(...rows.map((r) => r.version)) : null };
    }
    if (sql.includes('from "AiPromptTemplate" where id = $1')) {
      return state.templates.find((t) => t.id === params[0]) ?? null;
    }
    if (sql.includes('select * from "Lead"') || sql.includes('select * from "Opportunity"')) {
      // F03 fix (WP04): this lookup can now include an OWN/TEAM record-scope clause (see
      // record-scope.ts), which pushes extra bound values BEFORE the entity id -- always the
      // LAST parameter regardless of how many scope values preceded it.
      return state.leads.find((l) => l.tenantId === params[0] && l.id === params[params.length - 1]) ?? null;
    }
    if (sql.includes('select name, email from "User"')) {
      return state.users.find((u) => u.id === params[0]) ?? null;
    }
    if (sql.includes('as "daySettled"')) {
      // What the limits count (ai-spend.ts): SUCCESS and FAILED rows with a cost; a row still in
      // flight (FAILED with the marker) is the reservation of a request running now.
      const [tenantId, dayStart, monthStart] = params;
      const counted = state.usageLogs.filter((log) => log.tenantId === tenantId && ["SUCCESS", "FAILED"].includes(log.status) && log.createdAt >= monthStart);
      const inFlight = (log: any) => log.status === "FAILED" && log.errorMessage === "AI_REQUEST_IN_PROGRESS";
      const sum = (rows: any[]) => String(rows.reduce((total, log) => total + (Number(log.estimatedCostUsd) || 0), 0));
      return {
        daySettled: sum(counted.filter((log) => log.createdAt >= dayStart && !inFlight(log))),
        dayInFlight: sum(counted.filter((log) => log.createdAt >= dayStart && inFlight(log))),
        monthSettled: sum(counted.filter((log) => !inFlight(log))),
        monthInFlight: sum(counted.filter(inFlight)),
      };
    }
    if (sql.includes('insert into "VoiceProviderAlert"')) {
      const key = JSON.stringify(params.slice(1));
      if (alerts.sent.has(key)) return null;
      alerts.sent.add(key);
      return { id: params[0] };
    }
    if (sql.includes('as "refusedToday"')) {
      return { refusedToday: String(state.usageLogs.filter((log) => log.status === "BLOCKED_BUDGET").length), latest: state.usageLogs.at(-1)?.status === "BLOCKED_BUDGET" ? state.usageLogs.at(-1).errorMessage : null };
    }
    if (sql.includes('count(*) as requests, coalesce(sum')) {
      return { requests: state.usageLogs.length, tokensIn: 0, tokensOut: 0, cost: 0, avgLatencyMs: 0, failures: 0 };
    }
    return null;
  }),
  execute: vi.fn(async (sql: string, params: any[] = []) => {
    if (sql.includes('insert into "AiProviderSettings"')) {
      const existingSecret = state.settings?.secretConfig ?? {};
      const submittedSecret = params[5] && typeof params[5] === "object" ? params[5] : {};
      const preservedSecret = Object.keys(submittedSecret).length === 0 ? existingSecret : submittedSecret;
      state.settings = {
        tenantId: params[0], enabled: params[1], providerMode: params[2], endpointUrl: params[3], model: params[4],
        secretConfig: preservedSecret, maxTokensPerRequest: params[6], timeoutMs: params[7],
        dailySpendLimitUsd: params[8], monthlySpendLimitUsd: params[9], allowedModules: params[10],
        approvalRequiredForExternalSends: params[11],
      };
    }
    if (sql.includes('insert into "AiPromptTemplate"') && sql.includes("values ($1,$2,$3,$4,$5,$6,$7,$8,$9,true")) {
      state.templates.push({
        id: params[0], tenantId: params[1], key: params[2], name: params[3], version: params[4], template: params[5],
        variables: params[6], allowedContextFields: params[7], blockedFields: params[8], isActive: true,
      });
    }
    if (sql.includes('insert into "AiPromptTemplate"') && sql.includes("'[]','[]','[]',true")) {
      // Built-in template lazy-provisioning insert
      if (!state.templates.some((t) => t.tenantId === params[1] && t.key === params[2] && t.version === 1)) {
        state.templates.push({ id: params[0], tenantId: params[1], key: params[2], name: params[3], version: 1, template: params[4], variables: [], allowedContextFields: [], blockedFields: [], isActive: true });
      }
    }
    if (sql.includes('update "AiPromptTemplate" set "isActive"')) {
      const template = state.templates.find((t) => t.id === params[4]);
      if (template) template.isActive = params[0];
    }
    if (sql.includes('insert into "AiUsageLog"') || sql.includes('update "AiUsageLog"')) writeUsageLog(sql, params);
    return 1;
  }),
}));

// The two shapes of usage row: the old full insert (refusals) and the reservation that is settled later.
function writeUsageLog(sql: string, params: any[]) {
  if (sql.includes('update "AiUsageLog"')) {
    const row = state.usageLogs.find((log) => log.tenantId === params[0] && log.id === params[1]);
    if (row) Object.assign(row, { status: params[2], tokensIn: params[3], tokensOut: params[4], estimatedCostUsd: params[5], latencyMs: params[6], errorMessage: params[7] });
  } else if (sql.includes('"tokensIn"')) {
    state.usageLogs.push({
      id: params[0], tenantId: params[1], userId: params[2], module: params[3], promptTemplateKey: params[4],
      entityType: params[5], entityId: params[6], tokensIn: params[7], tokensOut: params[8],
      estimatedCostUsd: params[9], latencyMs: params[10], status: params[11], errorMessage: params[12], createdAt: params[13],
    });
  } else {
    state.usageLogs.push({
      id: params[0], tenantId: params[1], userId: params[2], module: params[3], promptTemplateKey: params[4],
      entityType: params[5], entityId: params[6], estimatedCostUsd: params[7], status: params[8], errorMessage: params[9], createdAt: params[10],
    });
  }
}

// The check-and-reserve step runs in a transaction under the workspace's lock (ai-spend.ts). Here the
// "transaction" writes straight into the same in-memory rows; the lock itself is checked on a real
// database (scripts/owner-answers-smoke.ts).
const lockMock = vi.hoisted(() => ({ keys: [] as string[] }));
vi.mock("@/lib/db/transaction", () => ({
  withTransaction: vi.fn(async (_context: unknown, fn: (tx: { query: (sql: string, params?: any[]) => Promise<{ rows: any[] }> }) => Promise<unknown>) =>
    fn({
      query: async (sql: string, params: any[] = []) => {
        if (sql.includes("pg_advisory_xact_lock")) lockMock.keys.push(String(params[0]));
        if (sql.includes('insert into "AiUsageLog"')) writeUsageLog(sql, params);
        return { rows: [] };
      },
    })),
}));

const createAuditLogMock = vi.fn(async () => undefined);
vi.mock("@/lib/server/crm", () => ({ createAuditLog: createAuditLogMock }));

vi.mock("@/lib/server/module-entitlements", () => ({
  assertModuleEnabled: vi.fn(async (tenantId: string, moduleKey: string) => {
    if (!state.moduleEnabled) throw new Error(`MODULE_DISABLED:${moduleKey}`);
  }),
  assertTenantModule: vi.fn(async (user: { isPlatformAdmin?: boolean }, moduleKey: string) => {
    if (!state.moduleEnabled && !user.isPlatformAdmin) throw new Error(`MODULE_DISABLED:${moduleKey}`);
  }),
}));

const queueCommunicationForTenantMock = vi.fn(async () => ({ id: "outbox-1", status: "QUEUED" }));
vi.mock("@/lib/server/communications", () => ({
  queueCommunicationForTenant: queueCommunicationForTenantMock,
  renderTemplate: (text: string, tokens: Record<string, unknown> = {}) => text.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_m, key) => String(tokens[key] ?? "")),
}));

// F07 fix (WP06): these tests use fetch mocks against fake hostnames (ai.example.com) that
// don't resolve via real DNS -- the SSRF guard's own correctness is covered by
// outbound-request-guard.test.ts; here it's mocked out so these unit tests stay isolated from
// real network/DNS behavior, consistent with everything else already mocked in this file.
vi.mock("@/lib/server/outbound-request-guard", () => ({
  assertSafeOutboundUrl: vi.fn(async () => undefined),
  resolveSafeOutboundDestination: vi.fn(async (raw: string) => ({ url: new URL(raw), hostname: new URL(raw).hostname, addresses: [{ address: "93.184.216.34", family: 4 as const }] })),
  UnsafeDestinationError: class extends Error {},
}));

const createPrivilegedActionRequestMock = vi.fn(async () => ({ id: "request-1" }));
vi.mock("@/lib/server/privileged-actions", () => ({
  createPrivilegedActionRequest: createPrivilegedActionRequestMock,
}));

const executeReportQueryForTenantMock = vi.fn(async () => ({ rows: [{ name: "Alice" }] }));
vi.mock("@/lib/server/reporting-query", () => ({
  getReportQueryCatalog: () => ({ lead: ["name", "source"] }),
  executeReportQueryForTenant: executeReportQueryForTenantMock,
}));

const getRecordContactAddressesMock = vi.fn(async () => ({ emails: ["alice@example.com"], phones: ["+919876543210"] }));
vi.mock("@/lib/server/record-contacts", () => ({
  getRecordContactAddresses: getRecordContactAddressesMock,
  recipientMatchesRecord: (_channel: string, recipient: string, contacts: { emails: string[]; phones: string[] }) =>
    contacts.emails.includes(recipient.trim().toLowerCase()) || contacts.phones.includes(recipient),
}));

const checkRateLimitMock = vi.fn(async (..._args: unknown[]) => ({ allowed: true, remaining: 10, resetSeconds: 60 }));
vi.mock("@/lib/server/rate-limit", () => ({ checkRateLimit: checkRateLimitMock }));

const TENANT_USER = { id: "user-1", tenantId: "tenant-1" };

function enableProvider(overrides: Record<string, unknown> = {}) {
  state.settings = {
    tenantId: "tenant-1",
    enabled: true,
    providerMode: "EXTERNAL_API",
    endpointUrl: "https://ai.example.com/v1",
    model: "gpt-4o-mini",
    secretConfig: { apiKey: "sk-real-secret" },
    maxTokensPerRequest: 1024,
    timeoutMs: 30000,
    dailySpendLimitUsd: null,
    monthlySpendLimitUsd: null,
    allowedModules: ["LEAD", "OPPORTUNITY", "REPORTS"],
    approvalRequiredForExternalSends: false,
    ...overrides,
  };
}

function mockFetchOnce(response: { ok: boolean; status?: number; json?: any; text?: string }) {
  const status = response.status ?? (response.ok ? 200 : 500);
  global.fetch = vi.fn().mockResolvedValueOnce(new Response(response.json !== undefined ? JSON.stringify(response.json) : response.text ?? "", { status })) as any;
}

describe("AI Assistant module", () => {
  beforeEach(() => {
    resetState();
    vi.clearAllMocks();
    checkRateLimitMock.mockResolvedValue({ allowed: true, remaining: 10, resetSeconds: 60 });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("provider settings", () => {
    it("redacts stored secrets on read", async () => {
      enableProvider();
      const { getAiProviderSettingsForTenant } = await import("@/lib/server/ai-assistant");
      const settings = await getAiProviderSettingsForTenant(TENANT_USER);
      expect(settings.secretConfig.apiKey).toBe("********");
    });

    it("an empty secretConfig submission preserves the previously stored secret instead of wiping it", async () => {
      enableProvider();
      const { upsertAiProviderSettingsForTenant } = await import("@/lib/server/ai-assistant");
      await upsertAiProviderSettingsForTenant(TENANT_USER, { enabled: true, providerMode: "EXTERNAL_API", endpointUrl: "https://ai.example.com/v1", secretConfig: {} });
      expect(state.settings.secretConfig).toEqual({ apiKey: "sk-real-secret" });
      expect(createAuditLogMock).toHaveBeenCalled();
    });

    it("a real secretConfig submission replaces the stored secret", async () => {
      enableProvider();
      const { upsertAiProviderSettingsForTenant } = await import("@/lib/server/ai-assistant");
      await upsertAiProviderSettingsForTenant(TENANT_USER, { enabled: true, providerMode: "EXTERNAL_API", endpointUrl: "https://ai.example.com/v1", secretConfig: { apiKey: "sk-new" } });
      // Stored encrypted (voice bot plan §10), not as the key itself.
      expect(state.settings.secretConfig.apiKey).not.toContain("sk-new");
      const { decryptSecretAtRest } = await import("@/lib/server/secret-encryption");
      expect(decryptSecretAtRest(state.settings.secretConfig.apiKey, { purpose: "ai_provider.secret_config", tenantId: "tenant-1" })).toBe("sk-new");
    });
  });

  describe("provider connector", () => {
    it("explains exhausted provider credits separately from connectivity errors", async () => {
      enableProvider();
      mockFetchOnce({ ok: false, status: 429, text: JSON.stringify({ error: { code: "credit_balance_exhausted", type: "insufficient_quota" } }) });
      const { testAiProviderConnection } = await import("@/lib/server/ai-assistant");
      const result = await testAiProviderConnection(TENANT_USER);
      expect(result.ok).toBe(false);
      expect(result.message).toContain("no credits left");
    });
    it("generates a communication draft without sending it", async () => {
      enableProvider();
      state.leads.push({ tenantId: "tenant-1", id: "lead-1", ownerId: null, name: "Fixture lead" });
      mockFetchOnce({ ok: true, json: { choices: [{ message: { content: "Draft for review" } }], usage: { prompt_tokens: 10, completion_tokens: 5 } } });
      const { draftCommunicationVariants } = await import("@/lib/server/ai-assistant");
      expect(await draftCommunicationVariants(TENANT_USER, { entityType: "LEAD", entityId: "lead-1", channel: "EMAIL" })).toEqual({ variants: ["Draft for review"] });
      expect(queueCommunicationForTenantMock).not.toHaveBeenCalled();
      expect(state.usageLogs.at(-1)).toMatchObject({ status: "SUCCESS", module: "DRAFT_COMMUNICATION" });
    });

    it.each(["summarizeRecord", "explainTimeline", "prepareCallNotes", "suggestNextTask", "explainPredictiveScore", "prepareManagerReview"] as const)("%s reaches the configured provider and records usage", async (action) => {
      enableProvider();
      state.leads.push({ tenantId: "tenant-1", id: "lead-1", ownerId: null, name: "Fixture lead" });
      mockFetchOnce({ ok: true, json: { choices: [{ message: { content: "Fixture assistant response" } }], usage: { prompt_tokens: 10, completion_tokens: 5 } } });
      const ai = await import("@/lib/server/ai-assistant");
      expect((await ai[action](TENANT_USER, "LEAD", "lead-1")).text).toBe("Fixture assistant response");
      expect(global.fetch).toHaveBeenCalledWith("https://ai.example.com/v1/chat/completions", expect.objectContaining({ redirect: "manual", headers: expect.objectContaining({ authorization: "Bearer sk-real-secret" }) }));
      expect(state.usageLogs.at(-1)).toMatchObject({ status: "SUCCESS", tokensIn: 10, tokensOut: 5 });
    });

    // Old parked minor (22 Dec 2026): current Claude models refuse a request that sets a temperature.
    it.each([
      ["gpt-4o-mini", 0.4],
      ["openai/gpt-oss-120b", 0.4],
      ["claude-opus-5-5", undefined],
      ["anthropic/claude-sonnet-5-6", undefined],
      ["us.anthropic.claude-haiku-5-5", undefined],
      ["Claude-Fable-5-2", undefined],
    ])("sends model %s the temperature %s", async (model, temperature) => {
      enableProvider({ model });
      mockFetchOnce({ ok: true, json: { choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } } });
      const { testAiProviderConnection } = await import("@/lib/server/ai-assistant");
      expect((await testAiProviderConnection(TENANT_USER)).ok).toBe(true);
      const body = JSON.parse(String((global.fetch as any).mock.calls[0][1].body));
      expect(body.model).toBe(model);
      expect(body.temperature).toBe(temperature);
      expect("temperature" in body).toBe(temperature !== undefined);
    });

    it("does not expose the API key echoed by a rejected provider request", async () => {
      enableProvider();
      mockFetchOnce({ ok: false, status: 401, text: "Rejected sk-real-secret" });
      const { testAiProviderConnection } = await import("@/lib/server/ai-assistant");
      const result = await testAiProviderConnection(TENANT_USER);
      expect(result.ok).toBe(false);
      expect(result.message).toBe("The AI provider didn't accept the API key. An admin can check it in Settings, AI assistant.");
      expect(result.message).not.toContain("sk-real-secret");
    });

    // SVC-13: a provider's own words go to the server's log only.
    it.each([
      [500, "The AI provider couldn't answer. Try again in a moment. If it goes on, an admin can test the connection in Settings, AI assistant."],
      [400, "The AI provider couldn't answer. Try again in a moment. If it goes on, an admin can test the connection in Settings, AI assistant."],
      [403, "The AI provider didn't accept the API key. An admin can check it in Settings, AI assistant."],
      [404, "The AI provider doesn't know this address or model. An admin can check both in Settings, AI assistant."],
      [429, "The AI provider has too many requests at the moment. Try again in a minute."],
    ])("an answer of %i is one plain sentence, and the details are only in the log, without the key", async (status, sentence) => {
      enableProvider();
      const log = vi.spyOn(console, "warn").mockImplementation(() => undefined), errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
      state.leads.push({ tenantId: "tenant-1", id: "lead-1", ownerId: null, name: "Alice" });
      mockFetchOnce({ ok: false, status, text: '{"error":{"message":"inner detail of org-77 for sk-real-secret, and Bearer abcdefghijkl123"}}' });
      const { summarizeRecord } = await import("@/lib/server/ai-assistant");
      const error = await summarizeRecord(TENANT_USER, "LEAD", "lead-1").catch((caught) => caught);
      expect([error.code, error.message]).toEqual(["AI_PROVIDER_ERROR", sentence]);
      expect(JSON.stringify(state.usageLogs)).not.toContain("inner detail");
      expect(state.usageLogs[0].errorMessage).toContain(String(status));
      const logged = JSON.stringify([...log.mock.calls, ...errorLog.mock.calls]);
      expect(logged).toContain("inner detail of org-77");
      expect(logged).toContain("tenant-1");
      expect(logged).not.toMatch(/sk-real-secret|abcdefghijkl123/);
    });

    it.each(["draft", "report"])("%s: typed text over 2,000 characters is refused before anything is asked or counted", async (kind) => {
      enableProvider();
      state.leads.push({ tenantId: "tenant-1", id: "lead-1", ownerId: null, name: "Alice" });
      const ai = await import("@/lib/server/ai-assistant");
      const ask = (text: string) => kind === "draft" ? ai.draftCommunicationVariants(TENANT_USER, { entityType: "LEAD", entityId: "lead-1", channel: "EMAIL", instructions: text }) : ai.generateNlReportDefinition(TENANT_USER, text);
      global.fetch = vi.fn();
      await expect(ask("a".repeat(2001))).rejects.toMatchObject({ code: "AI_TEXT_TOO_LONG", message: "This text is too long for the AI assistant. Use at most 2,000 characters." });
      expect([(global.fetch as any).mock.calls.length, state.usageLogs.length, checkRateLimitMock.mock.calls.length]).toEqual([0, 0, 0]);
      mockFetchOnce({ ok: true, json: { choices: [{ message: { content: '{"root":"lead","fields":[{"object":"lead","field":"name"}]}' } }] } });
      await expect(ask(`  ${"a".repeat(2000)}  `)).resolves.toBeTruthy();
    });

    it("reports an empty response as a failed connection", async () => {
      enableProvider();
      mockFetchOnce({ ok: true, json: { choices: [{ message: { content: " " } }] } });
      const { testAiProviderConnection } = await import("@/lib/server/ai-assistant");
      expect(await testAiProviderConnection(TENANT_USER)).toMatchObject({ ok: false, message: "The AI provider sent an empty answer. Try again." });
    });

    it("explains an output budget exhausted before visible text", async () => {
      enableProvider();
      mockFetchOnce({ ok: true, json: { choices: [{ finish_reason: "length", message: { content: "" } }] } });
      const { testAiProviderConnection } = await import("@/lib/server/ai-assistant");
      const result = await testAiProviderConnection(TENANT_USER);
      expect(result.ok).toBe(false);
      expect(result.message).toContain("raise Max tokens");
    });

    it("logs empty-response metadata without exposing private reasoning", async () => {
      enableProvider();
      state.leads.push({ tenantId: "tenant-1", id: "lead-1", ownerId: null, name: "Fixture lead" });
      mockFetchOnce({ ok: true, json: { choices: [{ finish_reason: "stop", message: { content: "", reasoning: "Private model reasoning must not appear" } }], usage: { completion_tokens: 100 } } });
      const { prepareCallNotes } = await import("@/lib/server/ai-assistant");
      await expect(prepareCallNotes(TENANT_USER, "LEAD", "lead-1")).rejects.toThrow("The AI provider sent an empty answer. Try again.");
      const log = state.usageLogs.at(-1);
      expect(log.status).toBe("FAILED");
      expect(log.errorMessage).toContain('"finishReason":"stop"');
      expect(log.errorMessage).toContain('"completionTokens":100');
      expect(log.errorMessage).not.toContain("Private model reasoning");
    });

    it.each([
      ["https://api.groq.com/openai/v1", "openai/gpt-oss-20b", "low"],
      ["https://api.groq.com/openai/v1", "openai/gpt-oss-120b", "low"],
      ["https://ai.example.com/v1", "openai/gpt-oss-20b", undefined],
      ["https://api.groq.com/openai/v1", "llama-3.3-70b-versatile", undefined],
    ])("scopes reasoning budget adaptation to %s %s", async (endpointUrl, model, effort) => {
      enableProvider({ endpointUrl, model, maxTokensPerRequest: 1024 });
      mockFetchOnce({ ok: true, json: { choices: [{ message: { content: "OK" } }] } });
      const { testAiProviderConnection } = await import("@/lib/server/ai-assistant");
      expect((await testAiProviderConnection(TENANT_USER)).ok).toBe(true);
      const body = JSON.parse(vi.mocked(global.fetch).mock.calls[0][1]?.body as string);
      expect(body.reasoning_effort).toBe(effort);
      expect(body.max_tokens).toBe(1024);
    });

    it("reports provider timeouts", async () => {
      enableProvider();
      global.fetch = vi.fn().mockRejectedValue(Object.assign(new Error("Timed out"), { name: "AbortError" }));
      const { testAiProviderConnection } = await import("@/lib/server/ai-assistant");
      expect(await testAiProviderConnection(TENANT_USER)).toMatchObject({ ok: false, message: "The AI provider took too long to answer. Try again." });
    });

    it("calls the configured endpoint and logs a SUCCESS usage row with token counts", async () => {
      enableProvider();
      state.leads.push({ tenantId: "tenant-1", id: "lead-1", ownerId: null, name: "Alice", email: "alice@example.com", source: "Website" });
      mockFetchOnce({ ok: true, json: { choices: [{ message: { content: "Alice is a promising lead." } }], usage: { prompt_tokens: 120, completion_tokens: 20 } } });

      const { summarizeRecord } = await import("@/lib/server/ai-assistant");
      const result = await summarizeRecord(TENANT_USER, "LEAD", "lead-1");

      expect(result.text).toBe("Alice is a promising lead.");
      expect(state.usageLogs).toHaveLength(1);
      expect(state.usageLogs[0]).toMatchObject({ status: "SUCCESS", tokensIn: 120, tokensOut: 20 });
    });

    it("throws AI_NOT_CONFIGURED and never calls fetch when the provider is disabled", async () => {
      enableProvider({ enabled: false, providerMode: "DISABLED" });
      state.leads.push({ tenantId: "tenant-1", id: "lead-1", ownerId: null, name: "Alice" });
      global.fetch = vi.fn();

      const { summarizeRecord, AiProviderError } = await import("@/lib/server/ai-assistant");
      await expect(summarizeRecord(TENANT_USER, "LEAD", "lead-1")).rejects.toThrow(AiProviderError);
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it("logs a FAILED usage row and surfaces a clear error when the provider returns a non-2xx response", async () => {
      enableProvider();
      state.leads.push({ tenantId: "tenant-1", id: "lead-1", ownerId: null, name: "Alice" });
      mockFetchOnce({ ok: false, status: 500, text: "internal error" });

      const { summarizeRecord, AiProviderError } = await import("@/lib/server/ai-assistant");
      await expect(summarizeRecord(TENANT_USER, "LEAD", "lead-1")).rejects.toThrow(AiProviderError);
      expect(state.usageLogs[0]).toMatchObject({ status: "FAILED" });
    });

    it("testAiProviderConnection reports ok:false with a message when unreachable", async () => {
      enableProvider();
      global.fetch = vi.fn().mockRejectedValueOnce(new Error("network down"));

      const { testAiProviderConnection } = await import("@/lib/server/ai-assistant");
      const result = await testAiProviderConnection(TENANT_USER);
      expect(result.ok).toBe(false);
    });

    it("testAiProviderConnection reports ok:true on a successful round trip", async () => {
      enableProvider();
      mockFetchOnce({ ok: true, json: { choices: [{ message: { content: "OK" } }], usage: {} } });

      const { testAiProviderConnection } = await import("@/lib/server/ai-assistant");
      const result = await testAiProviderConnection(TENANT_USER);
      expect(result.ok).toBe(true);
    });
  });

  // Owner's answer of 26 Dec 2026: "Test connection" is counted and held to the spend limits like any other request.
  describe("Test connection is counted", () => {
    const test = async () => (await import("@/lib/server/ai-assistant")).testAiProviderConnection(TENANT_USER);
    it("sets its cost aside before the provider is called, and settles one usage row to the real cost", async () => {
      enableProvider({ model: "gpt-4o-mini", dailySpendLimitUsd: 1, maxTokensPerRequest: 1024 });
      let whileRunning: any = null;
      global.fetch = vi.fn(async () => {
        whileRunning = { ...state.usageLogs[0] };
        return new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }], usage: { prompt_tokens: 1000, completion_tokens: 100 } }), { status: 200 });
      }) as any;
      expect(await test()).toEqual({ ok: true, message: 'Connected. Sample response: "OK"' });
      expect(whileRunning).toMatchObject({ tenantId: "tenant-1", userId: "user-1", module: "CONNECTION_TEST", status: "FAILED", errorMessage: "AI_REQUEST_IN_PROGRESS" });
      // The whole output allowance (1,024 tokens at $0.60 a million) and the short prompt.
      expect(whileRunning.estimatedCostUsd).toBeGreaterThan(1024 * 0.6 / 1_000_000);
      expect(state.usageLogs).toHaveLength(1);
      expect(state.usageLogs[0]).toMatchObject({ module: "CONNECTION_TEST", status: "SUCCESS", tokensIn: 1000, tokensOut: 100, errorMessage: null });
      expect(state.usageLogs[0].estimatedCostUsd).toBeCloseTo((1000 * 0.15 + 100 * 0.6) / 1_000_000, 12);
    });
    it("keeps the amount set aside when the provider doesn't say what it used, and when the connection breaks after sending", async () => {
      enableProvider({ model: "gpt-4o-mini", dailySpendLimitUsd: 1, maxTokensPerRequest: 1024 });
      global.fetch = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: "OK" } }] }), { status: 200 })) as any;
      await test();
      expect(state.usageLogs[0]).toMatchObject({ status: "SUCCESS", tokensIn: null, tokensOut: null });
      expect(state.usageLogs[0].estimatedCostUsd).toBeGreaterThan(1024 * 0.6 / 1_000_000);
      global.fetch = vi.fn(async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }); }) as any;
      await test().catch(() => undefined);
      expect(state.usageLogs[1].status).toBe("FAILED");
      expect(state.usageLogs[1].estimatedCostUsd).toBeGreaterThan(1024 * 0.6 / 1_000_000);
    });
    it.each([
      [{ dailySpendLimitUsd: 0 }, "The connection wasn't tested: this workspace's AI spend limit for today is used up. It starts again at midnight, or raise it under Limits on this page.", "AI_BUDGET_DAY_REACHED"],
      [{ monthlySpendLimitUsd: 0 }, "The connection wasn't tested: this workspace's AI spend limit for this month is used up. It starts again on the 1st, or raise it under Limits on this page.", "AI_BUDGET_MONTH_REACHED"],
      [{ dailySpendLimitUsd: 0.000001 }, "The connection wasn't tested: what is left of this workspace's AI spend limit for today doesn't cover a test. It starts again at midnight, or raise it under Limits on this page.", "AI_BUDGET_DAY_NOT_ENOUGH_LEFT"],
    ])("a limit refuses it before the provider is called, and it says the connection wasn't tested (%o)", async (limits, message, code) => {
      enableProvider(limits);
      global.fetch = vi.fn();
      expect(await test()).toEqual({ ok: false, blocked: true, message });
      expect(global.fetch).not.toHaveBeenCalled();
      expect(state.usageLogs).toHaveLength(1);
      expect(state.usageLogs[0]).toMatchObject({ module: "CONNECTION_TEST", status: "BLOCKED_BUDGET", errorMessage: code });
    });
    it("a broken connection is not a refusal: the test is a failed request that cost nothing, or what nobody can know", async () => {
      enableProvider({ dailySpendLimitUsd: 1 });
      mockFetchOnce({ ok: false, status: 401, text: "wrong key" });
      const wrongKey = await test();
      expect([wrongKey.ok, wrongKey.blocked, /API key/.test(wrongKey.message)]).toEqual([false, undefined, true]);
      expect(state.usageLogs[0]).toMatchObject({ module: "CONNECTION_TEST", status: "FAILED", estimatedCostUsd: null });
      global.fetch = vi.fn().mockRejectedValue(Object.assign(new Error("Timed out"), { name: "AbortError" }));
      expect((await test()).message).toBe("The AI provider took too long to answer. Try again.");
      expect(state.usageLogs[1].status).toBe("FAILED");
      expect(state.usageLogs[1].estimatedCostUsd).toBeGreaterThan(0);
    });
    it("with no provider set up there is nothing to send and nothing to count", async () => {
      enableProvider({ enabled: false, providerMode: "DISABLED", dailySpendLimitUsd: 0 });
      global.fetch = vi.fn();
      expect(await test()).toEqual({ ok: false, message: "The AI assistant is off, or has no provider yet. An admin can set it up in Settings, AI assistant." });
      expect([state.usageLogs.length, (global.fetch as any).mock.calls.length]).toEqual([0, 0]);
    });
    it("the CRM's own database failing is an error of ours, never shown as the provider's answer", async () => {
      enableProvider();
      global.fetch = vi.fn();
      const { withTransaction } = await import("@/lib/db/transaction");
      vi.mocked(withTransaction).mockRejectedValueOnce(new Error("connection terminated"));
      await expect(test()).rejects.toThrow("connection terminated");
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });

  describe("guardrails", () => {
    it.each(["draft", "report"])("%s applies the configured module policy", async (kind) => {
      enableProvider({ allowedModules: [] });
      state.leads.push({ tenantId: "tenant-1", id: "lead-1", ownerId: null, name: "Fixture" });
      global.fetch = vi.fn();
      const ai = await import("@/lib/server/ai-assistant");
      const request = kind === "draft" ? ai.draftCommunicationVariants(TENANT_USER, { entityType: "LEAD", entityId: "lead-1", channel: "EMAIL" }) : ai.generateNlReportDefinition(TENANT_USER, "Count leads");
      await expect(request).rejects.toMatchObject({
        code: "AI_MODULE_NOT_ALLOWED", message: `The AI assistant isn't allowed for ${kind === "draft" ? "leads" : "reports"} in this workspace. An admin can allow it in Settings, AI assistant.`,
      });
      expect(global.fetch).not.toHaveBeenCalled();
    });
    it.each(["draft", "report"])("%s stops at the configured daily limit", async (kind) => {
      enableProvider({ dailySpendLimitUsd: 0 });
      state.leads.push({ tenantId: "tenant-1", id: "lead-1", ownerId: null, name: "Fixture" });
      global.fetch = vi.fn();
      const ai = await import("@/lib/server/ai-assistant");
      const request = kind === "draft" ? ai.draftCommunicationVariants(TENANT_USER, { entityType: "LEAD", entityId: "lead-1", channel: "EMAIL" }) : ai.generateNlReportDefinition(TENANT_USER, "Count leads");
      await expect(request).rejects.toMatchObject({ code: "AI_BUDGET_EXCEEDED" });
      expect(global.fetch).not.toHaveBeenCalled();
    });

    it("blocks and logs BLOCKED_MODULE when the entity type is not in allowedModules, without calling fetch", async () => {
      enableProvider({ allowedModules: ["OPPORTUNITY"] });
      state.leads.push({ tenantId: "tenant-1", id: "lead-1", ownerId: null, name: "Alice" });
      global.fetch = vi.fn();

      const { summarizeRecord, AiProviderError } = await import("@/lib/server/ai-assistant");
      await expect(summarizeRecord(TENANT_USER, "LEAD", "lead-1")).rejects.toThrow(AiProviderError);
      expect(global.fetch).not.toHaveBeenCalled();
      expect(state.usageLogs[0]).toMatchObject({ status: "BLOCKED_MODULE" });
    });

    it("blocks and logs BLOCKED_BUDGET once the daily spend limit is already reached", async () => {
      enableProvider({ dailySpendLimitUsd: 1 });
      state.leads.push({ tenantId: "tenant-1", id: "lead-1", ownerId: null, name: "Alice" });
      state.usageLogs.push({ tenantId: "tenant-1", status: "SUCCESS", estimatedCostUsd: "1.5", createdAt: new Date().toISOString() });
      global.fetch = vi.fn();

      const { summarizeRecord, AiProviderError } = await import("@/lib/server/ai-assistant");
      await expect(summarizeRecord(TENANT_USER, "LEAD", "lead-1")).rejects.toThrow(AiProviderError);
      expect(global.fetch).not.toHaveBeenCalled();
      expect(state.usageLogs.some((log) => log.status === "BLOCKED_BUDGET")).toBe(true);
    });

    // Owner decision 9 (25 Dec 2026): the limits are counted strictly.
    describe("spend limits, counted strictly", () => {
      const lead = () => state.leads.push({ tenantId: "tenant-1", id: "lead-1", ownerId: null, name: "Alice" });
      const today = () => new Date().toISOString();

      it("sets the expected cost aside under the workspace's lock before calling the provider, then settles it to the real cost", async () => {
        enableProvider({ dailySpendLimitUsd: 5, model: "claude-sonnet-5-5" });
        lead();
        lockMock.keys.length = 0;
        let duringCall: any = null;
        global.fetch = vi.fn(async () => {
          duringCall = { ...state.usageLogs.at(-1) };
          return new Response(JSON.stringify({ choices: [{ message: { content: "Summary" } }], usage: { prompt_tokens: 1000, completion_tokens: 500 } }), { status: 200 });
        }) as any;
        const { summarizeRecord } = await import("@/lib/server/ai-assistant");
        await summarizeRecord(TENANT_USER, "LEAD", "lead-1");

        expect(lockMock.keys).toEqual(["ai-spend:tenant-1"]);
        // While the provider works, the row holds the reservation: at least the whole output allowance.
        expect(duringCall).toMatchObject({ status: "FAILED", errorMessage: "AI_REQUEST_IN_PROGRESS" });
        expect(duringCall.estimatedCostUsd).toBeGreaterThan((1024 / 1_000_000) * 10);
        // Afterwards the same row holds what the request really cost.
        expect(state.usageLogs).toHaveLength(1);
        expect(state.usageLogs[0]).toMatchObject({ id: duringCall.id, status: "SUCCESS", tokensIn: 1000, tokensOut: 500, errorMessage: null });
        expect(state.usageLogs[0].estimatedCostUsd).toBeCloseTo(0.007, 10);
      });

      it("counts a request that failed after the provider used tokens", async () => {
        enableProvider({ dailySpendLimitUsd: 5, model: "claude-sonnet-5-5" });
        lead();
        mockFetchOnce({ ok: true, json: { choices: [{ finish_reason: "length", message: { content: "" } }], usage: { prompt_tokens: 2000, completion_tokens: 1024 } } });
        const { summarizeRecord } = await import("@/lib/server/ai-assistant");
        await expect(summarizeRecord(TENANT_USER, "LEAD", "lead-1")).rejects.toMatchObject({ code: "AI_PROVIDER_OUTPUT_LIMIT" });
        expect(state.usageLogs).toHaveLength(1);
        expect(state.usageLogs[0]).toMatchObject({ status: "FAILED", tokensIn: 2000, tokensOut: 1024 });
        expect(state.usageLogs[0].estimatedCostUsd).toBeCloseTo((2000 / 1_000_000) * 2 + (1024 / 1_000_000) * 10, 10);
        expect(state.usageLogs[0].errorMessage).toContain("AI_PROVIDER_OUTPUT_LIMIT");
      });

      it("keeps the amount set aside when nobody can know what a failed request cost (a timeout)", async () => {
        enableProvider({ dailySpendLimitUsd: 5 });
        lead();
        let reserved = 0;
        global.fetch = vi.fn(async () => {
          reserved = state.usageLogs.at(-1).estimatedCostUsd;
          throw Object.assign(new Error("Timed out"), { name: "AbortError" });
        }) as any;
        const { summarizeRecord } = await import("@/lib/server/ai-assistant");
        await expect(summarizeRecord(TENANT_USER, "LEAD", "lead-1")).rejects.toMatchObject({ code: "AI_PROVIDER_TIMEOUT" });
        expect(reserved).toBeGreaterThan(0);
        expect(state.usageLogs[0]).toMatchObject({ status: "FAILED", estimatedCostUsd: reserved });
        expect(state.usageLogs[0].errorMessage).not.toBe("AI_REQUEST_IN_PROGRESS");
      });

      it.each([
        ["the provider refused the request", () => mockFetchOnce({ ok: false, status: 500, text: "internal error" })],
        ["the provider could not be reached", () => { global.fetch = vi.fn().mockRejectedValueOnce(new Error("network down")) as any; }],
      ])("releases the amount when %s", async (_label, arrange) => {
        enableProvider({ dailySpendLimitUsd: 5 });
        lead();
        arrange();
        const { summarizeRecord } = await import("@/lib/server/ai-assistant");
        await expect(summarizeRecord(TENANT_USER, "LEAD", "lead-1")).rejects.toBeTruthy();
        expect(state.usageLogs).toHaveLength(1);
        expect(state.usageLogs[0]).toMatchObject({ status: "FAILED", estimatedCostUsd: null });
        expect(state.usageLogs[0].errorMessage).not.toBe("AI_REQUEST_IN_PROGRESS");
      });

      it("counts failed requests that cost something, and requests still running, against the limit", async () => {
        enableProvider({ dailySpendLimitUsd: 1 });
        lead();
        state.usageLogs.push({ tenantId: "tenant-1", status: "FAILED", errorMessage: "AI_PROVIDER_OUTPUT_LIMIT", estimatedCostUsd: "0.6", createdAt: today() });
        state.usageLogs.push({ tenantId: "tenant-1", status: "FAILED", errorMessage: "AI_REQUEST_IN_PROGRESS", estimatedCostUsd: "0.39999", createdAt: today() });
        global.fetch = vi.fn();
        const { summarizeRecord } = await import("@/lib/server/ai-assistant");
        const error = await summarizeRecord(TENANT_USER, "LEAD", "lead-1").catch((caught) => caught);
        expect(error).toMatchObject({ code: "AI_BUDGET_EXCEEDED" });
        // Refused only because of the request still running: the message says to try again.
        expect(error.message).toMatch(/Other AI requests are running/);
        expect(global.fetch).not.toHaveBeenCalled();
        expect(state.usageLogs.at(-1)).toMatchObject({ status: "BLOCKED_BUDGET", errorMessage: "AI_BUDGET_DAY_NOT_ENOUGH_LEFT", estimatedCostUsd: null });
      });

      it("says in plain words that the limit is used up, and when it starts again", async () => {
        enableProvider({ dailySpendLimitUsd: 1 });
        lead();
        state.usageLogs.push({ tenantId: "tenant-1", status: "SUCCESS", estimatedCostUsd: "1.5", createdAt: today() });
        global.fetch = vi.fn();
        const { summarizeRecord } = await import("@/lib/server/ai-assistant");
        const error = await summarizeRecord(TENANT_USER, "LEAD", "lead-1").catch((caught) => caught);
        expect(error.message).toBe("This workspace has used up its AI spend limit for today. It starts again at midnight. An admin can raise it in Settings › Messaging & AI › AI assistant.");
        expect(state.usageLogs.at(-1)).toMatchObject({ status: "BLOCKED_BUDGET", errorMessage: "AI_BUDGET_DAY_REACHED" });
      });

      // SVC-13: a workspace that never set a monthly limit has 25 dollars; one that set one keeps it.
      it.each([[null, "24.5", true], [undefined, "24.5", true], [null, "25", false], ["NaN", "25", false], ["200.00", "150", true], ["10.00", "10", false]])("a monthly limit of %s with %s spent: allowed %s", async (limit, spent, allowed) => {
        enableProvider({ monthlySpendLimitUsd: limit });
        lead();
        state.usageLogs.push({ tenantId: "tenant-1", status: "SUCCESS", estimatedCostUsd: spent, createdAt: today() });
        mockFetchOnce({ ok: true, json: { choices: [{ message: { content: "Summary" } }], usage: { prompt_tokens: 10, completion_tokens: 5 } } });
        const { summarizeRecord, getAiUsageDashboard } = await import("@/lib/server/ai-assistant");
        const answer = await summarizeRecord(TENANT_USER, "LEAD", "lead-1").catch((caught) => caught);
        expect(answer.text ?? answer.message).toBe(allowed ? "Summary" : "This workspace has used up its AI spend limit for this month. It starts again on the 1st. An admin can raise it in Settings › Messaging & AI › AI assistant.");
        const { budget } = await getAiUsageDashboard(TENANT_USER);
        expect([Number(budget.monthlySpendLimitUsd), budget.monthlyAlert]).toEqual([limit === "200.00" ? 200 : limit === "10.00" ? 10 : 25, !allowed]);
      });

      it("tells the admins once at 80% and once when the month's limit stops requests", async () => {
        enableProvider();
        lead();
        const { summarizeRecord } = await import("@/lib/server/ai-assistant");
        const ask = async () => { mockFetchOnce({ ok: true, json: { choices: [{ message: { content: "Summary" } }], usage: { prompt_tokens: 10, completion_tokens: 5 } } }); await summarizeRecord(TENANT_USER, "LEAD", "lead-1").catch(() => undefined); };
        await ask();
        expect(alerts.createUserNotification).not.toHaveBeenCalled();
        state.usageLogs.push({ tenantId: "tenant-1", status: "SUCCESS", estimatedCostUsd: "21", createdAt: today() });
        await ask();
        await ask();
        expect(alerts.createUserNotification.mock.calls.map(([note]) => [note.userId, note.title])).toEqual([["admin-1", "The AI assistant has used 80% of this month's limit"]]);
        state.usageLogs.push({ tenantId: "tenant-1", status: "SUCCESS", estimatedCostUsd: "4", createdAt: today() });
        await ask();
        await ask();
        expect(alerts.createUserNotification.mock.calls.slice(1).map(([note]) => [note.userId, note.title])).toEqual([["admin-1", "The AI assistant has reached this month's limit of $25.00"]]);
      });

      it("shows admins the figure the limit counts", async () => {
        enableProvider({ dailySpendLimitUsd: 1, monthlySpendLimitUsd: 10 });
        state.usageLogs.push({ tenantId: "tenant-1", status: "SUCCESS", estimatedCostUsd: "0.25", createdAt: today() });
        state.usageLogs.push({ tenantId: "tenant-1", status: "FAILED", errorMessage: "AI_PROVIDER_TIMEOUT", estimatedCostUsd: "0.5", createdAt: today() });
        state.usageLogs.push({ tenantId: "tenant-1", status: "FAILED", errorMessage: "AI_REQUEST_IN_PROGRESS", estimatedCostUsd: "0.125", createdAt: today() });
        state.usageLogs.push({ tenantId: "tenant-1", status: "BLOCKED_BUDGET", errorMessage: "AI_BUDGET_DAY_NOT_ENOUGH_LEFT", estimatedCostUsd: null, createdAt: today() });
        const { getAiUsageDashboard } = await import("@/lib/server/ai-assistant");
        const { budget, recent } = await getAiUsageDashboard(TENANT_USER);
        expect(budget.spendToday).toBeCloseTo(0.875, 10);
        expect(budget.spendThisMonth).toBeCloseTo(0.875, 10);
        expect(budget.reservedNow).toBeCloseTo(0.125, 10);
        expect(budget.refusedToday).toBe(1);
        // Under the limit, yet the newest request was refused by it: the page must say so.
        expect(budget.dailyAlert).toBe(true);
        expect(budget.monthlyAlert).toBe(false);
        expect(recent.find((row: any) => row.status === "IN_PROGRESS")).toBeTruthy();
      });
    });

    it("MODULE_DISABLED (AI_COPILOT off) rejects before touching provider settings at all", async () => {
      state.moduleEnabled = false;
      const { summarizeRecord } = await import("@/lib/server/ai-assistant");
      await expect(summarizeRecord(TENANT_USER, "LEAD", "lead-1")).rejects.toThrow("MODULE_DISABLED:AI_COPILOT");
    });
  });

  describe("record context pack masking", () => {
    it("strips a blocked dotted-path field from the assembled context", async () => {
      state.leads.push({ tenantId: "tenant-1", id: "lead-1", ownerId: "owner-1", name: "Alice", email: "alice@example.com", source: "Website", company: "Acme", status: "NEW", score: 80 });
      state.users.push({ id: "owner-1", name: "Rep One", email: "rep@example.com" });

      const { buildRecordContextPack } = await import("@/lib/server/ai-assistant");
      const withoutMask = await buildRecordContextPack(TENANT_USER, "LEAD", "lead-1", []);
      expect(withoutMask.email).toBe("alice@example.com");

      const masked = await buildRecordContextPack(TENANT_USER, "LEAD", "lead-1", ["email"]);
      expect(masked.email).toBeUndefined();
      expect(masked.name).toBe("Alice");
    });

    // Old parked minor (final-review messaging M-2): a score stored while model scoring was on kept
    // going into the AI's context after it was switched off.
    it("leaves stored model scores out of the context while model scoring is off", async () => {
      state.leads.push({ tenantId: "tenant-1", id: "lead-1", ownerId: null, name: "Alice", status: "NEW", score: 80 });
      state.scores.push({ recordId: "lead-1", scoreBand: "HOT", conversionProbability: 0.9 });
      const { buildRecordContextPack } = await import("@/lib/server/ai-assistant");

      expect((await buildRecordContextPack(TENANT_USER, "LEAD", "lead-1", [])).predictiveScore).toMatchObject({ scoreBand: "HOT" });

      vi.stubEnv("MODEL_SCORING_ENABLED", "false");
      const queryMock = (await import("@/lib/db/query")).query as unknown as ReturnType<typeof vi.fn>;
      queryMock.mockClear();
      try {
        const context = await buildRecordContextPack(TENANT_USER, "LEAD", "lead-1", []);
        expect(context.predictiveScore).toBeNull();
        expect(JSON.stringify(context)).not.toContain("HOT");
        expect(queryMock.mock.calls.some((call: unknown[]) => String(call[0]).includes('from "RecordScore"'))).toBe(false);
        // The rule score on the lead itself is not a model score and stays.
        expect(context.score).toBe(80);
      } finally {
        vi.stubEnv("MODEL_SCORING_ENABLED", "true");
      }
    });

    // F03 fix (WP04): buildRecordContextPack previously fetched by tenant only (no record-access
    // scope check) via `select *` (no field-permission masking at all) -- any authenticated user
    // could get the AI assistant to summarize/draft-communication-about ANY record in the
    // tenant, hidden fields included, just by supplying its id.
    it("masks a field this user's permission template marks hidden, even with no blockedFields configured", async () => {
      state.leads.push({ tenantId: "tenant-1", id: "lead-1", ownerId: "owner-1", name: "Alice", email: "alice@example.com", phone: "555-1234", source: "Website" });
      state.users.push({ id: "owner-1", name: "Rep One", email: "rep@example.com" });
      const userWithHiddenPhone = { id: "user-1", tenantId: "tenant-1", role: { permissions: { fieldPermissions: { leads: { phone: "hidden" } } } } };

      const { buildRecordContextPack } = await import("@/lib/server/ai-assistant");
      const context = await buildRecordContextPack(userWithHiddenPhone, "LEAD", "lead-1", []);

      expect(context.phone).toBeNull();
      expect(context.email).toBe("alice@example.com"); // unrelated field unaffected
    });

    it("scopes the record lookup to the caller's own records for an OWN-access role", async () => {
      state.leads.push({ tenantId: "tenant-1", id: "lead-1", ownerId: "user-1", name: "Alice" });
      const ownScopedUser = { id: "user-1", tenantId: "tenant-1", role: { permissions: { recordAccess: "OWN" } } };

      const { buildRecordContextPack } = await import("@/lib/server/ai-assistant");
      await buildRecordContextPack(ownScopedUser, "LEAD", "lead-1", []);

      const { queryOne } = await import("@/lib/db/query");
      const lookup = (queryOne as any).mock.calls.find((call: any[]) => String(call[0]).startsWith('select * from "Lead"'));
      expect(lookup).toBeDefined();
      expect(lookup[0]).toContain('"ownerId" = $2');
      expect(lookup[1]).toEqual(["tenant-1", "user-1", "lead-1"]);
    });

    it("throws RECORD_NOT_FOUND when the scoped lookup finds nothing (out-of-scope record)", async () => {
      // No matching lead pushed to state.leads -- simulates a real scope-enforcing Postgres
      // query returning no row for a record outside this OWN-scoped user's access.
      const ownScopedUser = { id: "user-1", tenantId: "tenant-1", role: { permissions: { recordAccess: "OWN" } } };

      const { buildRecordContextPack } = await import("@/lib/server/ai-assistant");
      await expect(buildRecordContextPack(ownScopedUser, "LEAD", "someone-elses-lead", [])).rejects.toThrow("RECORD_NOT_FOUND");
    });
  });

  describe("prompt template governance", () => {
    it("creating a template twice for the same key produces incrementing versions, and the highest active version is used", async () => {
      enableProvider();
      state.leads.push({ tenantId: "tenant-1", id: "lead-1", ownerId: null, name: "Alice" });

      const { createAiPromptTemplateVersion, listAiPromptTemplatesForTenant } = await import("@/lib/server/ai-assistant");
      const v1 = await createAiPromptTemplateVersion(TENANT_USER, { key: "summarize_record", name: "V1", template: "Summarize v1: {{context}}" });
      const v2 = await createAiPromptTemplateVersion(TENANT_USER, { key: "summarize_record", name: "V2", template: "Summarize v2: {{context}}" });
      expect(v1?.version).toBe(1);
      expect(v2?.version).toBe(2);

      const all = await listAiPromptTemplatesForTenant(TENANT_USER);
      expect(all).toHaveLength(2);

      mockFetchOnce({ ok: true, json: { choices: [{ message: { content: "used-v2" } }], usage: {} } });
      const { summarizeRecord } = await import("@/lib/server/ai-assistant");
      await summarizeRecord(TENANT_USER, "LEAD", "lead-1");
      const sentBody = JSON.parse((global.fetch as any).mock.calls[0][1].body);
      expect(sentBody.messages[0].content).toContain("Summarize v2");
    });

    it("setAiPromptTemplateActive(false) removes a version from being selected, falling back to the next highest active version", async () => {
      enableProvider();
      state.leads.push({ tenantId: "tenant-1", id: "lead-1", ownerId: null, name: "Alice" });

      const { createAiPromptTemplateVersion, setAiPromptTemplateActive, summarizeRecord } = await import("@/lib/server/ai-assistant");
      await createAiPromptTemplateVersion(TENANT_USER, { key: "summarize_record", name: "V1", template: "Summarize v1: {{context}}" });
      const v2 = await createAiPromptTemplateVersion(TENANT_USER, { key: "summarize_record", name: "V2", template: "Summarize v2: {{context}}" });
      await setAiPromptTemplateActive(TENANT_USER, v2!.id, false);

      mockFetchOnce({ ok: true, json: { choices: [{ message: { content: "used-v1" } }], usage: {} } });
      await summarizeRecord(TENANT_USER, "LEAD", "lead-1");
      const sentBody = JSON.parse((global.fetch as any).mock.calls[0][1].body);
      expect(sentBody.messages[0].content).toContain("Summarize v1");
    });

    it("falls back to the built-in default template, lazily provisioned, when a tenant has never customized a key", async () => {
      enableProvider();
      state.leads.push({ tenantId: "tenant-1", id: "lead-1", ownerId: null, name: "Alice" });
      mockFetchOnce({ ok: true, json: { choices: [{ message: { content: "built-in summary" } }], usage: {} } });

      const { summarizeRecord, listAiPromptTemplatesForTenant } = await import("@/lib/server/ai-assistant");
      const result = await summarizeRecord(TENANT_USER, "LEAD", "lead-1");
      expect(result.text).toBe("built-in summary");
      const templates = await listAiPromptTemplatesForTenant(TENANT_USER);
      expect(templates.some((t) => t.key === "summarize_record")).toBe(true);
    });
  });

  describe("generative draft workflow and approval-gated sends", () => {
    it("confirmAndSendAiDraft sends immediately through the real CommunicationOutbox pipeline when no approval is required", async () => {
      enableProvider({ approvalRequiredForExternalSends: false });
      const { confirmAndSendAiDraft } = await import("@/lib/server/ai-assistant");
      const outcome: any = await confirmAndSendAiDraft(TENANT_USER, { entityType: "LEAD", entityId: "lead-1", channel: "EMAIL", recipient: "alice@example.com", subject: "Hi", body: "Following up." });

      expect(queueCommunicationForTenantMock).toHaveBeenCalledWith(
        TENANT_USER,
        expect.objectContaining({ channel: "EMAIL", recipient: "alice@example.com", sourceType: "AI_ASSISTANT" }),
      );
      expect(outcome).toEqual({ id: "outbox-1", status: "QUEUED" });
      expect(createPrivilegedActionRequestMock).not.toHaveBeenCalled();
    });

    it("confirmAndSendAiDraft creates a PrivilegedActionRequest instead of sending when the tenant requires approval", async () => {
      enableProvider({ approvalRequiredForExternalSends: true });
      const { confirmAndSendAiDraft } = await import("@/lib/server/ai-assistant");
      const outcome: any = await confirmAndSendAiDraft(TENANT_USER, { entityType: "LEAD", entityId: "lead-1", channel: "EMAIL", recipient: "alice@example.com", subject: "Hi", body: "Following up." });

      expect(outcome).toMatchObject({ pendingApproval: true, requestId: "request-1" });
      expect(createPrivilegedActionRequestMock).toHaveBeenCalledWith(
        TENANT_USER,
        expect.objectContaining({ actionType: "AI_EXTERNAL_SEND" }),
      );
      expect(queueCommunicationForTenantMock).not.toHaveBeenCalled();
    });

    it("refuses to send about a record the user can't open, before any approval request or send", async () => {
      enableProvider({ approvalRequiredForExternalSends: true });
      getRecordContactAddressesMock.mockRejectedValueOnce(new Error("RECORD_NOT_FOUND"));
      const { confirmAndSendAiDraft } = await import("@/lib/server/ai-assistant");
      await expect(confirmAndSendAiDraft(TENANT_USER, { entityType: "LEAD", entityId: "lead-9", channel: "EMAIL", recipient: "alice@example.com", body: "Hi" }))
        .rejects.toThrow("RECORD_NOT_FOUND");
      expect(createPrivilegedActionRequestMock).not.toHaveBeenCalled();
      expect(queueCommunicationForTenantMock).not.toHaveBeenCalled();
    });

    it("refuses a recipient that isn't the record's own email or phone", async () => {
      enableProvider({ approvalRequiredForExternalSends: false });
      const { confirmAndSendAiDraft } = await import("@/lib/server/ai-assistant");
      await expect(confirmAndSendAiDraft(TENANT_USER, { entityType: "LEAD", entityId: "lead-1", channel: "EMAIL", recipient: "stranger@example.com", body: "Hi" }))
        .rejects.toMatchObject({ code: "AI_RECIPIENT_NOT_ON_RECORD" });
      expect(queueCommunicationForTenantMock).not.toHaveBeenCalled();
    });
  });

  describe("spend estimation and request limits", () => {
    it("prices current Claude models from the table", async () => {
      const { estimateAiCostUsd } = await import("@/lib/server/ai-assistant");
      expect(estimateAiCostUsd("claude-sonnet-5-5", 1_000_000, 1_000_000)).toEqual({ costUsd: 12, estimated: false });
      expect(estimateAiCostUsd("claude-haiku-5-5", 1_000_000, 1_000_000).costUsd).toBeCloseTo(0.6, 10);
      expect(estimateAiCostUsd("claude-opus-5-5", 1_000_000, 0).costUsd).toBe(4);
      expect(estimateAiCostUsd("claude-opus-5", 1_000_000, 0).costUsd).toBe(5);
      expect(estimateAiCostUsd("anthropic/claude-sonnet-5-5", 1_000_000, 0)).toEqual({ costUsd: 2, estimated: false });
      expect(estimateAiCostUsd("gpt-4o-mini", 1000, 1000).costUsd).toBeCloseTo(0.00075, 10);
    });

    it("never prices an unknown model at $0: it uses a conservative rate and says so", async () => {
      const { estimateAiCostUsd } = await import("@/lib/server/ai-assistant");
      expect(estimateAiCostUsd("llama-3.3-70b-versatile", 1_000_000, 1_000_000)).toEqual({ costUsd: 30, estimated: true });
      expect(estimateAiCostUsd(null, 1000, 0).costUsd).toBeGreaterThan(0);
    });

    it("logs a non-zero cost for a Claude call, so the daily cap can trigger", async () => {
      enableProvider({ model: "claude-sonnet-5-5" });
      state.leads.push({ tenantId: "tenant-1", id: "lead-1", ownerId: null, name: "Alice" });
      mockFetchOnce({ ok: true, json: { choices: [{ message: { content: "Summary" } }], usage: { prompt_tokens: 1000, completion_tokens: 500 } } });
      const { summarizeRecord } = await import("@/lib/server/ai-assistant");
      await summarizeRecord(TENANT_USER, "LEAD", "lead-1");
      const success = state.usageLogs.find((log) => log.status === "SUCCESS");
      expect(success.estimatedCostUsd).toBeCloseTo(0.007, 10);
    });

    it("stops a user over the per-user request limit before calling the provider", async () => {
      enableProvider();
      state.leads.push({ tenantId: "tenant-1", id: "lead-1", ownerId: null, name: "Alice" });
      checkRateLimitMock.mockResolvedValueOnce({ allowed: false, remaining: 0, resetSeconds: 42 });
      global.fetch = vi.fn();
      const { summarizeRecord } = await import("@/lib/server/ai-assistant");
      await expect(summarizeRecord(TENANT_USER, "LEAD", "lead-1")).rejects.toMatchObject({ code: "AI_RATE_LIMITED" });
      expect(global.fetch).not.toHaveBeenCalled();
      expect(state.usageLogs.some((log) => log.status === "BLOCKED_GUARDRAIL")).toBe(true);
      expect(checkRateLimitMock).toHaveBeenCalledWith({ key: "ai:user:user-1:minute", limit: 20, windowSeconds: 60 });
    });

    it("checks the daily per-user limit too", async () => {
      enableProvider();
      state.leads.push({ tenantId: "tenant-1", id: "lead-1", ownerId: null, name: "Alice" });
      checkRateLimitMock
        .mockResolvedValueOnce({ allowed: true, remaining: 19, resetSeconds: 60 })
        .mockResolvedValueOnce({ allowed: false, remaining: 0, resetSeconds: 3600 });
      global.fetch = vi.fn();
      const { summarizeRecord } = await import("@/lib/server/ai-assistant");
      await expect(summarizeRecord(TENANT_USER, "LEAD", "lead-1")).rejects.toMatchObject({ code: "AI_RATE_LIMITED" });
      expect(checkRateLimitMock).toHaveBeenLastCalledWith({ key: "ai:user:user-1:day", limit: 200, windowSeconds: 86_400 });
    });

    it("clamps admin-entered max tokens and timeout", async () => {
      const { upsertAiProviderSettingsForTenant } = await import("@/lib/server/ai-assistant");
      await upsertAiProviderSettingsForTenant(TENANT_USER, { enabled: true, providerMode: "EXTERNAL_API", endpointUrl: "https://ai.example.com/v1", maxTokensPerRequest: 100000, timeoutMs: 600000 });
      expect(state.settings.maxTokensPerRequest).toBe(4096);
      expect(state.settings.timeoutMs).toBe(60000);
    });
  });

  describe("record workflows", () => {
    const workflows = ["review_qualification", "plan_reengagement", "prepare_objection_coaching", "prepare_handoff"] as const;
    for (const entityType of ["LEAD", "OPPORTUNITY"]) {
      it.each(workflows)(`generates %s for ${entityType} with governed usage and no message send`, async (workflow) => {
        enableProvider();
        state.leads.push({ tenantId: "tenant-1", id: "record-1", name: "Fixture", title: "Fixture", ownerId: null });
        mockFetchOnce({ ok: true, json: { choices: [{ message: { content: "Reviewable workflow" } }], usage: { prompt_tokens: 10, completion_tokens: 5 } } });
        const { runRecordWorkflow } = await import("@/lib/server/ai-assistant");
        expect(await runRecordWorkflow(TENANT_USER, workflow, entityType, "record-1")).toEqual({ text: "Reviewable workflow" });
        expect(state.usageLogs.at(-1)).toMatchObject({ module: workflow, promptTemplateKey: workflow, entityType, status: "SUCCESS" });
        expect(queueCommunicationForTenantMock).not.toHaveBeenCalled();
      });
    }
    it.each(workflows)("enforces module restrictions before calling %s", async (workflow) => {
      enableProvider({ allowedModules: [] }); global.fetch = vi.fn();
      const { runRecordWorkflow } = await import("@/lib/server/ai-assistant");
      await expect(runRecordWorkflow(TENANT_USER, workflow, "LEAD", "record-1")).rejects.toMatchObject({ code: "AI_MODULE_NOT_ALLOWED" });
      expect(global.fetch).not.toHaveBeenCalled();
    });
    it("rejects unknown workflows and unsupported record types", async () => {
      global.fetch = vi.fn();
      const { runRecordWorkflow } = await import("@/lib/server/ai-assistant");
      await expect(runRecordWorkflow(TENANT_USER, "unknown" as any, "LEAD", "record-1")).rejects.toMatchObject({ code: "AI_INVALID_WORKFLOW" });
      await expect(runRecordWorkflow(TENANT_USER, "prepare_handoff", "CASE", "record-1")).rejects.toMatchObject({ code: "AI_INVALID_ENTITY" });
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });

  describe("natural-language report helper", () => {
    it("parses a valid JSON response and passes it to the report-query executor", async () => {
      enableProvider();
      mockFetchOnce({ ok: true, json: { choices: [{ message: { content: '{"root":"lead","fields":[{"object":"lead","field":"name"}]}' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } } });

      const { generateNlReportDefinition } = await import("@/lib/server/ai-assistant");
      const result = await generateNlReportDefinition(TENANT_USER, "Show me all leads by name");

      expect(result.definition).toEqual({ root: "lead", fields: [{ object: "lead", field: "name" }] });
      expect(executeReportQueryForTenantMock).toHaveBeenCalled();
      expect(result.preview).toEqual({ rows: [{ name: "Alice" }] });
    });

    it("normalizes a singleton order array without dropping the requested sort", async () => {
      enableProvider();
      const definition = { root: "lead", fields: [{ object: "lead", field: "name" }], orderBy: [{ object: "lead", field: "score", direction: "desc" }] };
      mockFetchOnce({ ok: true, json: { choices: [{ message: { content: JSON.stringify(definition) } }] } });
      const { generateNlReportDefinition } = await import("@/lib/server/ai-assistant");
      const result = await generateNlReportDefinition(TENANT_USER, "Lead names by score");
      expect(result.definition.orderBy).toEqual(definition.orderBy[0]);
    });

    it.each([
      { unsupported: true },
      { root: "lead", fields: [{ object: "lead", field: "id" }], groupBy: "source" },
      { root: "lead", fields: [{ object: "lead", field: "id" }], orderBy: [{ object: "lead", field: "name" }, { object: "lead", field: "score" }] },
    ])("rejects unsupported operations before executing a misleading report: %j", async (definition) => {
      enableProvider();
      mockFetchOnce({ ok: true, json: { choices: [{ message: { content: JSON.stringify(definition) } }] } });
      const { generateNlReportDefinition, AiProviderError } = await import("@/lib/server/ai-assistant");
      await expect(generateNlReportDefinition(TENANT_USER, "Report")).rejects.toThrow(AiProviderError);
      expect(executeReportQueryForTenantMock).not.toHaveBeenCalled();
    });

    it("throws AI_INVALID_REPORT_JSON when the provider does not return parseable JSON", async () => {
      enableProvider();
      mockFetchOnce({ ok: true, json: { choices: [{ message: { content: "not json at all" } }], usage: {} } });

      const { generateNlReportDefinition, AiProviderError } = await import("@/lib/server/ai-assistant");
      await expect(generateNlReportDefinition(TENANT_USER, "Show me leads")).rejects.toThrow(AiProviderError);
    });
  });
});
