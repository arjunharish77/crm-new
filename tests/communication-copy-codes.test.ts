import { describe, expect, it } from "vitest";
import { codeText, codesText, codeWithDetail, emailRouteLabel, outboxStatusLabel } from "@/lib/communication-copy/codes";
import { evaluateEmailSetupChecklist, type EmailSetupFacts } from "@/lib/communication-reports/setup-checklist";
import { routeBlockerLabels } from "@/components/communications/setup/email-setup-checklist";

// UI audit 2026-12-16 (PIECE-3 Batch A): the one helper that turns Communications' internal codes into
// plain words. Tenants never see a raw code or the vendor name; platform admins may get the code as detail.

const RAW = /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/;

describe("codeText", () => {
  it.each([
    ["FEATURE_OFF_COMMUNICATIONS_EMAIL", "Email through Unnatify turned on by Unnatify"],
    ["FEATURE_OFF_COMMUNICATIONS_EMAIL_DOMAINS", "Email domains turned on by Unnatify"],
    ["TRIAL_EXPIRED_COMMUNICATIONS_EMAIL", "Email through Unnatify: the trial has ended"],
    ["DNS_PENDING:AWAITING_DNS", "DNS records at your DNS provider"],
    ["SES_TENANT_NOT_ENABLED", "Sending isn't switched on for this workspace yet"],
    ["TEMPLATE_NOT_APPROVED", "Waiting for approval"],
    ["TEMPLATE_HTML_NOT_RENDERED", "Save the template once to build the email"],
    ["DKIM_NOT_SUCCESS", "A DKIM record was removed or changed at your DNS provider"],
    ["NO_SENDER", "A sender address"],
  ])("%s -> %s", (code, text) => {
    expect(codeText(code)).toBe(text);
  });

  it("compound codes: domain state with its provider error, configuration sets, sender category refusals", () => {
    expect(codeText("DOMAIN_FAILED:SES_ACCESS_DENIED")).toBe("Domain setup failed (our email service refused the request)");
    expect(codeText("DOMAIN_REVIEW_REQUIRED")).toBe("Domain needs a review by Unnatify");
    expect(codeText("CONFIGURATION_SET_MKT_MISSING")).toBe("Delivery tracking for marketing email not set up yet");
    expect(codeText("MARKETING:SENDER_REQUIRED")).toBe("A default sender for marketing email (no default sender is set)");
  });

  it("never shows a raw code or the vendor name to tenants, even for codes it doesn't know", () => {
    for (const code of ["SES_CANARY", "SES_SOMETHING_NEW", "DOMAIN_FAILED:SES_LIMIT", "SOME_FUTURE_CODE", "DNS_PENDING:VERIFICATION_TIMED_OUT", "BUSINESS_COMMUNICATION:SENDER_NOT_PERMITTED"]) {
      const text = codeText(code);
      expect(text, code).not.toMatch(RAW);
      expect(text, code).not.toMatch(/\bSES\b|Amazon/);
      expect(text.length, code).toBeGreaterThan(0);
    }
  });

  it("platform wording keeps the SES detail where staff need it", () => {
    expect(codeText("SES_ACCESS_DENIED", { audience: "platform" })).toBe("SES access denied");
    expect(codeText("DOMAIN_FAILED:SES_ACCESS_DENIED", { audience: "platform" })).toBe("Domain setup failed (SES access denied)");
    expect(codeWithDetail("MAIL_FROM_NOT_SUCCESS")).toEqual({ text: "The bounce subdomain's records were removed or changed at your DNS provider", code: "MAIL_FROM_NOT_SUCCESS" });
  });

  it("empty input gives empty text; lists are de-duplicated in order", () => {
    expect(codeText(null)).toBe("");
    expect(codeText("  ")).toBe("");
    expect(codesText(["REPUTATION_WARNING", "REPUTATION_WARNED", "NO_SENDER", null, ""])).toEqual(["Bounce or complaint rates are close to the limit", "A sender address"]);
  });
});

describe("routes and outbox statuses", () => {
  it("email routes in words for tenants and staff", () => {
    expect(emailRouteLabel("SES_CANARY")).toBe("Trial of Unnatify email");
    expect(emailRouteLabel("SES_CANARY", "platform")).toBe("SES canary (staff only)");
    expect(emailRouteLabel("SMTP", "platform")).toBe("SMTP (current mail server)");
    expect(emailRouteLabel("LEGACY")).toBe("Your own connector");
  });

  it("outbox statuses in words", () => {
    expect(outboxStatusLabel("UNKNOWN_ACCEPTANCE")).toBe("Waiting for the provider's answer");
    expect(outboxStatusLabel("FAILED")).toBe("Failed");
    expect(outboxStatusLabel("SOMETHING_ELSE")).toBe("Something else");
    expect(outboxStatusLabel(null)).toBe("—");
  });
});

describe("every code the setup checklist can produce reads as words", () => {
  const base = (): EmailSetupFacts => ({
    emergencyStop: false,
    tenantActive: true,
    features: [],
    sesTenant: { state: "PENDING", sendingStatus: null },
    domains: [
      { displayDomain: "a.example", state: "AWAITING_DNS", lastErrorCode: null },
      { displayDomain: "b.example", state: "FAILED", lastErrorCode: "SES_ACCESS_DENIED" },
    ],
    configurationSets: { TX: null, MKT: "DRIFTED" },
    senders: { active: 1, byCategory: { TRANSACTIONAL: "SENDER_REQUIRED", BUSINESS_COMMUNICATION: "SENDER_NOT_PERMITTED", MARKETING: null } },
    replyTo: { sendersWithReplyTo: 1, unusable: 1, pendingConfirmations: 0 },
    postalAddress: { supported: true, set: false },
    credits: { account: false, price: false, availableNow: null, postpaidHeadroom: false },
    routing: { state: "LEGACY", canaryPercent: 0, sesSince: null, legacyRollbackUntil: null },
    reputation: { supported: true, state: "RESTRICTED", observedState: "RESTRICTED", domainsNeedingAttention: 1, mode: "ENFORCE" },
  });

  it("no raw code and no vendor name in any item's missing list", () => {
    const { items } = evaluateEmailSetupChecklist(base());
    const missing = items.flatMap((item) => item.missing);
    expect(missing.length).toBeGreaterThan(5);
    for (const text of codesText(missing)) {
      expect(text).not.toMatch(RAW);
      expect(text).not.toMatch(/\bSES\b|Amazon/);
    }
  });

  it("no summary names Amazon SES", () => {
    const { items } = evaluateEmailSetupChecklist({ ...base(), domains: [{ displayDomain: "b.example", state: "PROVISIONING", lastErrorCode: null }] });
    for (const item of items) expect(item.summary, item.key).not.toMatch(/Amazon|\bSES\b/);
  });

  it("route blockers are named by checklist item, de-duplicated", () => {
    const { items } = evaluateEmailSetupChecklist(base());
    expect(routeBlockerLabels(["DOMAIN_UNVERIFIED", "CREDIT_ACCOUNT_MISSING", "PRICE_NOT_CONFIGURED", "FEATURE_DISABLED_EMAIL"], items))
      .toEqual(["Sending domain verified", "Credits and price", "Email features"]);
    expect(routeBlockerLabels(["SOMETHING_NEW"], items)).toEqual(["Something new"]);
  });
});
