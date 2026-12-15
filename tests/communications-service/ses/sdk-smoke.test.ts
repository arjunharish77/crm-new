import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createAwsCredentials } from "../../../apps/communications/src/aws-credentials";
import { createSesAdapter } from "../../../apps/communications/src/ses/adapter";
import { createSesSdkClients, pinRequestHost, type PinnableClient } from "../../../apps/communications/src/ses/sdk-client";
import type { SesSettings } from "../../../apps/communications/src/ses/settings";
import { makeSecretsDir, SENDER_KEY_ID, senderFiles, silentLog } from "../helpers";
import { request, settingsFor, TEST_ACCOUNT_ID } from "./fixtures";

// WP-7 / P1-3.2 (E11): the REAL @aws-sdk/client-sesv2 and client-sts, with the sender's real
// credential provider (createAwsCredentials("sender") over a temp file with fake keys), pointed at
// a loopback stand-in that speaks enough of the SESv2 REST-JSON API (SendEmail, GetAccount) and the
// STS query API (GetCallerIdentity). No request ever leaves 127.0.0.1; no real AWS call.

type Recorded = { method: string; url: string; headers: IncomingMessage["headers"]; body: string };
type Behaviour =
  | { kind: "accept"; messageId?: string }
  | { kind: "error"; status: number; type: string }
  | { kind: "raw"; status: number; contentType: string; body: string }
  | { kind: "hang" }
  | { kind: "reset" };

const recorded: Recorded[] = [];
const behaviours: Behaviour[] = [];
const openResponses: ServerResponse[] = [];
let server: Server;
let endpoint: string;

function respond(req: IncomingMessage, res: ServerResponse, body: string) {
  recorded.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body });
  if (req.method === "POST" && req.url === "/") {
    // STS GetCallerIdentity (awsQuery)
    res.writeHead(200, { "content-type": "text/xml" });
    res.end(
      `<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><GetCallerIdentityResult><Arn>arn:aws:iam::${TEST_ACCOUNT_ID}:user/test-sender</Arn><UserId>AIDATESTUSER</UserId><Account>${TEST_ACCOUNT_ID}</Account></GetCallerIdentityResult><ResponseMetadata><RequestId>req-1</RequestId></ResponseMetadata></GetCallerIdentityResponse>`,
    );
    return;
  }
  if (req.method === "GET" && req.url === "/v2/email/account") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ProductionAccessEnabled: true, SendingEnabled: true, EnforcementStatus: "HEALTHY", SendQuota: { Max24HourSend: 50000, MaxSendRate: 14, SentLast24Hours: 7 } }));
    return;
  }
  if (req.method === "POST" && req.url === "/v2/email/outbound-emails") {
    const behaviour = behaviours.shift() ?? { kind: "accept" };
    switch (behaviour.kind) {
      case "accept":
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ MessageId: behaviour.messageId ?? "0109019a-test-message-id" }));
        return;
      case "error":
        res.writeHead(behaviour.status, { "content-type": "application/json", "x-amzn-errortype": `${behaviour.type}:http://internal.amazon.com/coral/com.amazonaws.sesv2/` });
        res.end(JSON.stringify({ message: "stand-in error with person@example.com" }));
        return;
      case "raw":
        res.writeHead(behaviour.status, { "content-type": behaviour.contentType });
        res.end(behaviour.body);
        return;
      case "hang":
        openResponses.push(res);
        return;
      case "reset":
        req.socket.destroy();
        return;
    }
  }
  res.writeHead(404, { "content-type": "application/json" });
  res.end("{}");
}

const secrets = makeSecretsDir(senderFiles(), 0o600);

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => respond(req, res, Buffer.concat(chunks).toString("utf8")));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  recorded.length = 0;
  behaviours.length = 0;
  openResponses.splice(0).forEach(res => res.destroy());
});

afterAll(async () => {
  secrets.cleanup();
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
});

