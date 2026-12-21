import { describe, expect, it } from "vitest";
import { SES_ERROR_NAME_RULES } from "../apps/communications/src/ses/errors";
import { SES_GUARD_HOLD_REASONS, SES_SETTINGS_MISMATCH_HOLD_CODES } from "../apps/communications/src/ses/adapter";
import { COMM_HOLD_ERROR_CODES } from "@/lib/server/comm-operation-support";

// Wiring WP-7 ↔ WP-5: every SES failure the adapter HOLDS (outcome TRANSIENT without being a plain
// retryable network/throttle failure) must be a code the CRM holds without spending the intent's
// attempt budget (COMM_HOLD_ERROR_CODES), or held auth mail would still run out of attempts.
const ADAPTER_DECIDED_HOLDS = [
  "SES_ACCOUNT_NOT_CONFIGURED",
  "SES_ACCOUNT_MISMATCH",
  "SES_REGION_MISMATCH",
  "SES_TENANT_CONFIGURATION", // BadRequest mentioning the tenant / configuration set
  "SES_ACCESS_DENIED", // unnamed 403
  "SES_SEND_MODE_OFF",
  "SES_SENDER_PAUSED",
  "SES_TENANT_PAUSED", // review fix 22 Dec 2026: one workspace paused on its own
  // Review M-4: CRM/service settings mismatches and guard refusals of SES-routed recipients.
  ...SES_SETTINGS_MISMATCH_HOLD_CODES,
  ...SES_GUARD_HOLD_REASONS,
];

describe("SES held failures are CRM hold codes", () => {
  it("covers every CONFIGURATION and ACCOUNT_PAUSED rule plus the adapter's own holds", () => {
    const held = Object.values(SES_ERROR_NAME_RULES)
      .filter(rule => rule.failureClass === "CONFIGURATION" || rule.failureClass === "ACCOUNT_PAUSED")
      .map(rule => rule.errorCode);
    expect(held).toEqual(expect.arrayContaining(["SES_SENDING_PAUSED", "SES_ACCOUNT_SUSPENDED", "SES_ACCESS_DENIED"]));
    const missing = [...new Set([...held, ...ADAPTER_DECIDED_HOLDS])].filter(code => !COMM_HOLD_ERROR_CODES.has(code));
    expect(missing).toEqual([]);
  });

  it("review M-4: settings mismatches and the allowlist/live guard refusals are holds", () => {
    for (const code of ["SES_FROM_NOT_APPROVED", "SES_REPLY_TO_NOT_APPROVED", "SES_CONFIGURATION_SET_MISMATCH", "SES_RECIPIENT_NOT_ALLOWED", "SES_LIVE_NOT_CONFIRMED", "SES_LIVE_BLOCKED"]) {
      expect(COMM_HOLD_ERROR_CODES.has(code), code).toBe(true);
    }
    // A bad address and the test set for an external recipient stay permanent refusals.
    expect(SES_GUARD_HOLD_REASONS.has("SES_RECIPIENT_INVALID")).toBe(false);
    expect(SES_GUARD_HOLD_REASONS.has("SES_TEST_SET_RECIPIENT_NOT_ALLOWED")).toBe(false);
  });
});
