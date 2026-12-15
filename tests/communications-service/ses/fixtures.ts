import type { SesApi, SesGetAccountOutput, SesSendEmailInput, SesSendRequest } from "../../../apps/communications/src/ses/adapter";
import { loadSesSettings, type SesSettings } from "../../../apps/communications/src/ses/settings";

// WP-7 test fixtures. Fake values only; the account id is a placeholder, not the real account.
export const TEST_ACCOUNT_ID = "111122223333";
export const STAFF = "staff.tester@example.org";

export const sesEnv = (overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({
  COMM_SES_SEND_MODE: "simulator",
  COMM_SES_TENANT_NAME: "test-platform-tenant",
  COMM_SES_CONFIGURATION_SET_AUTH: "test-platform-auth",
  COMM_SES_CONFIGURATION_SET_SYSTEM: "test-platform-system",
  COMM_SES_CONFIGURATION_SET_TEST: "test-platform-test",
  COMM_SES_FROM_AUTH: "no-reply@auth.example.test",
  COMM_SES_FROM_SYSTEM: "notifications@notify.example.test",
  COMM_SES_EXPECTED_ACCOUNT_ID: TEST_ACCOUNT_ID,
  COMM_SES_TEST_RECIPIENTS: STAFF,
  ...overrides,
});

export function settingsFor(overrides: Record<string, string | undefined> = {}, base: { commEnv?: "production" | "development" | "test"; awsRegion?: string } = {}): SesSettings {
  return loadSesSettings(sesEnv(overrides), { commEnv: base.commEnv ?? "test", awsRegion: base.awsRegion ?? "ap-south-1" });
}

export function request(overrides: Partial<SesSendRequest> = {}): SesSendRequest {
  return {
    scope: "PLATFORM",
    category: "AUTHENTICATION",
    workload: "auth",
    intentRef: "pmi_0001",
    attemptId: "att_0001",
    to: "success@simulator.amazonses.com",
    subject: "Reset your password",
    text: "Use the link to reset your password.",
    html: "<p>Use the link to reset your password.</p>",
    ...overrides,
  };
}

export type FakeApi = { -readonly [K in keyof SesApi]: SesApi[K] } & {
  sent: SesSendEmailInput[];
  identityCalls: number;
  nextSend: Array<(input: SesSendEmailInput, signal: AbortSignal) => Promise<{ MessageId?: string }>>;
  account: SesGetAccountOutput;
  callerAccount: string | (() => Promise<string>);
};

/** A recording fake of the SDK binding. Default: accept with a fixed message id. */
export function fakeApi(region = "ap-south-1"): FakeApi {
  const api: FakeApi = {
    region,
    sent: [],
    identityCalls: 0,
    nextSend: [],
    account: { ProductionAccessEnabled: true, SendingEnabled: true, EnforcementStatus: "HEALTHY", SendQuota: { MaxSendRate: 14, Max24HourSend: 50_000, SentLast24Hours: 3 } },
    callerAccount: TEST_ACCOUNT_ID,
    async sendEmail(input, { abortSignal }) {
      api.sent.push(input);
      const next = api.nextSend.shift();
      return next ? next(input, abortSignal) : { MessageId: `msg-${api.sent.length}` };
    },
    async getAccount() {
      return api.account;
    },
    async getCallerAccount() {
      api.identityCalls += 1;
      return typeof api.callerAccount === "function" ? api.callerAccount() : api.callerAccount;
    },
  };
  return api;
}

export function awsError(name: string, status: number, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(`${name} occurred`), { name, $fault: status >= 500 ? "server" : "client", $metadata: { httpStatusCode: status }, ...extra });
}

export function netError(code: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(`network ${code}`), { code, ...extra });
}
