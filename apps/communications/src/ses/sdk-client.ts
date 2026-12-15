import { GetAccountCommand, SendEmailCommand, SESv2Client, type SESv2ClientConfig } from "@aws-sdk/client-sesv2";
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";
import { CommConfigError } from "../errors";
import type { SesApi } from "./adapter";
import { SES_PRODUCTION_REGION, type SesSettings } from "./settings";

// WP-7 SDK binding: the real SESv2 and STS clients behind the adapter's SesApi. This is the only
// file of the service that imports the SES/STS SDKs.
//
// Endpoint and credential safety:
// - credentials: only the provider passed in (the sender's createAwsCredentials("sender")); the
//   SDK default chain is never consulted because `credentials` is always explicit;
// - region: explicit; production must be ap-south-1;
// - endpoint: a custom endpoint (the local stand-in) is refused in production; endpoint URLs from
//   AWS_ENDPOINT_URL* or a shared config file are ignored (`ignoreConfiguredEndpointUrls`), FIPS
//   and dual-stack are off, and in production a finalizeRequest middleware refuses any request
//   whose host is not the regional SES / STS host over https;
// - retries: maxAttempts 1 (an SDK retry could silently duplicate a send; retries belong to the
//   CRM's backoff for RETRYABLE failures only);
// - timeouts: connect 3 s (a connect timeout is provably pre-transmission), request 10 s with
//   throwOnRequestTimeout (without it @smithy only logs a warning).

export const SES_CONNECT_TIMEOUT_MS = 3_000;
export const SES_REQUEST_TIMEOUT_MS = 10_000;

export type SesClientOptions = Readonly<{
  settings: SesSettings;
  /** The sender role's provider: createAwsCredentials("sender", { secretsDir }). */
  credentials: NonNullable<SESv2ClientConfig["credentials"]>;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
}>;

/** The regional hosts production may reach. */
export function productionHosts(region: string): { ses: string; sts: string } {
  return { ses: `email.${region}.amazonaws.com`, sts: `sts.${region}.amazonaws.com` };
}

export type PinnableClient = {
  middlewareStack: {
    add(
      middleware: (next: (args: { request: unknown }) => Promise<unknown>) => (args: { request: unknown }) => Promise<unknown>,
      options: { step: "finalizeRequest"; name: string; priority: "low" },
    ): void;
  };
};

/** Adds a finalizeRequest check that refuses any request to another host/protocol (exported for tests). */
export function pinRequestHost(client: PinnableClient, host: string, protocol: "https:" | "http:", name: string): void {
  client.middlewareStack.add(
    next => async args => {
      const request = args.request as { hostname?: unknown; protocol?: unknown };
      if (request.hostname !== host || request.protocol !== protocol) {
        throw new CommConfigError("SES_ENDPOINT_NOT_ALLOWED", name);
      }
      return next(args);
    },
    { step: "finalizeRequest", name: `commEndpointPin_${name}`, priority: "low" },
  );
}

export function createSesSdkClients(options: SesClientOptions): { ses: SESv2Client; sts: STSClient; api: SesApi } {
  const { settings, credentials } = options;
  if (!credentials) throw new CommConfigError("SES_CREDENTIALS_REQUIRED");
  if (settings.commEnv === "production") {
    if (settings.endpoint !== null) throw new CommConfigError("SES_ENDPOINT_FORBIDDEN_IN_PRODUCTION", "COMM_SES_ENDPOINT");
    if (settings.region !== SES_PRODUCTION_REGION) throw new CommConfigError("SES_REGION_NOT_ALLOWED", "AWS_REGION");
  }
  const requestHandler = {
    connectionTimeout: options.connectTimeoutMs ?? SES_CONNECT_TIMEOUT_MS,
    requestTimeout: options.requestTimeoutMs ?? SES_REQUEST_TIMEOUT_MS,
    throwOnRequestTimeout: true,
  };
  const common = {
    region: settings.region,
    credentials,
    maxAttempts: 1,
    useFipsEndpoint: false,
    useDualstackEndpoint: false,
    ignoreConfiguredEndpointUrls: true,
    requestHandler,
    ...(settings.endpoint ? { endpoint: settings.endpoint } : {}),
  };
  const ses = new SESv2Client(common);
  const sts = new STSClient(common);
  if (settings.endpoint) {
    const url = new URL(settings.endpoint);
    const protocol = url.protocol === "https:" ? "https:" : "http:";
    pinRequestHost(ses as unknown as PinnableClient, url.hostname, protocol, "ses");
    pinRequestHost(sts as unknown as PinnableClient, url.hostname, protocol, "sts");
  } else {
    const hosts = productionHosts(settings.region);
    pinRequestHost(ses as unknown as PinnableClient, hosts.ses, "https:", "ses");
    pinRequestHost(sts as unknown as PinnableClient, hosts.sts, "https:", "sts");
  }

  const api: SesApi = Object.freeze({
    region: settings.region,
    sendEmail: (input, { abortSignal }) => ses.send(new SendEmailCommand(input), { abortSignal }),
    getAccount: ({ abortSignal }) => ses.send(new GetAccountCommand({}), { abortSignal }),
    getCallerAccount: async ({ abortSignal }) => (await sts.send(new GetCallerIdentityCommand({}), { abortSignal })).Account,
  });
  return { ses, sts, api };
}
