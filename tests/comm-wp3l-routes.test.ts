import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { explicitSecretKeyring } from "@/lib/server/secret-keyring";

// Communications P3 WP-3L: the public tracking routes (/t/c/<token>, /t/o/<token>) and the service behind
// them against an in-memory stand-in for the tables (the native PG16 run is scripts/comm-analytics-smoke.ts),
// plus the campaign analytics API (permissions, validation, formula-safe CSV). Covers: token tamper, no open
// redirect (forged destinations, untracked links, non-marketing mail, another workspace's message), bot
// filtering, idempotent click recording, burst flagging, attribution touches only for human-like clicks,
// HEAD, failures, rate limits, and the pixel answering the same GIF whatever happens.

type Row = Record<string, any>;
const state = vi.hoisted(() => ({
  ring: null as any,
  messages: [] as Row[],
  versions: [] as Row[],
  templates: [] as Row[],
  catalogue: [] as Row[],
  events: [] as Row[],
  dirty: [] as Row[],
  touches: [] as Row[],
  timeline: [] as Row[],
  refreshed: [] as string[],
  opportunities: [] as Row[],
  scopes: [] as string[],
  failDb: false,
  limited: false,
  user: null as any,
  gateAllowed: true,
  audits: [] as Row[],
  analyticsSql: [] as string[],
}));

vi.mock("@/lib/server/secret-keyring", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/secret-keyring")>();
  return { ...actual, getSecretKeyring: () => state.ring };
});
vi.mock("@/lib/server/rate-limit", () => ({
  checkRateLimit: async () => ({ allowed: !state.limited, remaining: 1, resetSeconds: 60 }),
  clientIpFromRequest: (request: Request) => request.headers.get("x-test-ip") ?? "203.0.113.7",
  connectionFromRequest: (request: Request) => request.headers.get("x-test-ip") ?? "203.0.113.7",
}));
vi.mock("@/lib/server/logger", () => ({ logEvent: () => undefined }));
// 22 Dec 2026: each recorded open/click refreshes the email's activity (comm-timeline's own rule set,
// proven against a real database in scripts/comm-composer-email-e2e.ts); here only that it is asked for.
vi.mock("@/lib/server/comm-timeline", () => ({
  syncMessageTimeline: async (_tx: unknown, input: { outboxId: string }) => { state.refreshed.push(input.outboxId); return { found: true }; },
}));

const norm = (sql: string) => sql.replace(/\s+/g, " ").trim();

