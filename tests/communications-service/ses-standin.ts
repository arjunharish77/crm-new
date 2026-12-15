import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

// A loopback stand-in for the SES v2 management API (P1 E11 pattern; P2_PLAN §11): only the
// operations the provisioner may call, with SES's REST-JSON shapes and error headers. No AWS. Every
// request is recorded (method, path, authorization header, body) so tests can assert the SigV4
// scope and the exact request bodies. P2 WP-F adds the four configuration-set calls (Get/Create
// ConfigurationSet, Get/Create ConfigurationSetEventDestination(s)); any other path (update, put
// options, delete) answers 400 BadRequestException, so a test sees it as a failure.
// DKIM restart (14 Dec 2026): PUT /v2/email/identities/{id}/dkim (PutEmailIdentityDkimAttributes).
// SigningEnabled=true on an existing identity moves DKIM back to PENDING (a new verification window,
// the SES v2 behaviour after FAILED / TEMPORARY_FAILURE); SigningEnabled=false answers 400 here so a
// test notices if the provisioner ever tries to turn signing off. `failDkim` simulates the 72 h timeout.

export type StandinRequest = { method: string; path: string; authorization: string; body: any };
type Tag = { Key: string; Value: string };

export type StandinState = {
  account: string;
  tenants: Map<string, { TenantName: string; TenantId: string; TenantArn: string; Tags: Tag[]; SendingStatus: string }>;
  identities: Map<string, { Tags: Tag[]; dkimStatus: string; tokens: string[]; mailFrom: { MailFromDomain: string; MailFromDomainStatus: string; BehaviorOnMxFailure: string } | null; verified: boolean; keyLength: string }>;
  associations: Map<string, Set<string>>;
  /** WP-F: configuration sets by name, each with its event destinations. */
  configurationSets: Map<string, {
    Tags: Tag[];
    SendingOptions: { SendingEnabled: boolean };
    ReputationOptions: { ReputationMetricsEnabled: boolean };
    TrackingOptions?: unknown;
    destinations: Array<{ Name: string; Enabled: boolean; MatchingEventTypes: string[]; SnsDestination?: { TopicArn: string } }>;
  }>;
  requests: StandinRequest[];
  /** DKIM restarts accepted (PutEmailIdentityDkimAttributes with SigningEnabled=true). */
  dkimRestarts: number;
  /** Queue of forced failures: the next matching operation answers with this error. */
  failures: Array<{ op: string; status: number; type: string }>;
};

function send(res: ServerResponse, status: number, body: unknown, errorType?: string) {
  const headers: Record<string, string> = { "content-type": "application/json", "x-amzn-requestid": "standin-request" };
  if (errorType) headers["x-amzn-errortype"] = errorType;
  res.writeHead(status, headers);
  res.end(JSON.stringify(body ?? {}));
}

function readBody(req: IncomingMessage): Promise<any> {
  return new Promise(resolve => {
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      try {
        resolve(text ? JSON.parse(text) : {});
      } catch {
        resolve({ raw: text });
      }
    });
  });
}

