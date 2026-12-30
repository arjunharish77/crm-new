import { describe, expect, it } from "vitest";
import { checkRecipientEligibility, effectiveDecision, isSignInCode, legacySendBlockedByPreferences, type EligibilityFacts } from "@/lib/communication-preferences/eligibility";
import { DEFAULT_PURPOSES, effectivePurposes, validateBasisChange, validateNewPurpose, validatePurposePatch, type ConsentPurpose } from "@/lib/communication-preferences/purposes";

// P2 WP-H eligibility as simplified by the owner decision of 14 Dec 2026 (do-not-contact flags), plus purpose validation.
const now = new Date("2026-12-14T10:00:00Z");
const purpose = (key: string) => DEFAULT_PURPOSES.find(item => item.key === key)!;
const facts = (overrides: Partial<EligibilityFacts> = {}): EligibilityFacts => ({ recipientValid: true, suppressions: [], purpose: null, decisions: [], now, ...overrides });
const tenant = (purposeKey: string | null) => ({ scope: "TENANT" as const, channel: "EMAIL" as const, purposeKey });
const at = (iso: string) => new Date(iso);

// Owner decision 14 Dec 2026 (do-not-contact flags) SUPERSEDES Q8 for sending: Do not Email OR an active
// suppression refuses; everything else is allowed for every category. These tests replace the earlier Q8
// expectations (purpose consent, OPTED_OUT/CONSENT_REQUIRED decisions), which the decision no longer uses.
describe("do-not-contact rule: flag or suppression refuses, every category", () => {
  for (const key of ["transactional", "business_updates", "newsletter", "events", "admissions_offers"]) {
    it(`${key}: allowed with no record at all (marketing no longer needs recorded consent)`, () => {
      expect(checkRecipientEligibility(tenant(key), facts({ purpose: purpose(key) }))).toEqual({ allowed: true, basis: "OPT_OUT_BASIS", category: purpose(key).category });
    });
    it(`${key}: Do not Email refuses with DO_NOT_EMAIL`, () => {
      expect(checkRecipientEligibility(tenant(key), facts({ purpose: purpose(key), doNotEmail: true }))).toEqual({ allowed: false, code: "DO_NOT_EMAIL", category: purpose(key).category });
    });
  }
  it("consent decisions no longer decide: an old purpose opt-out, a RESET or recorded consent changes nothing", () => {
    for (const decisions of [
      [{ scopeKey: "purpose:newsletter", status: "OPTED_OUT" as const, occurredAt: at("2026-12-01T00:00:00Z") }],
      [{ scopeKey: "channel", status: "RESET" as const, occurredAt: at("2026-12-01T00:00:00Z") }],
      [{ scopeKey: "category:MARKETING", status: "OPTED_IN" as const, occurredAt: at("2026-12-01T00:00:00Z") }],
    ]) {
      expect(checkRecipientEligibility(tenant("newsletter"), facts({ purpose: purpose("newsletter"), decisions })).allowed).toBe(true);
    }
  });
  it("purposes are labels now: a missing, unknown or inactive purpose doesn't refuse", () => {
    expect(checkRecipientEligibility(tenant(null), facts())).toEqual({ allowed: true, basis: "OPT_OUT_BASIS", category: null });
    expect(checkRecipientEligibility(tenant("nope"), facts({ purpose: null })).allowed).toBe(true);
    expect(checkRecipientEligibility(tenant("events"), facts({ purpose: { ...purpose("events"), isActive: false } })).allowed).toBe(true);
  });
  it("a caller that leaves the fact out is treated as not flagged", () => {
    expect(checkRecipientEligibility(tenant("transactional"), facts({ purpose: purpose("transactional"), doNotEmail: undefined })).allowed).toBe(true);
  });
});

