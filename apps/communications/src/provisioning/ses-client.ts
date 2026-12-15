import {
  CreateConfigurationSetCommand,
  CreateConfigurationSetEventDestinationCommand,
  CreateEmailIdentityCommand,
  CreateTenantCommand,
  CreateTenantResourceAssociationCommand,
  GetConfigurationSetCommand,
  GetConfigurationSetEventDestinationsCommand,
  GetEmailIdentityCommand,
  GetTenantCommand,
  ListTenantResourcesCommand,
  PutEmailIdentityDkimAttributesCommand,
  PutEmailIdentityMailFromAttributesCommand,
  SESv2Client,
  type EventType,
  type SESv2ClientConfig,
} from "@aws-sdk/client-sesv2";
import { mapSesError } from "./errors";
import type { ProvisionerSettings } from "./settings";

// The ONLY SES operations the provisioner can call (owner decision Q3: create and read only). There is
// deliberately no delete, send, update, put-options, tag-removal or account operation in this
// interface, so no code path can reach one. P2 WP-F adds the four create/read calls for the tenant
// configuration sets and their event destination (approval A1 for the topic; the provisioner IAM
// policy's TenantConfigSets statement). The SDK implementation below is the single place the AWS
// client exists; tests inject a fake or point it at a loopback stand-in server.
//
// DKIM verification restart (owner approval 14 Dec 2026, G-W6; approval A2 gains
// ses:PutEmailIdentityDkimAttributes on identity/*): the one action that is neither a create nor a
// read. It re-enables DKIM signing (SigningEnabled=true) on an identity that already signs, which makes
// SES start a new DKIM verification window without deleting or re-creating the identity. It never
// sends SigningEnabled=false.

export type SesTag = Readonly<{ key: string; value: string }>;
export type SesTenantView = Readonly<{ name: string; arn: string | null; sendingStatus: string | null; tags: readonly SesTag[] }>;
export type SesIdentityView = Readonly<{
  verifiedForSending: boolean;
  dkimStatus: string | null;
  dkimTokens: readonly string[];
  signingHostedZone: string | null;
  signingKeyLength: string | null;
  mailFromDomain: string | null;
  mailFromStatus: string | null;
  behaviorOnMxFailure: string | null;
  tags: readonly SesTag[];
}>;

export type SesConfigurationSetView = Readonly<{
  name: string;
  sendingEnabled: boolean | null;
  reputationMetricsEnabled: boolean | null;
  tags: readonly SesTag[];
}>;
export type SesEventDestinationView = Readonly<{
  name: string;
  enabled: boolean;
  eventTypes: readonly string[];
  /** The SNS destination's topic, or null for any other destination kind. */
  snsTopicArn: string | null;
}>;

export interface SesProvisioningApi {
  getTenant(name: string): Promise<SesTenantView | null>;
  createTenant(name: string, tags: readonly SesTag[]): Promise<SesTenantView>;
  getEmailIdentity(domain: string): Promise<SesIdentityView | null>;
  /** Easy DKIM, RSA 2048-bit, with tags. */
  createEmailIdentity(domain: string, tags: readonly SesTag[]): Promise<void>;
  /** Custom MAIL FROM with BehaviorOnMxFailure = USE_DEFAULT_VALUE (E6). */
  putMailFrom(domain: string, mailFromDomain: string): Promise<void>;
  createTenantResourceAssociation(tenantName: string, resourceArn: string): Promise<void>;
  listTenantResourceArns(tenantName: string): Promise<string[]>;
  /**
   * DKIM restart: PutEmailIdentityDkimAttributes with SigningEnabled=true (never false). Restarts
   * verification after a FAILED / TEMPORARY_FAILURE status; deletes nothing.
   */
  restartDkimVerification(domain: string): Promise<void>;
  /** WP-F. Null when the set does not exist. */
  getConfigurationSet(name: string): Promise<SesConfigurationSetView | null>;
  /** WP-F: reputation metrics on, sending enabled, our tags; no tracking, delivery or suppression overrides. */
  createConfigurationSet(name: string, tags: readonly SesTag[]): Promise<void>;
  /** WP-F. Null when the set does not exist. */
  getConfigurationSetEventDestinations(name: string): Promise<SesEventDestinationView[] | null>;
  /** WP-F: one enabled SNS destination with exactly the given event types. */
  createConfigurationSetEventDestination(name: string, destinationName: string, topicArn: string, eventTypes: readonly string[]): Promise<void>;
}

const toTags = (tags: readonly SesTag[]) => tags.map(tag => ({ Key: tag.key, Value: tag.value }));
const fromTags = (tags: Array<{ Key?: string; Value?: string }> | undefined): SesTag[] =>
  (tags ?? []).filter(tag => typeof tag.Key === "string").map(tag => ({ key: tag.Key as string, value: tag.Value ?? "" }));

/** NotFound as null; every other error is rethrown for the adapter to classify. */
async function orNull<T>(work: () => Promise<T>): Promise<T | null> {
  try {
    return await work();
  } catch (error) {
    if (mapSesError(error).kind === "NOT_FOUND") return null;
    throw error;
  }
}

export const MAX_TENANT_RESOURCE_PAGES = 20;