export async function startSesStandin(account = "433464105528") {
  const state: StandinState = { account, tenants: new Map(), identities: new Map(), associations: new Map(), configurationSets: new Map(), requests: [], dkimRestarts: 0, failures: [] };
  const fail = (op: string, res: ServerResponse) => {
    const index = state.failures.findIndex(failure => failure.op === op);
    if (index < 0) return false;
    const [failure] = state.failures.splice(index, 1);
    send(res, failure.status, { message: "forced failure" }, failure.type);
    return true;
  };
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const body = await readBody(req);
    const path = decodeURIComponent(url.pathname);
    state.requests.push({ method: req.method ?? "", path, authorization: String(req.headers.authorization ?? ""), body });
    const identityMatch = /^\/v2\/email\/identities\/([^/]+)(\/mail-from)?$/.exec(path);
    const dkimMatch = /^\/v2\/email\/identities\/([^/]+)\/dkim$/.exec(path);
    if (dkimMatch && req.method === "PUT") {
      if (fail("PutEmailIdentityDkimAttributes", res)) return;
      const identity = state.identities.get(dkimMatch[1]);
      if (!identity) return send(res, 404, { message: "not found" }, "NotFoundException");
      if (body.SigningEnabled !== true) return send(res, 400, { message: "the stand-in never expects signing to be turned off" }, "BadRequestException");
      identity.dkimStatus = "PENDING";
      identity.verified = false;
      state.dkimRestarts += 1;
      return send(res, 200, {});
    }
    const setMatch = /^\/v2\/email\/configuration-sets\/([^/]+)(\/event-destinations)?$/.exec(path);
    if (req.method === "POST" && path === "/v2/email/configuration-sets") {
      if (fail("CreateConfigurationSet", res)) return;
      if (state.configurationSets.has(body.ConfigurationSetName)) return send(res, 400, { message: "exists" }, "AlreadyExistsException");
      state.configurationSets.set(body.ConfigurationSetName, {
        Tags: body.Tags ?? [],
        SendingOptions: { SendingEnabled: body.SendingOptions?.SendingEnabled ?? true },
        ReputationOptions: { ReputationMetricsEnabled: body.ReputationOptions?.ReputationMetricsEnabled ?? false },
        ...(body.TrackingOptions ? { TrackingOptions: body.TrackingOptions } : {}),
        destinations: [],
      });
      return send(res, 200, {});
    }
    if (setMatch && req.method === "GET" && !setMatch[2]) {
      if (fail("GetConfigurationSet", res)) return;
      const set = state.configurationSets.get(setMatch[1]);
      if (!set) return send(res, 404, { message: "not found" }, "NotFoundException");
      return send(res, 200, { ConfigurationSetName: setMatch[1], SendingOptions: set.SendingOptions, ReputationOptions: set.ReputationOptions, Tags: set.Tags, ...(set.TrackingOptions ? { TrackingOptions: set.TrackingOptions } : {}) });
    }
    if (setMatch && setMatch[2] && req.method === "GET") {
      if (fail("GetConfigurationSetEventDestinations", res)) return;
      const set = state.configurationSets.get(setMatch[1]);
      if (!set) return send(res, 404, { message: "not found" }, "NotFoundException");
      return send(res, 200, { EventDestinations: set.destinations });
    }
    if (setMatch && setMatch[2] && req.method === "POST") {
      if (fail("CreateConfigurationSetEventDestination", res)) return;
      const set = state.configurationSets.get(setMatch[1]);
      if (!set) return send(res, 404, { message: "not found" }, "NotFoundException");
      if (set.destinations.some(destination => destination.Name === body.EventDestinationName)) return send(res, 400, { message: "exists" }, "AlreadyExistsException");
      set.destinations.push({ Name: body.EventDestinationName, Enabled: body.EventDestination?.Enabled === true, MatchingEventTypes: body.EventDestination?.MatchingEventTypes ?? [], ...(body.EventDestination?.SnsDestination ? { SnsDestination: body.EventDestination.SnsDestination } : {}) });
      return send(res, 200, {});
    }
    if (req.method === "POST" && path === "/v2/email/tenants/get") {
      if (fail("GetTenant", res)) return;
      const tenant = state.tenants.get(body.TenantName);
      return tenant ? send(res, 200, { Tenant: tenant }) : send(res, 404, { message: "Tenant not found" }, "NotFoundException");
    }
    if (req.method === "POST" && path === "/v2/email/tenants") {
      if (fail("CreateTenant", res)) return;
      if (state.tenants.has(body.TenantName)) return send(res, 400, { message: "exists" }, "AlreadyExistsException");
      const id = `t-${state.tenants.size + 1}`;
      const tenant = { TenantName: body.TenantName, TenantId: id, TenantArn: `arn:aws:ses:ap-south-1:${state.account}:tenant/${body.TenantName}/${id}`, Tags: body.Tags ?? [], SendingStatus: "ENABLED" };
      state.tenants.set(body.TenantName, tenant);
      return send(res, 200, tenant);
    }
    if (req.method === "POST" && path === "/v2/email/identities") {
      if (fail("CreateEmailIdentity", res)) return;
      if (state.identities.has(body.EmailIdentity)) return send(res, 400, { message: "exists" }, "AlreadyExistsException");
      const seed = body.EmailIdentity.replace(/[^a-z0-9]/g, "").padEnd(8, "x").slice(0, 8);
      state.identities.set(body.EmailIdentity, {
        Tags: body.Tags ?? [], dkimStatus: "PENDING", verified: false, mailFrom: null,
        tokens: [1, 2, 3].map(n => `${seed}${n}`.padEnd(32, "a")), keyLength: body.DkimSigningAttributes?.NextSigningKeyLength ?? "RSA_1024_BIT",
      });
      return send(res, 200, { IdentityType: "DOMAIN", VerifiedForSendingStatus: false, DkimAttributes: { Status: "PENDING", SigningEnabled: true } });
    }
    if (identityMatch && req.method === "GET" && !identityMatch[2]) {
      if (fail("GetEmailIdentity", res)) return;
      const identity = state.identities.get(identityMatch[1]);
      if (!identity) return send(res, 404, { message: "not found" }, "NotFoundException");
      return send(res, 200, {
        IdentityType: "DOMAIN",
        VerifiedForSendingStatus: identity.verified,
        DkimAttributes: { Status: identity.dkimStatus, Tokens: identity.tokens, SigningEnabled: true, SigningAttributesOrigin: "AWS_SES", SigningHostedZone: "dkim.amazonses.com", CurrentSigningKeyLength: identity.keyLength },
        ...(identity.mailFrom ? { MailFromAttributes: identity.mailFrom } : {}),
        Tags: identity.Tags,
      });
    }
    if (identityMatch && req.method === "PUT" && identityMatch[2]) {
      if (fail("PutEmailIdentityMailFromAttributes", res)) return;
      const identity = state.identities.get(identityMatch[1]);
      if (!identity) return send(res, 404, { message: "not found" }, "NotFoundException");
      identity.mailFrom = { MailFromDomain: body.MailFromDomain, MailFromDomainStatus: "PENDING", BehaviorOnMxFailure: body.BehaviorOnMxFailure };
      return send(res, 200, {});
    }
    if (req.method === "POST" && path === "/v2/email/tenants/resources") {
      if (fail("CreateTenantResourceAssociation", res)) return;
      const set = state.associations.get(body.TenantName) ?? new Set<string>();
      if (set.has(body.ResourceArn)) return send(res, 400, { message: "exists" }, "AlreadyExistsException");
      set.add(body.ResourceArn);
      state.associations.set(body.TenantName, set);
      return send(res, 200, {});
    }
    if (req.method === "POST" && path === "/v2/email/tenants/resources/list") {
      if (fail("ListTenantResources", res)) return;
      const set = state.associations.get(body.TenantName) ?? new Set<string>();
      return send(res, 200, { TenantResources: [...set].map(arn => ({ ResourceType: arn.includes(":configuration-set/") ? "CONFIGURATION_SET" : "EMAIL_IDENTITY", ResourceArn: arn })) });
    }
    return send(res, 400, { message: `unsupported ${req.method} ${path}` }, "BadRequestException");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    state,
    endpoint: `http://127.0.0.1:${port}`,
    /** Simulates the client's DNS being found by SES. */
    verify(domain: string) {
      const identity = state.identities.get(domain);
      if (!identity) throw new Error("no identity");
      identity.dkimStatus = "SUCCESS";
      identity.verified = true;
      if (identity.mailFrom) identity.mailFrom.MailFromDomainStatus = "SUCCESS";
    },
    /** Simulates SES giving up after its 72-hour window (or a hard DKIM failure). */
    failDkim(domain: string, status: "FAILED" | "TEMPORARY_FAILURE" = "FAILED") {
      const identity = state.identities.get(domain);
      if (!identity) throw new Error("no identity");
      identity.dkimStatus = status;
      identity.verified = false;
    },
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}
