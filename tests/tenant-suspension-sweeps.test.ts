import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const query = vi.fn(async (..._args: unknown[]): Promise<unknown[]> => []);
  const queryOne = vi.fn(async () => null);
  const execute = vi.fn(async () => 0);
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: queryOne, executeAsSystem: execute, jsonbParam: (v: unknown) => JSON.stringify(v) };
});
vi.mock("@/lib/db/query", () => db);
vi.mock("@/lib/server/usage-limits", () => ({ reserveMonthlyMessage: vi.fn(async () => true) }));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn(async () => null) }));
vi.mock("@/lib/repositories/automations-postgres", () => ({ runAutomationsForEvent: vi.fn(async () => []) }));
vi.mock("@/lib/server/next-best-action", () => ({ refreshNextBestActionsForRecord: vi.fn(async () => null) }));

const ACTIVE_JOIN = /join "Tenant" t on t\.id = \w+\."tenantId" and t\.status = 'ACTIVE'/;
const sqlOf = () => db.query.mock.calls.map(([sql]) => String(sql));

describe("cross-tenant sweeps skip suspended workspaces", () => {
  beforeEach(() => db.query.mockClear());

  it("communication outbox and pending report emails", async () => {
    const { processCommunicationOutbox } = await import("@/lib/server/communications");
    await processCommunicationOutbox(10, new Date());
    const sweeps = sqlOf().filter((sql) => sql.includes('from "CommunicationOutbox"') || sql.includes('from "ReportEmailDelivery"'));
    expect(sweeps).toHaveLength(2);
    for (const sql of sweeps) expect(sql).toMatch(ACTIVE_JOIN);
  });

  it("webhook outbox", async () => {
    const { processWebhookOutbox } = await import("@/lib/server/webhook-outbox");
    await processWebhookOutbox(10);
    expect(sqlOf().find((sql) => sql.includes('from "WebhookOutbox"'))).toMatch(ACTIVE_JOIN);
  });

  it("campaign launch continuation", async () => {
    const { processDueCampaignLaunches } = await import("@/lib/server/marketing-communications");
    await processDueCampaignLaunches(5, 1000);
    expect(sqlOf().find((sql) => sql.includes('from "MarketingCampaign"'))).toMatch(ACTIVE_JOIN);
  });

  const ACTIVE_TENANT = /"tenantId" in \(select id from "Tenant" where status = 'ACTIVE'\)/;

  it("journey enrolment refresh", async () => {
    const { processDueJourneyEnrollmentRefresh } = await import("@/lib/server/marketing-journeys");
    await processDueJourneyEnrollmentRefresh();
    expect(sqlOf().find((sql) => sql.includes('from "MarketingJourney"'))).toMatch(ACTIVE_TENANT);
  });

  it("overdue-task automations", async () => {
    const { processOverdueTaskAutomations } = await import("@/lib/repositories/tasks-postgres");
    await processOverdueTaskAutomations(new Date());
    expect(sqlOf().find((sql) => sql.includes('from "Task"') && sql.includes("overdueAutomationEmittedAt"))).toMatch(ACTIVE_TENANT);
  });
});
