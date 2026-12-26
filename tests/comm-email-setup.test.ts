import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Communications P2 WP-M: the "Email setup" checklist. Every item's states (done / needs action /
// in progress / info / pending), who fixes it (workspace admin vs Unnatify), the links, overall
// readiness, the route (Tenant Admin only, workspace from the session) and the rendered rows.

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
const setup = vi.hoisted(() => ({ calls: [] as unknown[] }));
const auth = vi.hoisted(() => ({ requireTenantAdmin: vi.fn() }));
vi.mock("@/lib/server/auth", () => auth);
vi.mock("@/lib/server/comm-email-setup", async (original) => ({
  ...(await original<object>()),
  getEmailSetupForTenant: vi.fn(async (user: unknown) => { setup.calls.push(user); return { generatedAt: "2026-12-14T06:00:00.000Z", items: [], progress: { done: 0, required: 7 }, readyToSend: false, routingReadiness: { ready: false, blockers: [], warnings: [] } }; }),
}));

import { evaluateEmailSetupChecklist, type EmailSetupFacts } from "@/lib/communication-reports/setup-checklist";
import { ChecklistRow, EmailSetupChecklist } from "@/components/communications/setup/email-setup-checklist";
import { EmailSetupError } from "@/lib/server/comm-email-setup";
import { GET as setupRoute } from "@/app/api/communications/email-setup/route";

const ready = (): EmailSetupFacts => ({
  emergencyStop: false,
  tenantActive: true,
  features: [
    { key: "COMMUNICATIONS_EMAIL", name: "Email through Unnatify", state: "ON", trialEndsAt: null },
    { key: "COMMUNICATIONS_EMAIL_BULK", name: "Bulk email", state: "OFF", trialEndsAt: null },
    { key: "COMMUNICATIONS_EMAIL_WORKFLOW", name: "Workflow email", state: "ON", trialEndsAt: null },
    { key: "COMMUNICATIONS_EMAIL_API", name: "Email by API", state: "OFF", trialEndsAt: null },
    { key: "COMMUNICATIONS_EMAIL_CAMPAIGNS", name: "Email campaigns", state: "OFF", trialEndsAt: null },
    { key: "COMMUNICATIONS_EMAIL_DOMAINS", name: "Email domains", state: "ON", trialEndsAt: null },
  ],
  sesTenant: { state: "ACTIVE", sendingStatus: "ENABLED" },
  domains: [{ displayDomain: "acme.example", state: "VERIFIED", lastErrorCode: null, dmarc: "FOUND" }],
  configurationSets: { TX: "READY", MKT: "READY" },
  senders: { active: 2, byCategory: { TRANSACTIONAL: null, BUSINESS_COMMUNICATION: null, MARKETING: null } },
  replyTo: { sendersWithReplyTo: 0, unusable: 0, pendingConfirmations: 0 },
  postalAddress: { supported: true, set: true },
  credits: { account: true, price: true, availableNow: 940, postpaidHeadroom: false },
  routing: { state: "LEGACY", canaryPercent: 0, sesSince: null, legacyRollbackUntil: null },
  reputation: { supported: true, state: "NORMAL", observedState: "NORMAL", domainsNeedingAttention: 0, mode: "OBSERVE" },
});
const item = (facts: EmailSetupFacts, key: string) => evaluateEmailSetupChecklist(facts).items.find(i => i.key === key)!;