function trackingTx(tenantId: string) {
  return {
    async query(sql: string, p: any[] = []) {
      const s = norm(sql);
      const out = (rows: Row[]) => ({ rows: rows.map((r) => ({ ...r })), rowCount: rows.length });
      if (s.includes(`from "CommunicationOutbox" o left join "MarketingCampaignRun" r`)) return out(state.messages.filter((m) => m.tenantId === p[0] && m.id === p[1]));
      if (s.includes(`from "MarketingCampaignVersion" v left join "MarketingCampaignVariant"`)) return out(state.versions.filter((v) => v.tenantId === p[0] && v.id === p[1]).map((v) => ({ templateId: v.templateId, content: v.content })));
      if (s.startsWith(`select id, "scopeKind", "scopeId", "variantKey", "linkKey"`)) return out(state.catalogue.filter((c) => c.tenantId === p[0] && c.scopeKind === p[1] && c.scopeId === p[2] && c.variantKey === p[3]).sort((a, b) => a.linkKey.localeCompare(b.linkKey)));
      if (s.startsWith(`select "editorType", "htmlBody", "textBody" from "CommunicationTemplate"`)) return out(state.templates.filter((t) => t.tenantId === p[0] && t.id === p[1]));
      if (s.startsWith(`insert into "CommunicationLinkCatalogue"`)) {
        const [id, tenant, scopeKind, scopeId, variantKey, templateId, linkKey, kind, label, sanitizedUrl, redirectBase, tracked, decision] = p;
        if (!state.catalogue.some((c) => c.tenantId === tenant && c.scopeKind === scopeKind && c.scopeId === scopeId && c.variantKey === variantKey && c.linkKey === linkKey)) {
          state.catalogue.push({ id, tenantId: tenant, scopeKind, scopeId, variantKey, templateId, linkKey, kind, label, sanitizedUrl, redirectBase, tracked, decision });
        }
        return out([]);
      }
      if (s.startsWith(`select id from "CommunicationTrackingEvent" where "tenantId" = $1 and "dedupeKey" = $2`)) {
        const since = new Date(p[2]).getTime() - p[3] * 1000;
        return out(state.events.filter((e) => e.tenantId === p[0] && e.dedupeKey === p[1] && e.occurredAt.getTime() >= since));
      }
      if (s.startsWith(`insert into "CommunicationTrackingEvent"`)) {
        const click = s.includes("'CLICK'");
        const [id, tenant, messageId] = p;
        const row = click
          ? { id, tenantId: tenant, messageId, kind: "CLICK", linkKey: p[3], occurredAt: new Date(p[4]), dedupeKey: p[5], suspectedAutomated: p[6], automationReasons: [...p[7]], clientClass: p[8] }
          : { id, tenantId: tenant, messageId, kind: "OPEN", linkKey: null, occurredAt: new Date(p[3]), dedupeKey: p[4], suspectedAutomated: p[5], automationReasons: [...p[6]], clientClass: p[7] };
        if (state.events.some((e) => e.tenantId === tenant && e.dedupeKey === row.dedupeKey)) return out([]);
        state.events.push(row);
        return out([{ id }]);
      }
      if (s.startsWith(`select id, "linkKey", "occurredAt" from "CommunicationTrackingEvent"`)) {
        const at = new Date(p[3]).getTime();
        return out(state.events.filter((e) => e.tenantId === p[0] && e.messageId === p[1] && e.kind === "CLICK" && e.id !== p[2] && Math.abs(e.occurredAt.getTime() - at) <= p[4] * 1000));
      }
      if (s.startsWith(`update "CommunicationTrackingEvent" set "suspectedAutomated" = true`)) {
        for (const e of state.events) if (e.tenantId === p[0] && p[1].includes(e.id)) { e.suspectedAutomated = true; if (!e.automationReasons.includes("LINK_BURST")) e.automationReasons.push("LINK_BURST"); }
        return out([]);
      }
      if (s.startsWith(`delete from "MarketingAttributionTouch"`)) {
        state.touches = state.touches.filter((t) => !(t.tenantId === p[0] && p[1].includes(t.trackingEventId)));
        return out([]);
      }
      if (s.startsWith(`insert into "CommunicationMessageEvent"`)) {
        expect(s).toContain("'PROVIDER'");
        if (!state.timeline.some((t) => t.inboxId === p[5])) state.timeline.push({ id: p[0], tenantId: p[1], outboxId: p[2], eventType: p[3], occurredAt: p[4], inboxId: p[5] });
        return out([]);
      }
      if (/^(savepoint|release savepoint|rollback to savepoint) comm_tracking_activity$/.test(s)) return out([]);
      if (s.startsWith(`insert into "CommunicationRollupDirty"`)) {
        if (!state.dirty.some((d) => d.tenantId === p[0] && d.bucketStart === p[1])) state.dirty.push({ tenantId: p[0], bucketStart: p[1] });
        return out([]);
      }
      if (s.startsWith(`select "leadId" from "Opportunity"`)) return out(state.opportunities.filter((o) => o.tenantId === p[0] && o.id === p[1]));
      if (s.startsWith(`insert into "MarketingAttributionTouch"`)) {
        if (!state.touches.some((t) => t.id === p[0] || (t.tenantId === p[1] && t.trackingEventId === p[9]))) {
          state.touches.push({ id: p[0], tenantId: p[1], recordId: p[2], campaign: p[3], metadata: JSON.parse(p[4]), occurredAt: p[5], messageId: p[6], campaignId: p[7], runId: p[8], trackingEventId: p[9] });
        }
        return out([]);
      }
      throw new Error(`unexpected SQL (${tenantId}): ${s.slice(0, 160)}`);
    },
  };
}