describe("the suppression list is kept: hard bounces and complaints (and manual / legacy unsubscribe) always suppress", () => {
  for (const key of ["transactional", "business_updates", "newsletter"]) {
    for (const reason of ["HARD_BOUNCE", "COMPLAINT", "MANUAL", "UNSUBSCRIBE"] as const) {
      it(`${reason} blocks ${key}`, () => {
        const result = checkRecipientEligibility(tenant(key), facts({ purpose: purpose(key), suppressions: [{ reason }] }));
        expect(result).toMatchObject({ allowed: false, code: "SUPPRESSED", detail: reason });
      });
    }
  }
  it("a suppression is reported before Do not Email (the more specific reason)", () => {
    expect(checkRecipientEligibility(tenant("transactional"), facts({ purpose: purpose("transactional"), suppressions: [{ reason: "HARD_BOUNCE" }], doNotEmail: true }))).toMatchObject({ code: "SUPPRESSED", detail: "HARD_BOUNCE" });
  });
  it("the most severe reason is reported; an expired suppression no longer blocks", () => {
    expect(checkRecipientEligibility(tenant("transactional"), facts({ purpose: purpose("transactional"), suppressions: [{ reason: "MANUAL" }, { reason: "COMPLAINT" }] }))).toMatchObject({ detail: "COMPLAINT" });
    expect(checkRecipientEligibility(tenant("transactional"), facts({ purpose: purpose("transactional"), suppressions: [{ reason: "MANUAL", expiresAt: "2026-12-13T00:00:00Z" }] })).allowed).toBe(true);
  });
  it("effectiveDecision (still used for history views): newest wins, ties go to the narrower scope and to the opt-out", () => {
    const t = at("2026-12-01T00:00:00Z");
    expect(effectiveDecision([{ scopeKey: "channel", status: "OPTED_OUT", occurredAt: t }, { scopeKey: "purpose:newsletter", status: "OPTED_IN", occurredAt: t }], ["purpose:newsletter", "category:MARKETING", "channel"])?.status).toBe("OPTED_IN");
    expect(effectiveDecision([{ scopeKey: "channel", status: "OPTED_IN", occurredAt: t }, { scopeKey: "channel", status: "OPTED_OUT", occurredAt: t }], ["channel"])?.status).toBe("OPTED_OUT");
  });
});

describe("other refusals", () => {
  it("invalid address", () => {
    expect(checkRecipientEligibility(tenant("transactional"), facts({ recipientValid: false, purpose: purpose("transactional") }))).toMatchObject({ code: "RECIPIENT_INVALID" });
    expect(checkRecipientEligibility(tenant("transactional"), facts({ recipientValid: false, doNotEmail: true }))).toMatchObject({ code: "RECIPIENT_INVALID" });
  });
  it("platform scope checks only the P1 platform suppression, never the tenant flag", () => {
    expect(checkRecipientEligibility({ scope: "PLATFORM", channel: "EMAIL" }, facts({ doNotEmail: true }))).toEqual({ allowed: true, basis: "PLATFORM", category: "PLATFORM" });
    expect(checkRecipientEligibility({ scope: "PLATFORM", channel: "EMAIL" }, facts({ suppressions: [{ reason: "HARD_BOUNCE" }] }))).toMatchObject({ allowed: false, code: "SUPPRESSED", category: "PLATFORM" });
  });
});

describe("legacy B10 path: the same two refusals", () => {
  it("never requires consent; blocks on a suppression or Do not Email, nothing else", () => {
    expect(legacySendBlockedByPreferences(facts())).toBeNull();
    expect(legacySendBlockedByPreferences(facts({ suppressions: [{ reason: "UNSUBSCRIBE" }] }))).toBe("SUPPRESSED");
    expect(legacySendBlockedByPreferences(facts({ doNotEmail: true }))).toBe("DO_NOT_EMAIL");
    expect(legacySendBlockedByPreferences(facts({ decisions: [{ scopeKey: "channel", status: "OPTED_OUT", occurredAt: at("2026-12-01T00:00:00Z") }] }))).toBeNull();
    expect(legacySendBlockedByPreferences(facts({ recipientValid: false, doNotEmail: true }))).toBeNull();
  });
});