describe("checklist states", () => {
  it("a fully set-up workspace is ready; optional and info items don't block", () => {
    const result = evaluateEmailSetupChecklist(ready());
    expect(result.readyToSend).toBe(true);
    expect(result.progress).toEqual({ done: 7, required: 7 });
    expect(item(ready(), "replyTo")).toMatchObject({ status: "INFO", required: false });
    expect(item(ready(), "routing")).toMatchObject({ status: "INFO", fixedBy: "PLATFORM", required: false });
    expect(result.items.map(i => i.key)).toEqual(["features", "domain", "dmarc", "configurationSets", "sender", "replyTo", "postalAddress", "credits", "reputation", "routing"]);
  });

  it("features: the emergency stop, an inactive workspace and switched-off features are Unnatify's to fix", () => {
    expect(item({ ...ready(), emergencyStop: true }, "features")).toMatchObject({ status: "ACTION", fixedBy: "PLATFORM", missing: ["COMMUNICATIONS_PAUSED"] });
    expect(item({ ...ready(), tenantActive: false }, "features")).toMatchObject({ status: "ACTION", missing: ["TENANT_INACTIVE"] });
    const off = ready();
    off.features = off.features.map(f => f.key === "COMMUNICATIONS_EMAIL" ? { ...f, state: "TRIAL_EXPIRED" } : f);
    expect(item(off, "features")).toMatchObject({ status: "ACTION", fixedBy: "PLATFORM", missing: ["TRIAL_EXPIRED_COMMUNICATIONS_EMAIL"] });
    const trial = ready();
    trial.features = trial.features.map(f => f.key === "COMMUNICATIONS_EMAIL" ? { ...f, state: "TRIAL", trialEndsAt: "2026-12-31T00:00:00.000Z" } : f);
    expect(item(trial, "features")).toMatchObject({ status: "DONE" });
    expect(item(trial, "features").summary).toContain("trial until 2026-12-31");
    expect(evaluateEmailSetupChecklist({ ...ready(), emergencyStop: true }).readyToSend).toBe(false);
  });

  it("DMARC: a warning on a verified domain without it, never a blocker, and nothing before a domain is verified", () => {
    const withDmarc = (dmarc?: "FOUND" | "MISSING" | "UNKNOWN", state = "VERIFIED") => ({ ...ready(), domains: [{ displayDomain: "acme.example", state, lastErrorCode: null, dmarc }] });
    expect(item(withDmarc("FOUND"), "dmarc")).toMatchObject({ status: "DONE", required: false });
    expect(item(withDmarc("MISSING"), "dmarc")).toMatchObject({ status: "ACTION", fixedBy: "CLIENT_ADMIN", required: false, missing: ["DMARC_MISSING"] });
    expect(item(withDmarc("MISSING"), "dmarc").summary).toContain("acme.example");
    expect(item(withDmarc("UNKNOWN"), "dmarc").status).toBe("INFO");
    expect(item(withDmarc(undefined), "dmarc").status).toBe("INFO");
    expect(evaluateEmailSetupChecklist(withDmarc("MISSING"))).toMatchObject({ readyToSend: true, progress: { done: 7, required: 7 } });
    expect(item(withDmarc("MISSING", "AWAITING_DNS"), "dmarc")).toBeUndefined();
  });

  it("domain: none, DNS pending, provisioning, broken, verified but SES sending off", () => {
    expect(item({ ...ready(), domains: [] }, "domain")).toMatchObject({ status: "ACTION", fixedBy: "CLIENT_ADMIN", href: "/dashboard/communications/domains", missing: ["NO_DOMAIN"] });
    const noFeature = ready();
    noFeature.domains = [];
    noFeature.features = noFeature.features.map(f => f.key === "COMMUNICATIONS_EMAIL_DOMAINS" ? { ...f, state: "OFF" } : f);
    expect(item(noFeature, "domain")).toMatchObject({ status: "ACTION", fixedBy: "PLATFORM", href: null });
    expect(item({ ...ready(), domains: [{ displayDomain: "acme.example", state: "AWAITING_DNS", lastErrorCode: null }] }, "domain")).toMatchObject({ status: "ACTION", fixedBy: "CLIENT_ADMIN", missing: ["DNS_PENDING:AWAITING_DNS"] });
    expect(item({ ...ready(), domains: [{ displayDomain: "acme.example", state: "VERIFICATION_TIMED_OUT", lastErrorCode: null }] }, "domain").fixedBy).toBe("CLIENT_ADMIN");
    expect(item({ ...ready(), domains: [{ displayDomain: "acme.example", state: "PROVISIONING", lastErrorCode: null }] }, "domain")).toMatchObject({ status: "WAITING", fixedBy: "PLATFORM" });
    expect(item({ ...ready(), domains: [{ displayDomain: "acme.example", state: "FAILED", lastErrorCode: "SES_LIMIT" }] }, "domain")).toMatchObject({ status: "ACTION", fixedBy: "PLATFORM", missing: ["DOMAIN_FAILED:SES_LIMIT"] });
    expect(item({ ...ready(), sesTenant: { state: "ACTIVE", sendingStatus: "PAUSED" } }, "domain")).toMatchObject({ status: "ACTION", fixedBy: "PLATFORM", missing: ["SES_TENANT_NOT_ENABLED"] });
    expect(item({ ...ready(), domains: [{ displayDomain: "old.example", state: "REMOVED", lastErrorCode: null }] }, "domain").missing).toEqual(["NO_DOMAIN"]);
  });

  it("configuration sets: waiting while being created, Unnatify's action when broken", () => {
    expect(item({ ...ready(), configurationSets: { TX: "PENDING", MKT: null } }, "configurationSets")).toMatchObject({ status: "WAITING", fixedBy: "PLATFORM", missing: ["CONFIGURATION_SET_TX_PENDING", "CONFIGURATION_SET_MKT_MISSING"] });
    expect(item({ ...ready(), configurationSets: { TX: "READY", MKT: "DRIFTED" } }, "configurationSets")).toMatchObject({ status: "ACTION", fixedBy: "PLATFORM" });
  });

  it("sender: none, partial defaults, all categories", () => {
    expect(item({ ...ready(), senders: { active: 0, byCategory: { TRANSACTIONAL: "SENDER_REQUIRED", BUSINESS_COMMUNICATION: "SENDER_REQUIRED", MARKETING: "SENDER_REQUIRED" } } }, "sender"))
      .toMatchObject({ status: "ACTION", fixedBy: "CLIENT_ADMIN", missing: ["NO_SENDER"], href: "/dashboard/communications/senders" });
    const partial = item({ ...ready(), senders: { active: 1, byCategory: { TRANSACTIONAL: null, BUSINESS_COMMUNICATION: null, MARKETING: "SENDER_REQUIRED" } } }, "sender");
    expect(partial).toMatchObject({ status: "ACTION", missing: ["MARKETING:SENDER_REQUIRED"] });
    expect(partial.summary).toContain("marketing");
    expect(item(ready(), "sender")).toMatchObject({ status: "DONE", fixedBy: "NONE" });
  });

  it("Reply-To: unconfirmed blocks those senders, pending waits, set is done, none is optional", () => {
    expect(item({ ...ready(), replyTo: { sendersWithReplyTo: 2, unusable: 1, pendingConfirmations: 1 } }, "replyTo")).toMatchObject({ status: "ACTION", fixedBy: "CLIENT_ADMIN", missing: ["REPLY_TO_UNVERIFIED"] });
    expect(item({ ...ready(), replyTo: { sendersWithReplyTo: 0, unusable: 0, pendingConfirmations: 1 } }, "replyTo")).toMatchObject({ status: "WAITING" });
    expect(item({ ...ready(), replyTo: { sendersWithReplyTo: 1, unusable: 0, pendingConfirmations: 0 } }, "replyTo")).toMatchObject({ status: "DONE" });
    expect(evaluateEmailSetupChecklist({ ...ready(), replyTo: { sendersWithReplyTo: 2, unusable: 1, pendingConfirmations: 0 } }).readyToSend).toBe(true);
  });

  it("postal address: missing is the client's action; a missing field is pending and doesn't block", () => {
    expect(item({ ...ready(), postalAddress: { supported: true, set: false } }, "postalAddress")).toMatchObject({ status: "ACTION", fixedBy: "CLIENT_ADMIN", missing: ["POSTAL_ADDRESS_REQUIRED"], href: "/dashboard/settings/messaging/email-preferences" });
    expect(evaluateEmailSetupChecklist({ ...ready(), postalAddress: { supported: true, set: false } }).readyToSend).toBe(false);
    const pending = { ...ready(), postalAddress: { supported: false, set: false } };
    expect(item(pending, "postalAddress")).toMatchObject({ status: "NOT_AVAILABLE", missing: ["POSTAL_ADDRESS_FIELD_PENDING"] });
    expect(evaluateEmailSetupChecklist(pending).readyToSend).toBe(true);
  });

  it("credits: account, price and balance are Unnatify's to set", () => {
    expect(item({ ...ready(), credits: { account: false, price: false, availableNow: null, postpaidHeadroom: false } }, "credits")).toMatchObject({ status: "ACTION", fixedBy: "PLATFORM", missing: ["CREDIT_ACCOUNT_MISSING"] });
    expect(item({ ...ready(), credits: { account: true, price: false, availableNow: 10, postpaidHeadroom: false } }, "credits").missing).toEqual(["PRICE_NOT_CONFIGURED"]);
    expect(item({ ...ready(), credits: { account: true, price: true, availableNow: 0, postpaidHeadroom: false } }, "credits").missing).toEqual(["NO_CREDITS_AVAILABLE"]);
    expect(item({ ...ready(), credits: { account: true, price: true, availableNow: 0, postpaidHeadroom: true } }, "credits").status).toBe("DONE");
  });

  it("routing: legacy and canary are info, SES and blocked are done", () => {
    expect(item({ ...ready(), routing: { state: "SES_CANARY", canaryPercent: 10, sesSince: null, legacyRollbackUntil: null } }, "routing").summary).toContain("10%");
    expect(item({ ...ready(), routing: { state: "SES", canaryPercent: 0, sesSince: "2026-12-01T00:00:00Z", legacyRollbackUntil: "2026-12-15T00:00:00Z" } }, "routing")).toMatchObject({ status: "DONE" });
    expect(item({ ...ready(), routing: { state: "BLOCKED", canaryPercent: 0, sesSince: null, legacyRollbackUntil: null } }, "routing").status).toBe("DONE");
  });

  it("reputation: warned is the client's action; restricted and paused need both; observe mode warns only", () => {
    expect(item({ ...ready(), reputation: { ...ready().reputation, state: "WARNED", observedState: "WARNED" } }, "reputation")).toMatchObject({ status: "ACTION", fixedBy: "CLIENT_ADMIN" });
    expect(item({ ...ready(), reputation: { ...ready().reputation, state: "PAUSED", observedState: "PAUSED" } }, "reputation")).toMatchObject({ status: "ACTION", fixedBy: "BOTH", missing: ["REPUTATION_PAUSED"] });
    const observed = item({ ...ready(), reputation: { ...ready().reputation, state: "NORMAL", observedState: "PAUSED" } }, "reputation");
    expect(observed).toMatchObject({ status: "ACTION", missing: ["REPUTATION_WARNING"] });
    expect(observed.summary).not.toContain("paused");
    expect(item({ ...ready(), reputation: { ...ready().reputation, supported: false } }, "reputation").status).toBe("NOT_AVAILABLE");
  });
});

