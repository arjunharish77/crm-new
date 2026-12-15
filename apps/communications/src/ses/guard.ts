import { isSimulatorAddress, normalizeAddress, type SesMode } from "./settings";

// WP-7 send-mode guard (p1-3 Task P1-3.1; P1_PLAN exit evidence 3; owner rule LEDGER 2026-12-13:
// "application sending stays restricted to approved test recipients until P1 acceptance").
// SES production access is already on for account 433464105528, so AWS no longer limits
// recipients: this guard is the only thing that does. It is evaluated inside the adapter on every
// send, before any network call, so no caller can bypass it.

export type SesAccountSnapshot = Readonly<{
  productionAccessEnabled: boolean;
  sendingEnabled: boolean;
  /** When the GetAccount result was read (ms since epoch). */
  readAt: number;
}>;

export type GuardRecipientKind = "SIMULATOR" | "STAFF" | "EXTERNAL";

export type GuardRefusal =
  | "SES_SEND_MODE_OFF"
  | "SES_RECIPIENT_INVALID"
  | "SES_RECIPIENT_NOT_ALLOWED"
  | "SES_TEST_SET_RECIPIENT_NOT_ALLOWED"
  | "SES_LIVE_NOT_CONFIRMED"
  | "SES_LIVE_BLOCKED";

export type GuardDecision =
  | Readonly<{ allowed: true; recipient: string; kind: GuardRecipientKind }>
  | Readonly<{ allowed: false; reason: GuardRefusal }>;

export type GuardInput = Readonly<{
  mode: SesMode;
  liveConfirmed: boolean;
  testRecipients: readonly string[];
  recipient: string;
  /** The send asked for the test configuration set (unnatify-prod-platform-test). */
  useTestConfigurationSet: boolean;
  /** Last GetAccount result, if any. Needed only for live sends to external recipients. */
  account: SesAccountSnapshot | null;
  now: number;
  /** How old the GetAccount result may be for live sends (WP-6 refreshes every 5 minutes). */
  accountMaxAgeMs: number;
}>;

/** Default freshness for the account snapshot that authorises live sends. */
export const DEFAULT_ACCOUNT_MAX_AGE_MS = 15 * 60_000;

export function classifyRecipient(recipient: string, testRecipients: readonly string[]): { recipient: string; kind: GuardRecipientKind } | null {
  const normalized = normalizeAddress(recipient);
  if (!normalized) return null;
  if (isSimulatorAddress(normalized)) return { recipient: normalized, kind: "SIMULATOR" };
  if (testRecipients.includes(normalized)) return { recipient: normalized, kind: "STAFF" };
  return { recipient: normalized, kind: "EXTERNAL" };
}

/**
 * Decides whether one recipient may receive this send. Rules:
 * - off: nothing is sent;
 * - simulator: only *@simulator.amazonses.com;
 * - allowlist: simulator plus exact staff addresses;
 * - live: requires the explicit confirmation setting, and for any external (non-simulator,
 *   non-staff) recipient a fresh GetAccount snapshot with production access and sending enabled;
 * - in every mode the test configuration set is only for simulator or staff recipients.
 */
export function evaluateSendGuard(input: GuardInput): GuardDecision {
  const refuse = (reason: GuardRefusal): GuardDecision => Object.freeze({ allowed: false, reason });
  if (input.mode === "off") return refuse("SES_SEND_MODE_OFF");
  const classified = classifyRecipient(input.recipient, input.testRecipients);
  if (!classified) return refuse("SES_RECIPIENT_INVALID");
  const { recipient, kind } = classified;
  if (input.useTestConfigurationSet && kind === "EXTERNAL") return refuse("SES_TEST_SET_RECIPIENT_NOT_ALLOWED");
  const allow = (): GuardDecision => Object.freeze({ allowed: true, recipient, kind });
  switch (input.mode) {
    case "simulator":
      return kind === "SIMULATOR" ? allow() : refuse("SES_RECIPIENT_NOT_ALLOWED");
    case "allowlist":
      return kind === "EXTERNAL" ? refuse("SES_RECIPIENT_NOT_ALLOWED") : allow();
    case "live": {
      if (!input.liveConfirmed) return refuse("SES_LIVE_NOT_CONFIRMED");
      if (kind !== "EXTERNAL") return allow();
      const account = input.account;
      const fresh = account !== null && input.now - account.readAt >= 0 && input.now - account.readAt <= input.accountMaxAgeMs;
      if (!fresh || !account.productionAccessEnabled || !account.sendingEnabled) return refuse("SES_LIVE_BLOCKED");
      return allow();
    }
    default:
      return refuse("SES_SEND_MODE_OFF");
  }
}