vi.mock("@/lib/server/comm-analytics-scope", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/comm-analytics-scope")>();
  return {
    ...actual,
    analyticsTenantScope: async (tenantId: string, work: (tx: any) => Promise<unknown>) => {
      state.scopes.push(tenantId);
      if (state.failDb) throw Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
      return work(trackingTx(tenantId));
    },
  };
});

// Analytics API stand-ins.
vi.mock("@/lib/server/auth", () => ({
  requireInternalUser: async () => {
    if (!state.user) throw new Error("UNAUTHORIZED");
    return state.user;
  },
}));
vi.mock("@/lib/server/comm-gates", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/comm-gates")>();
  return {
    ...actual,
    loadTenantCommunicationGateSnapshot: async () => ({}),
    evaluateCommunicationAction: () => (state.gateAllowed ? { allowed: true } : { allowed: false, code: "FORBIDDEN" }),
  };
});
vi.mock("@/lib/server/module-entitlements", () => ({ isModuleEnabledForTenant: async () => true }));
vi.mock("@/lib/server/date-format", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/date-format")>()), getTenantTimeZone: async () => "Asia/Kolkata" }));
vi.mock("@/lib/server/audit-write", () => ({ writeAuditRow: async (_user: unknown, row: Row) => { state.audits.push(row); } }));
vi.mock("@/lib/db/transaction", () => ({
  withTransaction: async (context: { tenantId: string }, work: (tx: any) => Promise<unknown>) => work({
    async query(sql: string, p: any[] = []) {
      const s = norm(sql);
      state.analyticsSql.push(s);
      expect(p[0] === context.tenantId || s.startsWith("select ($1::date)")).toBe(true);
      if (s.startsWith("select ($1::date)")) return { rows: [{ startsAt: new Date("2026-11-14T18:30:00Z"), endsAt: new Date("2026-12-14T18:30:00Z") }] };
      // CA-19/RE-04: per send day (node-postgres gives a date as a LOCAL-midnight Date, or a string).
      if (s.includes(`from "CommunicationRollupDaily" r`) && s.includes(`group by r."bucketDate"`)) return { rows: [
        { bucketDate: "2026-12-14", messages: 6, accepted: 6, delivered: 5, deliveredClickTracked: 5, clicksUnique: 1, clicksHumanUnique: 1, clicksTotal: 1, clicksAutomated: 0 },
        { bucketDate: new Date(2026, 11, 13), messages: 4, accepted: 4, delivered: 4, deliveredClickTracked: 4, clicksUnique: 2, clicksHumanUnique: 1, clicksTotal: 3, clicksAutomated: 1 },
      ] };
      if (s.includes(`from "CommunicationRollupDaily" r`)) return { rows: [{ campaignId: "camp-1", messages: 10, accepted: 10, delivered: 9, deliveredClickTracked: 9, clicksUnique: 3, clicksHumanUnique: 2, clicksTotal: 4, clicksAutomated: 1 }] };
      if (s.startsWith(`select id, name from "MarketingCampaign"`)) return { rows: [{ id: "camp-1", name: '=HYPERLINK("http://evil.example","win")' }] };
      if (s.startsWith("with conv as")) return { rows: [{ campaignId: "camp-1", runId: "run-1", variantKey: "A", linkKey: "link-1", conversions: 2, leadsConverted: 1, opportunitiesCreated: 1, opportunitiesWon: 0, attributedValue: null }] };
      if (s.includes(`from "CommunicationRollupDirty" where`)) return { rows: [{ refreshedAt: new Date("2026-12-14T09:00:00Z"), pending: 0, oldestPending: null }] };
      if (s.includes(`"timeZone" <> $2`)) return { rows: [{ n: 0 }] };
      throw new Error(`unexpected analytics SQL: ${s.slice(0, 160)}`);
    },
  }),
  withRestrictedTenantTransaction: async () => { throw new Error("not used"); },
}));

import { mintClickToken, mintOpenToken } from "@/lib/server/comm-tracking-token";
import { GET as clickGET, HEAD as clickHEAD } from "@/app/t/c/[token]/route";
import { GET as openGET } from "@/app/t/o/[token]/route";
import { GET as datasetGET } from "@/app/api/communications/analytics/[dataset]/route";

const TEMPLATE_HTML = [
  "<html><body>",
  '<a href="https://shop.example.com/sale?c={{code}}">Sale</a>',
  '<a href="https://shop.example.com/blog">Blog</a>',
  '<a href="https://shop.example.com/about">About</a>',
  '<a ses:no-track href="{{system.unsubscribe_url}}">Unsubscribe</a>',
  "</body></html>",
].join("");
const browser = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15";
const accepted = new Date(Date.now() - 3_600_000);

function seed() {
  state.ring = explicitSecretKeyring({ current: "k202612", keys: { k202612: randomBytes(32) } });
  state.messages = [
    { tenantId: "tA", id: "msg-a", dispatcher: "COMM_SERVICE", channel: "EMAIL", category: "MARKETING", templateId: "tpl-a", campaignRunId: "run-1", campaignVariantKey: "A", acceptedAt: accepted, createdAt: accepted, entityType: "LEAD", entityId: "lead-1", versionId: "ver-1", campaignId: "camp-1", campaignName: "Diwali sale" },
    { tenantId: "tA", id: "msg-tx", dispatcher: "COMM_SERVICE", channel: "EMAIL", category: "TRANSACTIONAL", templateId: "tpl-a", campaignRunId: null, campaignVariantKey: null, acceptedAt: accepted, createdAt: accepted, entityType: null, entityId: null, versionId: null, campaignId: null, campaignName: null },
    { tenantId: "tB", id: "msg-b", dispatcher: "COMM_SERVICE", channel: "EMAIL", category: "MARKETING", templateId: "tpl-b", campaignRunId: null, campaignVariantKey: null, acceptedAt: accepted, createdAt: accepted, entityType: "OPPORTUNITY", entityId: "opp-1", versionId: null, campaignId: null, campaignName: null },
  ];
  state.versions = [{ tenantId: "tA", id: "ver-1", templateId: "tpl-a", content: { category: "MARKETING", trackingMode: "ON", utmDefaults: { utm_source: "news" } } }];
  state.templates = [{ tenantId: "tA", id: "tpl-a", editorType: "custom_html", htmlBody: TEMPLATE_HTML, textBody: "x" }, { tenantId: "tB", id: "tpl-b", editorType: "custom_html", htmlBody: TEMPLATE_HTML, textBody: "x" }];
  state.catalogue = [];
  state.events = [];
  state.dirty = [];
  state.touches = [];
  state.timeline = [];
  state.refreshed = [];
  state.opportunities = [{ tenantId: "tB", id: "opp-1", leadId: "lead-b" }];
  state.scopes = [];
  state.failDb = false;
  state.limited = false;
}

const tokenFor = (over: Partial<{ tenantId: string; messageId: string; linkKey: string; destination: string }> = {}) =>
  mintClickToken({ tenantId: "tA", messageId: "msg-a", linkKey: "link-1", destination: "https://shop.example.com/sale?c=A%20B&utm_source=news", ...over }, state.ring);
const req = (token: string, init: { method?: string; ua?: string | null; ip?: string; headers?: Record<string, string> } = {}) => {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (init.ua !== null) headers["user-agent"] = init.ua ?? browser;
  if (init.ip) headers["x-test-ip"] = init.ip;
  return new Request(`https://crm.example/t/c/${token}`, { method: init.method ?? "GET", headers });
};
const ctx = (token: string) => ({ params: Promise.resolve({ token }) });
const click = (token: string, init?: Parameters<typeof req>[1]) => (init?.method === "HEAD" ? clickHEAD : clickGET)(req(token, init), ctx(token));

beforeEach(seed);

describe("GET /t/c/<token>", () => {
  it("redirects to exactly the catalogued destination, records one event, marks the cohort and writes one attribution touch", async () => {
    const token = tokenFor();
    const res = await click(token);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("https://shop.example.com/sale?c=A%20B&utm_source=news");
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(state.scopes).toEqual(["tA"]);
    expect(state.catalogue.map((c) => [c.linkKey, c.tracked, c.scopeKind, c.scopeId])).toEqual([
      ["link-1", true, "CAMPAIGN_VARIANT", "ver-1"], ["link-2", true, "CAMPAIGN_VARIANT", "ver-1"], ["link-3", true, "CAMPAIGN_VARIANT", "ver-1"], ["link-4", false, "CAMPAIGN_VARIANT", "ver-1"],
    ]);
    expect(state.events).toHaveLength(1);
    expect(state.events[0]).toMatchObject({ kind: "CLICK", linkKey: "link-1", suspectedAutomated: false, clientClass: "BROWSER" });
    expect(JSON.stringify(state.events[0])).not.toMatch(/203\.0\.113|Safari/);
    expect(state.dirty).toHaveLength(1);
    // WP-3I reads opens/clicks from the message timeline: one PROVIDER CLICK row keyed by the event.
    expect(state.timeline).toEqual([expect.objectContaining({ tenantId: "tA", outboxId: "msg-a", eventType: "CLICK", inboxId: state.events[0].id })]);
    expect(state.refreshed).toEqual(["msg-a"]);
    expect(state.touches).toEqual([expect.objectContaining({ recordId: "lead-1", campaignId: "camp-1", runId: "run-1", messageId: "msg-a", trackingEventId: state.events[0].id, metadata: expect.objectContaining({ linkKey: "link-1", variantKey: "A", model: "LAST_ELIGIBLE_COMMUNICATION_CLICK" }) })]);
  });

  it("is idempotent: a repeat from the same client within the window records nothing new; another client is a new event", async () => {
    const token = tokenFor();
    for (let i = 0; i < 3; i += 1) expect((await click(token)).status).toBe(302);
    expect(state.events).toHaveLength(1);
    expect(state.timeline).toHaveLength(1);
    expect(state.touches).toHaveLength(1);
    expect(state.catalogue).toHaveLength(4); // built once (append-only), never duplicated
    await click(token, { ip: "198.51.100.9" });
    expect(state.events).toHaveLength(2);
  });

  it("refuses tampered, junk or foreign-key tokens with a plain page and no database work", async () => {
    const token = tokenFor();
    const tampered = token.slice(0, -6) + (token.endsWith("AAAAAA") ? "BBBBBB" : "AAAAAA");
    const otherRing = explicitSecretKeyring({ current: "k202612", keys: { k202612: randomBytes(32) } });
    const foreign = mintClickToken({ tenantId: "tA", messageId: "msg-a", linkKey: "link-1", destination: "https://shop.example.com/sale" }, otherRing);
    for (const bad of [tampered, foreign, "junk", "c1.k202612.%3Cscript%3E"]) {
      const res = await click(bad);
      expect(res.status).toBe(404);
      expect(res.headers.get("location")).toBeNull();
      const body = await res.text();
      expect(body).toContain("Link not available");
      expect(body).not.toContain(bad.slice(0, 20));
      expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    }
    expect(state.scopes).toEqual([]);
    expect(state.events).toHaveLength(0);
  });

  it("no open redirect even with a leaked key: other hosts, other paths, untracked links, non-marketing mail and other workspaces' messages are refused", async () => {
    const forged = [
      tokenFor({ destination: "https://evil.example/sale" }),
      tokenFor({ destination: "https://shop.example.com/admin" }),
      tokenFor({ destination: "http://shop.example.com/sale" }),
      tokenFor({ linkKey: "link-4", destination: "https://shop.example.com/sale" }), // the unsubscribe link: never tracked
      tokenFor({ linkKey: "link-9" }), // not in the catalogue
      tokenFor({ messageId: "msg-tx" }), // transactional mail
      tokenFor({ messageId: "msg-b" }), // workspace B's message under workspace A's token
      tokenFor({ messageId: "msg-missing" }),
    ];
    for (const token of forged) {
      const res = await click(token);
      expect(res.status).toBe(404);
      expect(res.headers.get("location")).toBeNull();
    }
    expect(state.events).toHaveLength(0);
    expect(state.touches).toHaveLength(0);
  });

  it("flags scanners (redirected, recorded, never attributed) and records nothing for HEAD", async () => {
    const res = await click(tokenFor(), { ua: "Mozilla/5.0 (compatible; Proofpoint URL Defense)" });
    expect(res.status).toBe(302);
    expect(state.events[0]).toMatchObject({ suspectedAutomated: true, automationReasons: ["SCANNER_USER_AGENT"], clientClass: "SCANNER" });
    expect(state.touches).toHaveLength(0);
    const head = await click(tokenFor({ linkKey: "link-2", destination: "https://shop.example.com/blog" }), { method: "HEAD" });
    expect(head.status).toBe(302);
    expect(state.events).toHaveLength(1);
    await click(tokenFor({ linkKey: "link-3", destination: "https://shop.example.com/about" }), { ua: null, ip: "198.51.100.20" });
    expect(state.events[1]).toMatchObject({ suspectedAutomated: true, automationReasons: ["NO_USER_AGENT"] });
  });

  it("a burst of three links within seconds flags all of them and removes their attribution touches", async () => {
    await click(tokenFor());
    await click(tokenFor({ linkKey: "link-2", destination: "https://shop.example.com/blog" }));
    expect(state.touches).toHaveLength(2);
    await click(tokenFor({ linkKey: "link-3", destination: "https://shop.example.com/about" }));
    expect(state.events).toHaveLength(3);
    expect(state.events.every((e) => e.suspectedAutomated && e.automationReasons.includes("LINK_BURST"))).toBe(true);
    expect(state.touches).toHaveLength(0);
  });

  it("an opportunity message credits the opportunity's lead; outside a campaign no touch is written", async () => {
    state.versions.push({ tenantId: "tB", id: "never" });
    const res = await click(mintClickToken({ tenantId: "tB", messageId: "msg-b", linkKey: "link-1", destination: "https://shop.example.com/sale?c=1" }, state.ring));
    expect(res.status).toBe(302);
    expect(state.catalogue.every((c) => c.scopeKind === "TEMPLATE" && c.scopeId === "tpl-b" && c.variantKey === "-")).toBe(true);
    expect(state.events).toHaveLength(1);
    expect(state.touches).toHaveLength(0); // no campaign: not a campaign click
  });

  it("database trouble answers 503 without redirecting; rate limits answer 429", async () => {
    state.failDb = true;
    const down = await click(tokenFor());
    expect(down.status).toBe(503);
    expect(down.headers.get("location")).toBeNull();
    state.failDb = false;
    state.limited = true;
    const limited = await click(tokenFor());
    expect(limited.status).toBe(429);
    expect(limited.headers.get("location")).toBeNull();
  });
});

describe("GET /t/o/<token>", () => {
  const open = (token: string, ua = browser) => openGET(new Request(`https://crm.example/t/o/${token}`, { headers: { "user-agent": ua } }), ctx(token));

  it("always answers the same GIF; a valid marketing token records one open per client and minute", async () => {
    const token = mintOpenToken({ tenantId: "tA", messageId: "msg-a" }, state.ring);
    const first = await open(token);
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toBe("image/gif");
    const gif = Buffer.from(await first.arrayBuffer());
    await open(token);
    expect(state.events).toHaveLength(1);
    expect(state.events[0]).toMatchObject({ kind: "OPEN", suspectedAutomated: false });
    expect(state.timeline).toEqual([expect.objectContaining({ outboxId: "msg-a", eventType: "OPEN", inboxId: state.events[0].id })]);
    expect(state.refreshed).toEqual(["msg-a"]);
    for (const bad of ["junk", mintOpenToken({ tenantId: "tA", messageId: "msg-tx" }, state.ring)]) {
      const res = await open(bad);
      expect(res.status).toBe(200);
      expect(Buffer.from(await res.arrayBuffer()).equals(gif)).toBe(true);
    }
    expect(state.events).toHaveLength(1);
    await open(mintOpenToken({ tenantId: "tA", messageId: "msg-a" }, state.ring), "Mozilla/5.0 (via ggpht.com GoogleImageProxy)");
    expect(state.events[1]).toMatchObject({ clientClass: "IMAGE_PROXY", suspectedAutomated: false });
  });
});

describe("GET /api/communications/analytics/[dataset]", () => {
  const admin = { id: "u1", tenantId: "tA", roleId: "r1", isTenantAdmin: true };
  const call = (dataset: string, query = "") => datasetGET(new Request(`https://crm.example/api/communications/analytics/${dataset}${query}`), { params: Promise.resolve({ dataset }) });

  beforeEach(() => {
    state.user = admin;
    state.gateAllowed = true;
    state.audits = [];
    state.analyticsSql = [];
  });

  it("needs a session, an email campaign right, a known dataset and valid filters", async () => {
    state.user = null;
    expect((await call("comm_campaign_summary")).status).toBe(401);
    state.user = admin;
    state.gateAllowed = false;
    expect((await call("comm_campaign_summary")).status).toBe(403);
    state.gateAllowed = true;
    expect((await call("comm_campaign_nope")).status).toBe(404);
    for (const bad of ["?from=2026-13-01", "?from=2020-01-01&to=2026-12-01", "?windowDays=31", "?campaignId=a'b", "?format=xml"]) expect((await call("comm_campaign_summary", bad)).status).toBe(400);
  });

  it("the financial dataset is for Tenant Admins only", async () => {
    state.user = { ...admin, isTenantAdmin: false };
    const res = await call("comm_campaign_financial");
    expect(res.status).toBe(403);
    expect(state.analyticsSql.some((s) => s.includes("CommunicationCreditReservation"))).toBe(false);
  });

  it("returns tenant-scoped rows with rates, N/A, freshness, time zone and the attribution label", async () => {
    const res = await call("comm_campaign_summary", "?from=2026-11-15&to=2026-12-14");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body.rows[0]).toMatchObject({ campaignId: "camp-1", messages: 10, delivered: 9, clickRate: 0.3333, humanClickRate: 0.2222, openRateEstimate: null, opensUnique: null, attributedConversions: 2 });
    expect(body.meta).toMatchObject({ timeZone: "Asia/Kolkata", from: "2026-11-15", to: "2026-12-14", attribution: { model: "LAST_ELIGIBLE_COMMUNICATION_CLICK", windowDays: 7, label: "Attributed, not caused" } });
    expect(body.meta.freshness).toMatchObject({ pendingBuckets: 0, rawEventRetentionDays: 90, aggregateRetentionDays: 730 });
    expect(body.columns.find((c: Row) => c.key === "attributedConversions").label).toContain("attributed, not caused");
    expect(state.analyticsSql.filter((s) => !s.startsWith("select ($1::date)")).every((s) => s.includes(`"tenantId" = $1`) || s.includes(`"tenantId" = $1`))).toBe(true);
  });

  it("overview: one row of totals with rates from the summed counts; by day: one row per send day, oldest first (CA-19/RE-04)", async () => {
    const overview = await (await call("comm_campaign_overview", "?from=2026-11-15&to=2026-12-14")).json();
    expect(overview.rows).toHaveLength(1);
    expect(overview.rows[0]).toMatchObject({ messages: 10, delivered: 9, clickRate: 0.3333, openRateEstimate: null, attributedConversions: 2 });
    expect(state.analyticsSql.some((s) => s.includes(`from "CommunicationRollupDaily" r`) && !s.includes("group by"))).toBe(true);
    const daily = await (await call("comm_campaign_daily", "?from=2026-11-15&to=2026-12-14")).json();
    expect(daily.rows.map((row: Row) => row.day)).toEqual(["2026-12-13", "2026-12-14"]);
    expect(daily.rows[0]).toMatchObject({ messages: 4, delivered: 4, clicksUnique: 2, clickRate: 0.5 });
    expect(daily.columns.map((c: Row) => c.key)).toEqual(["day", "messages", "delivered", "opensUnique", "openRateEstimate", "clicksUnique", "clickRate", "bounced"]);
  });

  it("CSV export: formula injection neutralised, N/A written, caveats appended, audited", async () => {
    const res = await call("comm_campaign_summary", "?format=csv");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="comm_campaign_summary-[0-9-]+\.csv"$/);
    const csv = await res.text();
    expect(csv).toContain(`"'=HYPERLINK(""http://evil.example"",""win"")"`);
    expect(csv).not.toMatch(/(^|,)"=/m);
    expect(csv).toContain(`"N/A"`);
    expect(csv).toContain("Attributed, not caused");
    expect(state.audits).toEqual([expect.objectContaining({ action: "EXPORT", entityType: "COMMUNICATION_ANALYTICS", entityId: "comm_campaign_summary" })]);
  });
});
