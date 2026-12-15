import { describe, expect, it } from "vitest";
import { checkSesReadiness, createSesReadinessCheck } from "../../../apps/communications/src/ses/readiness";
import { SES_LIVE_CONFIRMATION } from "../../../apps/communications/src/ses/settings";
import { makeSecretsDir, senderFiles } from "../helpers";
import { settingsFor } from "./fixtures";

// WP-7 optional `ses` readiness probe: no AWS call, codes only.
const NOW = 1_800_000_000_000;

describe("ses readiness probe", () => {
  it("mode off is ready (dark by design) without touching the file system", () => {
    expect(checkSesReadiness({ settings: settingsFor({ COMM_SES_SEND_MODE: "off" }), secretsDir: "/nonexistent", stat: () => { throw new Error("must not stat"); } })).toEqual({ ok: true });
  });

  it("reports a missing sender credential file", () => {
    expect(checkSesReadiness({ settings: settingsFor(), secretsDir: "/nonexistent-comm-secrets" })).toEqual({ ok: false, code: "SES_CREDENTIALS_MISSING" });
  });

  it("is ready when configured and the file is present; reports a paused adapter", () => {
    const secrets = makeSecretsDir(senderFiles());
    try {
      const adapter = { paused: null as string | null, pausedReason() { return this.paused; }, lastAccountStatus: () => null };
      const check = createSesReadinessCheck({ settings: settingsFor(), secretsDir: secrets.dir, adapter });
      expect(check.name).toBe("ses");
      expect(check.run()).toEqual({ ok: true });
      adapter.paused = "SES_ACCESS_DENIED";
      expect(check.run()).toEqual({ ok: false, code: "SES_SENDER_PAUSED" });
    } finally {
      secrets.cleanup();
    }
  });

  it("live: blocked until a fresh GetAccount shows production access and sending enabled", () => {
    const secrets = makeSecretsDir(senderFiles());
    try {
      const settings = settingsFor({ COMM_SES_SEND_MODE: "live", COMM_SES_LIVE_CONFIRM: SES_LIVE_CONFIRMATION });
      let status: { productionAccessEnabled: boolean; sendingEnabled: boolean; readAt: number } | null = null;
      const options = { settings, secretsDir: secrets.dir, now: () => NOW, adapter: { pausedReason: () => null, lastAccountStatus: () => status } };
      expect(checkSesReadiness(options)).toEqual({ ok: false, code: "SES_LIVE_BLOCKED" });
      status = { productionAccessEnabled: true, sendingEnabled: true, readAt: NOW - 60_000 };
      expect(checkSesReadiness(options)).toEqual({ ok: true });
      status = { productionAccessEnabled: true, sendingEnabled: true, readAt: NOW - 20 * 60_000 };
      expect(checkSesReadiness(options)).toEqual({ ok: false, code: "SES_LIVE_BLOCKED" });
    } finally {
      secrets.cleanup();
    }
  });
});
