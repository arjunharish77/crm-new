import { statSync } from "node:fs";
import { join } from "node:path";
import type { CheckResult } from "../db";
import type { ReadinessCheck } from "../health";
import { COMM_ROLE_SPECS } from "../role";
import { DEFAULT_ACCOUNT_MAX_AGE_MS } from "./guard";
import type { SesSettings } from "./settings";

// WP-7 optional `ses` readiness probe for the sender role. It never calls AWS: it reports whether
// SES sending is configured, the sender credential file is present, and the adapter has not
// latched itself paused. The secret-file checks (permissions, content, stale credentials) stay
// in the existing `file.comm_aws_ses_sender` check; this only adds the SES-specific state.
//   mode off              → ready (the service is dark by design)
//   credential file gone  → SES_CREDENTIALS_MISSING
//   adapter paused        → SES_SENDER_PAUSED
//   live without a fresh GetAccount showing production access → SES_LIVE_BLOCKED

export type SesReadinessOptions = Readonly<{
  settings: SesSettings;
  secretsDir: string;
  adapter?: Readonly<{ pausedReason(): string | null; lastAccountStatus(): { productionAccessEnabled: boolean; sendingEnabled: boolean; readAt: number } | null }>;
  now?: () => number;
  accountMaxAgeMs?: number;
  stat?: (path: string) => { isFile(): boolean };
}>;

export function checkSesReadiness(options: SesReadinessOptions): CheckResult {
  const { settings } = options;
  if (settings.mode === "off") return { ok: true };
  const stat = options.stat ?? statSync;
  try {
    if (!stat(join(options.secretsDir, COMM_ROLE_SPECS.sender.awsSecret)).isFile()) return { ok: false, code: "SES_CREDENTIALS_MISSING" };
  } catch {
    return { ok: false, code: "SES_CREDENTIALS_MISSING" };
  }
  if (options.adapter?.pausedReason()) return { ok: false, code: "SES_SENDER_PAUSED" };
  if (settings.mode === "live" && options.adapter) {
    const status = options.adapter.lastAccountStatus();
    const age = (options.now ?? Date.now)() - (status?.readAt ?? 0);
    if (!status || !status.productionAccessEnabled || !status.sendingEnabled || age > (options.accountMaxAgeMs ?? DEFAULT_ACCOUNT_MAX_AGE_MS)) {
      return { ok: false, code: "SES_LIVE_BLOCKED" };
    }
  }
  return { ok: true };
}

export function createSesReadinessCheck(options: SesReadinessOptions): ReadinessCheck {
  return Object.freeze({ name: "ses", run: () => checkSesReadiness(options) });
}