describe("rendering", () => {
  it("shows the status, who does it and a link only for the workspace admin's items", () => {
    const facts = { ...ready(), domains: [], credits: { account: false, price: false, availableNow: null, postpaidHeadroom: false } };
    const result = evaluateEmailSetupChecklist(facts);
    const html = renderToStaticMarkup(createElement(EmailSetupChecklist, { view: { generatedAt: "x", ...result, routingReadiness: { ready: false, blockers: ["DOMAIN_UNVERIFIED"], warnings: [] } } }));
    expect(html).toContain("Not ready yet");
    expect(html).toContain("For you to do"); // S2: your part and Unnatify's part are separate lists
    expect(html).toContain("Unnatify is doing");
    expect(html.indexOf("For you to do")).toBeLessThan(html.indexOf("Unnatify is doing"));
    expect(html).toContain("Unnatify");
    expect(html).toContain('href="/dashboard/settings/messaging/email?section=domains"'); // the Domains tab of Settings › Messaging & AI › Email
    expect(html).not.toContain('href="/dashboard/settings/messaging/email-credits"'); // credits are Unnatify's
    // UI audit SU-01/SU-02/SU-04: no raw codes for tenants, route blockers named by item, fix buttons say what they do.
    expect(html).not.toMatch(/DOMAIN_UNVERIFIED|NO_DOMAIN|CREDIT_ACCOUNT_MISSING|Missing:/);
    expect(html).toContain("Unnatify will switch your email on once these are done: Sending domain verified.");
    expect(html).toContain(">Add a domain</a>");
    expect(html).not.toContain(">Open</a>");
    expect(html).not.toContain("Amazon");
    const staff = renderToStaticMarkup(createElement(EmailSetupChecklist, { view: { generatedAt: "x", ...result, routingReadiness: { ready: false, blockers: [], warnings: [] } }, showCodes: true }));
    expect(staff).toContain("Codes (Super Admin): NO_DOMAIN");
    const done = renderToStaticMarkup(createElement(ChecklistRow, { item: item(ready(), "sender") }));
    expect(done).toContain("Done");
    expect(done).not.toContain("Who fixes it");
  });
});

