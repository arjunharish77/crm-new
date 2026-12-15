import { describe, expect, it } from "vitest";
import { evaluateSendGuard, type GuardInput } from "../../../apps/communications/src/ses/guard";
import { STAFF } from "./fixtures";

// WP-7 send-mode guard: only simulator and staff recipients until acceptance; live needs the
// confirmation AND a fresh GetAccount with production access and sending enabled.
const NOW = 1_800_000_000_000;
const base = (overrides: Partial<GuardInput> = {}): GuardInput => ({
  mode: "simulator",
  liveConfirmed: false,
  testRecipients: [STAFF],
  recipient: "success@simulator.amazonses.com",
  useTestConfigurationSet: false,
  account: null,
  now: NOW,
  accountMaxAgeMs: 15 * 60_000,
  ...overrides,
});
const healthy = { productionAccessEnabled: true, sendingEnabled: true, readAt: NOW - 60_000 };

describe("send-mode guard", () => {
  it("off refuses everything, including the simulator", () => {
    expect(evaluateSendGuard(base({ mode: "off" }))).toEqual({ allowed: false, reason: "SES_SEND_MODE_OFF" });
  });

  it("simulator allows only *@simulator.amazonses.com", () => {
    expect(evaluateSendGuard(base())).toMatchObject({ allowed: true, kind: "SIMULATOR" });
    expect(evaluateSendGuard(base({ recipient: STAFF }))).toEqual({ allowed: false, reason: "SES_RECIPIENT_NOT_ALLOWED" });
    expect(evaluateSendGuard(base({ recipient: "person@example.com" }))).toEqual({ allowed: false, reason: "SES_RECIPIENT_NOT_ALLOWED" });
    expect(evaluateSendGuard(base({ recipient: "x@simulator.amazonses.com.evil.test" }))).toEqual({ allowed: false, reason: "SES_RECIPIENT_NOT_ALLOWED" });
  });

  it("allowlist allows the simulator and exact staff entries only", () => {
    expect(evaluateSendGuard(base({ mode: "allowlist", recipient: STAFF.toUpperCase() }))).toMatchObject({ allowed: true, kind: "STAFF", recipient: STAFF });
    expect(evaluateSendGuard(base({ mode: "allowlist", recipient: "bounce@simulator.amazonses.com" }))).toMatchObject({ allowed: true, kind: "SIMULATOR" });
    expect(evaluateSendGuard(base({ mode: "allowlist", recipient: "other.tester@example.org" }))).toEqual({ allowed: false, reason: "SES_RECIPIENT_NOT_ALLOWED" });
    expect(evaluateSendGuard(base({ mode: "allowlist", recipient: `x${STAFF}` }))).toEqual({ allowed: false, reason: "SES_RECIPIENT_NOT_ALLOWED" });
  });

  it("refuses malformed recipients (CR/LF, lists, display names)", () => {
    for (const recipient of [`${STAFF}\r\nBcc: a@b.co`, `${STAFF},a@b.co`, `Staff <${STAFF}>`, ""]) {
      expect(evaluateSendGuard(base({ mode: "allowlist", recipient }))).toEqual({ allowed: false, reason: "SES_RECIPIENT_INVALID" });
    }
  });

  it("the test configuration set is only for simulator or staff recipients, in every mode", () => {
    expect(evaluateSendGuard(base({ mode: "allowlist", recipient: STAFF, useTestConfigurationSet: true }))).toMatchObject({ allowed: true });
    const external = { recipient: "person@example.com", useTestConfigurationSet: true };
    expect(evaluateSendGuard(base({ mode: "allowlist", ...external }))).toEqual({ allowed: false, reason: "SES_TEST_SET_RECIPIENT_NOT_ALLOWED" });
    expect(evaluateSendGuard(base({ mode: "live", liveConfirmed: true, account: healthy, ...external }))).toEqual({ allowed: false, reason: "SES_TEST_SET_RECIPIENT_NOT_ALLOWED" });
  });

  it("live without the confirmation refuses everything", () => {
    expect(evaluateSendGuard(base({ mode: "live", account: healthy }))).toEqual({ allowed: false, reason: "SES_LIVE_NOT_CONFIRMED" });
  });

  it("live with the confirmation needs a fresh account snapshot with production access and sending enabled", () => {
    const live = (account: GuardInput["account"]) => evaluateSendGuard(base({ mode: "live", liveConfirmed: true, recipient: "person@example.com", account }));
    expect(live(healthy)).toMatchObject({ allowed: true, kind: "EXTERNAL" });
    expect(live(null)).toEqual({ allowed: false, reason: "SES_LIVE_BLOCKED" });
    expect(live({ ...healthy, productionAccessEnabled: false })).toEqual({ allowed: false, reason: "SES_LIVE_BLOCKED" });
    expect(live({ ...healthy, sendingEnabled: false })).toEqual({ allowed: false, reason: "SES_LIVE_BLOCKED" });
    expect(live({ ...healthy, readAt: NOW - 16 * 60_000 })).toEqual({ allowed: false, reason: "SES_LIVE_BLOCKED" });
    expect(live({ ...healthy, readAt: NOW + 60_000 })).toEqual({ allowed: false, reason: "SES_LIVE_BLOCKED" });
    // simulator and staff still work while live is blocked
    expect(evaluateSendGuard(base({ mode: "live", liveConfirmed: true, account: null }))).toMatchObject({ allowed: true, kind: "SIMULATOR" });
  });
});
