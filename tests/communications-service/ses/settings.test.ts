import { describe, expect, it } from "vitest";
import { CommConfigError } from "../../../apps/communications/src/errors";
import { describeSesSettings, isSimulatorAddress, loadSesSettings, normalizeAddress, SES_LIVE_CONFIRMATION } from "../../../apps/communications/src/ses/settings";
import { sesEnv, settingsFor, STAFF } from "./fixtures";

// WP-7: SES settings (read locally until the coordinator wires them into config.ts).
function configError(fn: () => unknown): CommConfigError {
  try {
    fn();
  } catch (error) {
    if (error instanceof CommConfigError) return error;
    throw error;
  }
  throw new Error("expected a CommConfigError");
}

describe("SES settings", () => {
  it("defaults to off and needs no identity settings when off", () => {
    const settings = loadSesSettings({}, { commEnv: "production", awsRegion: "ap-south-1" });
    expect(settings.mode).toBe("off");
    expect(settings.tenantName).toBeNull();
    expect(settings.configurationSets).toBeNull();
    expect(settings.endpoint).toBeNull();
  });

  it("reads tenant, configuration sets, From addresses and account from configuration", () => {
    const settings = settingsFor();
    expect(settings).toMatchObject({
      mode: "simulator",
      tenantName: "test-platform-tenant",
      configurationSets: { auth: "test-platform-auth", system: "test-platform-system", test: "test-platform-test" },
      from: { auth: "no-reply@auth.example.test", system: "notifications@notify.example.test", displayName: "Unnatify" },
      expectedAccountId: "111122223333",
      testRecipients: [STAFF],
    });
  });

  it("requires every identity setting once sending is enabled, naming the missing one", () => {
    for (const name of ["COMM_SES_TENANT_NAME", "COMM_SES_CONFIGURATION_SET_AUTH", "COMM_SES_CONFIGURATION_SET_SYSTEM", "COMM_SES_CONFIGURATION_SET_TEST", "COMM_SES_FROM_AUTH", "COMM_SES_FROM_SYSTEM", "COMM_SES_EXPECTED_ACCOUNT_ID"]) {
      const error = configError(() => settingsFor({ [name]: "" }));
      expect(error.code).toBe("SETTING_REQUIRED");
      expect(error.setting).toBe(name);
    }
  });

  it("rejects invalid values without echoing them", () => {
    const error = configError(() => settingsFor({ COMM_SES_FROM_AUTH: "Evil <x@y.z>\r\nBcc: a@b.c" }));
    expect(error.setting).toBe("COMM_SES_FROM_AUTH");
    expect(error.message).not.toContain("x@y.z");
    expect(configError(() => settingsFor({ COMM_SES_SEND_MODE: "on" })).setting).toBe("COMM_SES_SEND_MODE");
    expect(configError(() => settingsFor({ COMM_SES_TENANT_NAME: "bad name" })).code).toBe("SETTING_INVALID");
    expect(configError(() => settingsFor({ COMM_SES_EXPECTED_ACCOUNT_ID: "12345" })).code).toBe("SETTING_INVALID");
    expect(configError(() => settingsFor({ COMM_SES_TEST_RECIPIENTS: "a@b.co, not-an-address" })).setting).toBe("COMM_SES_TEST_RECIPIENTS");
    expect(configError(() => settingsFor({ COMM_SES_CONFIGURATION_SET_TEST: "test-platform-auth" })).code).toBe("SES_CONFIGURATION_SETS_NOT_DISTINCT");
  });

  it("refuses live without the exact second confirmation, and accepts it with it", () => {
    expect(configError(() => settingsFor({ COMM_SES_SEND_MODE: "live" })).code).toBe("SES_LIVE_NOT_CONFIRMED");
    expect(configError(() => settingsFor({ COMM_SES_SEND_MODE: "live", COMM_SES_LIVE_CONFIRM: "yes" })).setting).toBe("COMM_SES_LIVE_CONFIRM");
    const live = settingsFor({ COMM_SES_SEND_MODE: "live", COMM_SES_LIVE_CONFIRM: SES_LIVE_CONFIRMATION });
    expect(live.mode).toBe("live");
    expect(live.liveConfirmed).toBe(true);
  });

  it("production: refuses any custom endpoint and any region other than ap-south-1", () => {
    expect(configError(() => settingsFor({ COMM_SES_ENDPOINT: "http://127.0.0.1:4566" }, { commEnv: "production" })).code).toBe("SES_ENDPOINT_FORBIDDEN_IN_PRODUCTION");
    expect(configError(() => settingsFor({}, { commEnv: "production", awsRegion: "us-east-1" })).code).toBe("SES_REGION_NOT_ALLOWED");
    expect(settingsFor({}, { commEnv: "production" }).region).toBe("ap-south-1");
  });

  it("outside production: accepts only a loopback stand-in endpoint", () => {
    expect(settingsFor({ COMM_SES_ENDPOINT: "http://127.0.0.1:4566" }).endpoint).toBe("http://127.0.0.1:4566");
    for (const bad of ["https://email.ap-south-1.amazonaws.com", "http://10.0.0.5:80", "http://user:pw@127.0.0.1:1", "http://127.0.0.1:1/path", "ftp://127.0.0.1"]) {
      expect(configError(() => settingsFor({ COMM_SES_ENDPOINT: bad })).setting).toBe("COMM_SES_ENDPOINT");
    }
  });

  it("address helpers: simulator domain must be exact; CR/LF and lists are refused", () => {
    expect(isSimulatorAddress("bounce@simulator.amazonses.com")).toBe(true);
    expect(isSimulatorAddress("Success@Simulator.AmazonSES.com")).toBe(true);
    expect(isSimulatorAddress("x@simulator.amazonses.com.evil.test")).toBe(false);
    expect(isSimulatorAddress("x@evil-simulator.amazonses.com")).toBe(false);
    expect(normalizeAddress("a@b.co\r\nBcc: c@d.co")).toBeNull();
    expect(normalizeAddress("a@b.co,c@d.co")).toBeNull();
    expect(normalizeAddress("Name <a@b.co>")).toBeNull();
  });

  it("describeSesSettings logs no recipient address", () => {
    const text = JSON.stringify(describeSesSettings(settingsFor()));
    expect(text).not.toContain(STAFF);
    expect(text).toContain("\"testRecipientCount\":1");
    expect(sesEnv().COMM_SES_TEST_RECIPIENTS).toBe(STAFF);
  });
});