describe("a portal's sign-in code (owner, 30 Dec 2026)", () => {
  it("only the code itself is one: news, receipts and everything else follow the switches", () => {
    expect(["PORTAL_CODE", "PORTAL_MESSAGE", "PORTAL_RECEIPT", "MANUAL", "portal_code", "", null, undefined].filter((source) => isSignInCode(source))).toEqual(["PORTAL_CODE"]);
  });
});

describe("purposes", () => {
  it("starter set: two opt-out purposes, three opt-in marketing purposes (owner I5); stored rows win over defaults", () => {
    expect(DEFAULT_PURPOSES.map(p => [p.key, p.category, p.consentMode])).toEqual([
      ["transactional", "TRANSACTIONAL", "OPT_OUT"], ["business_updates", "BUSINESS", "OPT_OUT"], ["newsletter", "MARKETING", "OPT_IN"], ["events", "MARKETING", "OPT_IN"], ["admissions_offers", "MARKETING", "OPT_IN"],
    ]);
    const merged = effectivePurposes([{ ...purpose("events"), label: "Open days", isActive: false }]);
    expect(merged).toHaveLength(5);
    expect(merged.find(p => p.key === "events")).toMatchObject({ label: "Open days", isActive: false });
  });
  it("a new purpose always starts on the Q8 default for its category", () => {
    expect(validateNewPurpose({ key: "product_news", label: "Product news", category: "MARKETING" })).toMatchObject({ ok: true, value: { consentMode: "OPT_IN" } });
    expect(validateNewPurpose({ key: "receipts", label: "Receipts", category: "TRANSACTIONAL" })).toMatchObject({ ok: true, value: { consentMode: "OPT_OUT" } });
    expect(validateNewPurpose({ key: "Bad Key", label: "x", category: "MARKETING" })).toEqual({ ok: false, code: "PURPOSE_KEY_INVALID" });
    expect(validateNewPurpose({ key: "ok_key", label: "", category: "MARKETING" })).toEqual({ ok: false, code: "PURPOSE_LABEL_INVALID" });
    expect(validatePurposePatch({ isActive: "yes" })).toEqual({ ok: false, code: "PURPOSE_ACTIVE_INVALID" });
  });
  it("marketing to opt-out needs a lawful basis other than consent and a statement of at least 20 characters", () => {
    const marketing = { category: "MARKETING" as const, consentMode: "OPT_IN" as const };
    const statement = "Existing customers who bought a course in the last 12 months.";
    expect(validateBasisChange(marketing, { consentMode: "OPT_OUT", statement })).toEqual({ ok: false, code: "LAWFUL_BASIS_REQUIRED" });
    expect(validateBasisChange(marketing, { consentMode: "OPT_OUT", lawfulBasis: "CONSENT", statement })).toEqual({ ok: false, code: "LAWFUL_BASIS_REQUIRED" });
    expect(validateBasisChange(marketing, { consentMode: "OPT_OUT", lawfulBasis: "LEGITIMATE_INTEREST", statement: "too short" })).toEqual({ ok: false, code: "LAWFUL_BASIS_STATEMENT_REQUIRED" });
    expect(validateBasisChange(marketing, { consentMode: "OPT_OUT", lawfulBasis: "LEGITIMATE_INTEREST", statement })).toEqual({ ok: true, value: { consentMode: "OPT_OUT", lawfulBasis: "LEGITIMATE_INTEREST", statement, keepStatementOnPurpose: true } });
    expect(validateBasisChange(marketing, { consentMode: "OPT_IN", statement })).toEqual({ ok: false, code: "BASIS_UNCHANGED" });
  });
  it("making any purpose stricter (opt-in) needs only the reason", () => {
    expect(validateBasisChange({ category: "BUSINESS", consentMode: "OPT_OUT" }, { consentMode: "OPT_IN", statement: "Our counsellors asked for explicit consent." })).toMatchObject({ ok: true, value: { consentMode: "OPT_IN", keepStatementOnPurpose: false } });
  });
});