function build(overrides: Record<string, string | undefined> = {}, timeouts: { requestTimeoutMs?: number; connectTimeoutMs?: number; callDeadlineMs?: number } = {}) {
  const settings = settingsFor({ COMM_SES_ENDPOINT: endpoint, ...overrides });
  const credentials = createAwsCredentials("sender", { secretsDir: secrets.dir, env: {} });
  const clients = createSesSdkClients({ settings, credentials, requestTimeoutMs: timeouts.requestTimeoutMs, connectTimeoutMs: timeouts.connectTimeoutMs });
  const { log, lines } = silentLog();
  const adapter = createSesAdapter({ settings, api: clients.api, log, onAlert: () => {}, callDeadlineMs: timeouts.callDeadlineMs });
  return { adapter, clients, lines };
}

const sendRequests = () => recorded.filter(r => r.url === "/v2/email/outbound-emails");

describe("SES SDK smoke against a local stand-in (real SDK, no AWS)", () => {
  it("SendEmail: SigV4 for ap-south-1/ses with the sender's key; body has TenantName, ConfigurationSetName, From, tags, UTF-8 simple content", async () => {
    const { adapter } = build();
    const result = await adapter.send(request());
    expect(result).toMatchObject({ outcome: "ACCEPTED", providerMessageId: "0109019a-test-message-id" });

    const sts = recorded.find(r => r.url === "/");
    expect(sts?.body).toContain("Action=GetCallerIdentity");
    expect(String(sts?.headers.authorization)).toMatch(new RegExp(`Credential=${SENDER_KEY_ID}/\\d{8}/ap-south-1/sts/aws4_request`));

    const [send] = sendRequests();
    expect(send.method).toBe("POST");
    expect(String(send.headers.authorization)).toMatch(new RegExp(`^AWS4-HMAC-SHA256 Credential=${SENDER_KEY_ID}/\\d{8}/ap-south-1/ses/aws4_request`));
    expect(send.headers["content-type"]).toContain("application/json");
    const body = JSON.parse(send.body);
    expect(body.TenantName).toBe("test-platform-tenant");
    expect(body.ConfigurationSetName).toBe("test-platform-auth");
    expect(body.FromEmailAddress).toBe("Unnatify <no-reply@auth.example.test>");
    expect(body.Destination).toEqual({ ToAddresses: ["success@simulator.amazonses.com"] });
    expect(body.EmailTags).toEqual([
      { Name: "crm_scope", Value: "P" },
      { Name: "crm_intent", Value: "pmi_0001" },
      { Name: "crm_attempt", Value: "att_0001" },
      { Name: "crm_workload", Value: "auth" },
      { Name: "crm_env", Value: "test" },
    ]);
    expect(body.Content.Simple.Subject).toEqual({ Data: "Reset your password", Charset: "UTF-8" });
    expect(body.Content.Simple.Body.Text.Charset).toBe("UTF-8");
    expect(body.Content.Raw).toBeUndefined();
    expect(body.Content.Simple.Headers).toBeUndefined();
    expect(body.ConfigurationOverrides).toBeUndefined();
  });

  it("GetAccount is parsed and returned to the caller", async () => {
    const { adapter } = build();
    const result = await adapter.accountStatus();
    expect(result).toMatchObject({ ok: true, status: { productionAccessEnabled: true, sendingEnabled: true, maxSendRate: 14, max24HourSend: 50000, sentLast24Hours: 7 } });
    const get = recorded.find(r => r.url === "/v2/email/account");
    expect(String(get?.headers.authorization)).toMatch(/\/ap-south-1\/ses\/aws4_request/);
  });

  it.each([
    [400, "MessageRejected", "PERMANENT", "SES_MESSAGE_REJECTED"],
    [429, "TooManyRequestsException", "RETRYABLE", "SES_THROTTLED"],
    [403, "AccessDeniedException", "CONFIGURATION", "SES_ACCESS_DENIED"],
    [404, "NotFoundException", "CONFIGURATION", "SES_RESOURCE_NOT_FOUND"],
    [400, "SendingPausedException", "ACCOUNT_PAUSED", "SES_SENDING_PAUSED"],
    [500, "InternalServiceErrorException", "UNKNOWN_ACCEPTANCE", "SES_SERVICE_ERROR"],
  ])("maps a real SDK error: HTTP %i %s → %s", async (status, type, failureClass, errorCode) => {
    const { adapter, lines } = build();
    behaviours.push({ kind: "error", status, type });
    const result = await adapter.send(request());
    expect(result).toMatchObject({ failureClass, errorCode, providerErrorName: type, networkCallMade: true });
    // maxAttempts 1: exactly one SendEmail reached the server, even for retryable errors
    expect(sendRequests()).toHaveLength(1);
    expect(lines.join("\n")).not.toContain("person@example.com");
  });

  it("an unmodelled 502 gateway page and a garbage 200 are UNKNOWN_ACCEPTANCE", async () => {
    const { adapter } = build();
    behaviours.push({ kind: "raw", status: 502, contentType: "text/html", body: "<html>Bad Gateway</html>" });
    expect(await adapter.send(request())).toMatchObject({ outcome: "UNKNOWN_ACCEPTANCE", errorCode: "SES_UNEXPECTED_STATUS", retryable: false });
    behaviours.push({ kind: "raw", status: 200, contentType: "application/json", body: "{not json" });
    expect(await adapter.send(request({ attemptId: "att_0002" }))).toMatchObject({ outcome: "UNKNOWN_ACCEPTANCE", errorCode: "SES_UNPARSEABLE_RESPONSE", retryable: false });
    behaviours.push({ kind: "raw", status: 200, contentType: "application/json", body: "{}" });
    expect(await adapter.send(request({ attemptId: "att_0003" }))).toMatchObject({ outcome: "UNKNOWN_ACCEPTANCE", errorCode: "SES_ACCEPTED_WITHOUT_MESSAGE_ID" });
    expect(sendRequests()).toHaveLength(3);
  });

  it("a request that reached the server and then timed out is UNKNOWN_ACCEPTANCE (SDK requestTimeout, no retry)", async () => {
    const { adapter } = build({}, { requestTimeoutMs: 300, callDeadlineMs: 5_000 });
    behaviours.push({ kind: "hang" });
    const result = await adapter.send(request());
    expect(result).toMatchObject({ outcome: "UNKNOWN_ACCEPTANCE", errorCode: "SES_REQUEST_TIMEOUT", retryable: false, networkCallMade: true });
    expect(sendRequests()).toHaveLength(1);
  });

  it("the adapter deadline also yields UNKNOWN_ACCEPTANCE when it fires first", async () => {
    const { adapter } = build({}, { requestTimeoutMs: 10_000, callDeadlineMs: 300 });
    behaviours.push({ kind: "hang" });
    expect(await adapter.send(request())).toMatchObject({ outcome: "UNKNOWN_ACCEPTANCE", errorCode: "SES_ABORTED" });
  });

  it("a connection reset after the request was written is UNKNOWN_ACCEPTANCE", async () => {
    const { adapter } = build();
    behaviours.push({ kind: "reset" });
    expect(await adapter.send(request())).toMatchObject({ outcome: "UNKNOWN_ACCEPTANCE", errorCode: "SES_CONNECTION_RESET" });
    expect(sendRequests()).toHaveLength(1);
  });

  it("connection refused (nothing listening) is RETRYABLE", async () => {
    const closed = createServer();
    await new Promise<void>(resolve => closed.listen(0, "127.0.0.1", resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>(resolve => closed.close(() => resolve()));
    const settings = settingsFor({ COMM_SES_ENDPOINT: `http://127.0.0.1:${port}` });
    const clients = createSesSdkClients({ settings, credentials: createAwsCredentials("sender", { secretsDir: secrets.dir, env: {} }) });
    const result = await clients.api.sendEmail({} as never, { abortSignal: new AbortController().signal }).catch(error => error);
    const { classifySesError } = await import("../../../apps/communications/src/ses/errors");
    expect(classifySesError(result)).toMatchObject({ failureClass: "RETRYABLE", errorCode: "SES_NETWORK_UNREACHABLE" });
  });

  it("the guard runs before the SDK: a refused recipient produces no HTTP request at all", async () => {
    const { adapter } = build();
    // Review M-4: held (TRANSIENT + hold code) instead of rejected; still never sent.
    expect(await adapter.send(request({ to: "person@example.com" }))).toMatchObject({ outcome: "TRANSIENT", errorCode: "SES_RECIPIENT_NOT_ALLOWED", networkCallMade: false });
    expect(recorded).toHaveLength(0);
  });
});

describe("SES SDK clients: endpoint and credential safety", () => {
  const credentials = () => createAwsCredentials("sender", { secretsDir: secrets.dir, env: {} });

  it("production refuses a custom endpoint and any region other than ap-south-1", () => {
    const prod = settingsFor({}, { commEnv: "production" });
    expect(() => createSesSdkClients({ settings: { ...prod, endpoint: "http://127.0.0.1:1" } as SesSettings, credentials: credentials() })).toThrow(/SES_ENDPOINT_FORBIDDEN_IN_PRODUCTION/);
    expect(() => createSesSdkClients({ settings: { ...prod, region: "us-east-1" } as SesSettings, credentials: credentials() })).toThrow(/SES_REGION_NOT_ALLOWED/);
  });

  it("requires an explicit credential provider (never the default chain) and disables SDK retries", async () => {
    expect(() => createSesSdkClients({ settings: settingsFor(), credentials: undefined as never })).toThrow(/SES_CREDENTIALS_REQUIRED/);
    const { ses, sts } = createSesSdkClients({ settings: settingsFor({ COMM_SES_ENDPOINT: endpoint }), credentials: credentials() });
    expect(await ses.config.maxAttempts()).toBe(1);
    expect(await sts.config.maxAttempts()).toBe(1);
    expect(await ses.config.region()).toBe("ap-south-1");
    const resolved = await ses.config.credentials();
    expect(resolved.accessKeyId).toBe(SENDER_KEY_ID);
  });

  it("production ignores AWS_ENDPOINT_URL* and targets the regional SES and STS hosts over https (intercepted before any network)", async () => {
    const saved = { all: process.env.AWS_ENDPOINT_URL, ses: process.env.AWS_ENDPOINT_URL_SESV2, sts: process.env.AWS_ENDPOINT_URL_STS };
    process.env.AWS_ENDPOINT_URL = endpoint;
    process.env.AWS_ENDPOINT_URL_SESV2 = endpoint;
    process.env.AWS_ENDPOINT_URL_STS = endpoint;
    try {
      const { ses, sts } = createSesSdkClients({ settings: settingsFor({}, { commEnv: "production" }), credentials: credentials() });
      const seen: string[] = [];
      for (const client of [ses, sts]) {
        // innermost step: record the target and stop before the transport (no network)
        (client as unknown as PinnableClient).middlewareStack.add(
          () => async args => {
            const req = args.request as { protocol: string; hostname: string };
            seen.push(`${req.protocol}//${req.hostname}`);
            throw Object.assign(new Error("intercepted"), { name: "InterceptedInTest" });
          },
          { step: "deserialize" as never, name: "interceptInTest", priority: "low" },
        );
      }
      const { GetAccountCommand } = await import("@aws-sdk/client-sesv2");
      const { GetCallerIdentityCommand } = await import("@aws-sdk/client-sts");
      await expect(ses.send(new GetAccountCommand({}))).rejects.toMatchObject({ name: "InterceptedInTest" });
      await expect(sts.send(new GetCallerIdentityCommand({}))).rejects.toMatchObject({ name: "InterceptedInTest" });
      expect(seen).toEqual(["https://email.ap-south-1.amazonaws.com", "https://sts.ap-south-1.amazonaws.com"]);
      expect(recorded).toHaveLength(0);
    } finally {
      for (const [key, value] of [["AWS_ENDPOINT_URL", saved.all], ["AWS_ENDPOINT_URL_SESV2", saved.ses], ["AWS_ENDPOINT_URL_STS", saved.sts]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("the host pin refuses a request to any other host or protocol", async () => {
    let added: ((next: (args: { request: unknown }) => Promise<unknown>) => (args: { request: unknown }) => Promise<unknown>) | null = null;
    const fake: PinnableClient = { middlewareStack: { add: middleware => void (added = middleware) } };
    pinRequestHost(fake, "email.ap-south-1.amazonaws.com", "https:", "ses");
    const handler = added!(async () => "sent");
    await expect(handler({ request: { hostname: "email.ap-south-1.amazonaws.com", protocol: "https:" } })).resolves.toBe("sent");
    await expect(handler({ request: { hostname: "evil.example", protocol: "https:" } })).rejects.toThrow(/SES_ENDPOINT_NOT_ALLOWED/);
    await expect(handler({ request: { hostname: "email.ap-south-1.amazonaws.com", protocol: "http:" } })).rejects.toThrow(/SES_ENDPOINT_NOT_ALLOWED/);
  });
});