export function createSesv2ProvisioningApi(settings: Pick<ProvisionerSettings, "region" | "endpoint" | "commEnv">, credentials: NonNullable<SESv2ClientConfig["credentials"]>): SesProvisioningApi {
  if (settings.commEnv === "production" && settings.endpoint) throw new Error("SES_ENDPOINT_FORBIDDEN_IN_PRODUCTION");
  const client = new SESv2Client({
    region: settings.region,
    credentials,
    // One attempt per call: the adapter owns retries, the budget and the backoff.
    maxAttempts: 1,
    ...(settings.endpoint ? { endpoint: settings.endpoint } : {}),
  });
  return {
    async getTenant(name) {
      const result = await orNull(() => client.send(new GetTenantCommand({ TenantName: name })));
      const tenant = result?.Tenant;
      if (!tenant) return null;
      return { name: tenant.TenantName ?? name, arn: tenant.TenantArn ?? null, sendingStatus: tenant.SendingStatus ?? null, tags: fromTags(tenant.Tags) };
    },
    async createTenant(name, tags) {
      const result = await client.send(new CreateTenantCommand({ TenantName: name, Tags: toTags(tags) }));
      return { name: result.TenantName ?? name, arn: result.TenantArn ?? null, sendingStatus: result.SendingStatus ?? null, tags: fromTags(result.Tags) };
    },
    async getEmailIdentity(domain) {
      const result = await orNull(() => client.send(new GetEmailIdentityCommand({ EmailIdentity: domain })));
      if (!result) return null;
      return {
        verifiedForSending: result.VerifiedForSendingStatus === true,
        dkimStatus: result.DkimAttributes?.Status ?? null,
        dkimTokens: result.DkimAttributes?.Tokens ?? [],
        signingHostedZone: result.DkimAttributes?.SigningHostedZone ?? null,
        signingKeyLength: result.DkimAttributes?.CurrentSigningKeyLength ?? result.DkimAttributes?.NextSigningKeyLength ?? null,
        mailFromDomain: result.MailFromAttributes?.MailFromDomain ?? null,
        mailFromStatus: result.MailFromAttributes?.MailFromDomainStatus ?? null,
        behaviorOnMxFailure: result.MailFromAttributes?.BehaviorOnMxFailure ?? null,
        tags: fromTags(result.Tags),
      };
    },
    async createEmailIdentity(domain, tags) {
      await client.send(new CreateEmailIdentityCommand({ EmailIdentity: domain, Tags: toTags(tags), DkimSigningAttributes: { NextSigningKeyLength: "RSA_2048_BIT" } }));
    },
    async putMailFrom(domain, mailFromDomain) {
      await client.send(new PutEmailIdentityMailFromAttributesCommand({ EmailIdentity: domain, MailFromDomain: mailFromDomain, BehaviorOnMxFailure: "USE_DEFAULT_VALUE" }));
    },
    async createTenantResourceAssociation(tenantName, resourceArn) {
      await client.send(new CreateTenantResourceAssociationCommand({ TenantName: tenantName, ResourceArn: resourceArn }));
    },
    async restartDkimVerification(domain) {
      await client.send(new PutEmailIdentityDkimAttributesCommand({ EmailIdentity: domain, SigningEnabled: true }));
    },
    async listTenantResourceArns(tenantName) {
      const arns: string[] = [];
      let token: string | undefined;
      for (let page = 0; page < MAX_TENANT_RESOURCE_PAGES; page++) {
        const result = await client.send(new ListTenantResourcesCommand({ TenantName: tenantName, PageSize: 100, NextToken: token }));
        for (const resource of result.TenantResources ?? []) if (resource.ResourceArn) arns.push(resource.ResourceArn);
        token = result.NextToken;
        if (!token) break;
      }
      return arns;
    },
    async getConfigurationSet(name) {
      const result = await orNull(() => client.send(new GetConfigurationSetCommand({ ConfigurationSetName: name })));
      if (!result) return null;
      return {
        name: result.ConfigurationSetName ?? name,
        sendingEnabled: typeof result.SendingOptions?.SendingEnabled === "boolean" ? result.SendingOptions.SendingEnabled : null,
        reputationMetricsEnabled: typeof result.ReputationOptions?.ReputationMetricsEnabled === "boolean" ? result.ReputationOptions.ReputationMetricsEnabled : null,
        tags: fromTags(result.Tags),
      };
    },
    async createConfigurationSet(name, tags) {
      await client.send(new CreateConfigurationSetCommand({
        ConfigurationSetName: name,
        ReputationOptions: { ReputationMetricsEnabled: true },
        SendingOptions: { SendingEnabled: true },
        Tags: toTags(tags),
      }));
    },
    async getConfigurationSetEventDestinations(name) {
      const result = await orNull(() => client.send(new GetConfigurationSetEventDestinationsCommand({ ConfigurationSetName: name })));
      if (!result) return null;
      return (result.EventDestinations ?? []).map(destination => ({
        name: destination.Name ?? "",
        enabled: destination.Enabled === true,
        eventTypes: [...(destination.MatchingEventTypes ?? [])],
        snsTopicArn: destination.SnsDestination?.TopicArn ?? null,
      }));
    },
    async createConfigurationSetEventDestination(name, destinationName, topicArn, eventTypes) {
      await client.send(new CreateConfigurationSetEventDestinationCommand({
        ConfigurationSetName: name,
        EventDestinationName: destinationName,
        EventDestination: { Enabled: true, MatchingEventTypes: [...eventTypes] as EventType[], SnsDestination: { TopicArn: topicArn } },
      }));
    },
  };
}