describe("service and route", () => {
  beforeEach(() => { setup.calls = []; auth.requireTenantAdmin.mockReset(); });

  it("the service refuses non-admins, partners and a missing workspace before reading", async () => {
    const { getEmailSetupForTenant: realGetEmailSetup } = await vi.importActual<typeof import("@/lib/server/comm-email-setup")>("@/lib/server/comm-email-setup");
    await expect(realGetEmailSetup({ id: "u", tenantId: "t1", isTenantAdmin: false })).rejects.toBeInstanceOf(EmailSetupError);
    await expect(realGetEmailSetup({ id: "u", tenantId: "t1", isTenantAdmin: true, isPartner: true })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(realGetEmailSetup({ id: "u", tenantId: null, isTenantAdmin: true })).rejects.toMatchObject({ code: "TENANT_REQUIRED" });
  });

  it("401 signed out, 403 for non-admins, 200 no-store with the session user", async () => {
    auth.requireTenantAdmin.mockRejectedValueOnce(new Error("UNAUTHORIZED"));
    expect((await setupRoute(new Request("http://x/api/communications/email-setup"))).status).toBe(401);
    auth.requireTenantAdmin.mockRejectedValueOnce(new Error("FORBIDDEN"));
    expect((await setupRoute(new Request("http://x/api/communications/email-setup"))).status).toBe(403);
    const admin = { id: "u-admin", tenantId: "t1", isTenantAdmin: true };
    auth.requireTenantAdmin.mockResolvedValueOnce(admin);
    const response = await setupRoute(new Request("http://x/api/communications/email-setup?tenantId=t2"));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(setup.calls).toEqual([admin]);
  });
});
