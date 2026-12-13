import { queryAsSystem, executeAsSystem } from "@/lib/db/query";
import { isEncryptedSecret, isSealedSecretJson, openSecretJson, sealSecret, sealSecretJson } from "@/lib/server/secret-encryption";
import { hasPlaintextTelephonySecrets, sealTelephonySecrets } from "@/lib/server/telephony-secrets";

// Encrypts the secrets written before encryption at rest existed. Runs on the system pool across
// every workspace (or one, with tenantId). Each update only applies if the row still holds the
// value read, so a concurrent app write is never overwritten; re-running is harmless. dryRun
// counts without writing.
export type SecretBackfillCounts = {
  apiKeys: number;
  communicationProviders: number;
  externalIntegrations: number;
  inboundWebhooks: number;
  providerWebhookTokens: number;
  telephony: number;
  totpSeeds: number;
  webhookSubscriptions: number;
};

const plain = (value: unknown) => typeof value === "string" && value !== "" && !isEncryptedSecret(value);

export async function encryptPlaintextSecrets(options: { tenantId?: string; dryRun?: boolean } = {}): Promise<SecretBackfillCounts> {
  const { tenantId, dryRun = false } = options;
  const scope = (column = '"tenantId"') => (tenantId ? ` and ${column} = $1` : "");
  const args = tenantId ? [tenantId] : [];
  const counts: SecretBackfillCounts = { apiKeys: 0, communicationProviders: 0, externalIntegrations: 0, inboundWebhooks: 0, providerWebhookTokens: 0, telephony: 0, totpSeeds: 0, webhookSubscriptions: 0 };

  const apiKeys = await queryAsSystem<{ id: string; secret: string; previousSecret: string | null }>(
    `select id, secret, "previousSecret" from "ApiKey" where true${scope()}`, args);
  for (const row of apiKeys) {
    if (!plain(row.secret) && !plain(row.previousSecret)) continue;
    counts.apiKeys += 1;
    if (dryRun) continue;
    await executeAsSystem(
      `update "ApiKey" set secret = $1, "previousSecret" = $2 where id = $3 and secret = $4 and "previousSecret" is not distinct from $5`,
      [sealSecret(row.secret), row.previousSecret ? sealSecret(row.previousSecret) : null, row.id, row.secret, row.previousSecret],
    );
  }

  for (const [table, key] of [["CommunicationProviderConfig", "communicationProviders"], ["ExternalIntegration", "externalIntegrations"]] as const) {
    const rows = await queryAsSystem<{ id: string; secretConfig: unknown }>(
      `select id, "secretConfig" from "${table}" where "secretConfig" <> '{}'::jsonb${scope()}`, args);
    for (const row of rows) {
      if (isSealedSecretJson(row.secretConfig)) continue;
      const sealed = sealSecretJson(openSecretJson(row.secretConfig));
      if (!Object.keys(sealed).length) continue;
      counts[key] += 1;
      if (dryRun) continue;
      await executeAsSystem(`update "${table}" set "secretConfig" = $1 where id = $2 and "secretConfig" = $3::jsonb`, [sealed, row.id, JSON.stringify(row.secretConfig)]);
    }
  }

  // Per-connector provider webhook tokens and outgoing-webhook signing secrets.
  const tokenRows = await queryAsSystem<{ id: string; webhookToken: string }>(
    `select id, "webhookToken" from "CommunicationProviderConfig" where "webhookToken" not like 'v1:%'${scope()}`, args);
  for (const row of tokenRows) {
    if (!plain(row.webhookToken)) continue;
    counts.providerWebhookTokens += 1;
    if (dryRun) continue;
    await executeAsSystem(`update "CommunicationProviderConfig" set "webhookToken" = $1 where id = $2 and "webhookToken" = $3`, [sealSecret(row.webhookToken), row.id, row.webhookToken]);
  }
  const subscriptions = await queryAsSystem<{ id: string; secret: string }>(
    `select id, secret from "WebhookSubscription" where secret is not null and secret <> '' and secret not like 'v1:%'${scope()}`, args);
  for (const row of subscriptions) {
    counts.webhookSubscriptions += 1;
    if (dryRun) continue;
    await executeAsSystem(`update "WebhookSubscription" set secret = $1 where id = $2 and secret = $3`, [sealSecret(row.secret), row.id, row.secret]);
  }

  const settings = await queryAsSystem<{ id: string; config: Record<string, unknown> }>(
    `select id, config from "IntegrationSetting" where type = 'INBOUND_WEBHOOK'${scope()}`, args);
  for (const row of settings) {
    const config = row.config ?? {};
    if (!plain(config.currentSecret) && !plain(config.previousSecret)) continue;
    counts.inboundWebhooks += 1;
    if (dryRun) continue;
    const next = {
      ...config,
      currentSecret: plain(config.currentSecret) ? sealSecret(String(config.currentSecret)) : config.currentSecret,
      previousSecret: plain(config.previousSecret) ? sealSecret(String(config.previousSecret)) : config.previousSecret,
    };
    await executeAsSystem(`update "IntegrationSetting" set config = $1 where id = $2 and config = $3::jsonb`, [next, row.id, JSON.stringify(config)]);
  }

  // Telephony webhook secrets and click-to-call header values.
  const telephonySettings = await queryAsSystem<{ id: string; config: Record<string, unknown> }>(
    `select id, config from "IntegrationSetting" where type = 'TELEPHONY'${scope()}`, args);
  for (const row of telephonySettings) {
    if (!hasPlaintextTelephonySecrets(row.config)) continue;
    counts.telephony += 1;
    if (dryRun) continue;
    await executeAsSystem(`update "IntegrationSetting" set config = $1 where id = $2 and config = $3::jsonb`, [sealTelephonySecrets(row.config), row.id, JSON.stringify(row.config)]);
  }

  // TOTP seeds: without tenantId this includes platform admins (tenantId null).
  const users = await queryAsSystem<{ id: string; mfaSecret: string }>(
    `select id, "mfaSecret" from "User" where "mfaSecret" is not null and "mfaSecret" <> '' and "mfaSecret" not like 'v1:%'${scope()}`, args);
  for (const row of users) {
    counts.totpSeeds += 1;
    if (dryRun) continue;
    await executeAsSystem(`update "User" set "mfaSecret" = $1 where id = $2 and "mfaSecret" = $3`, [sealSecret(row.mfaSecret), row.id, row.mfaSecret]);
  }

  return counts;
}
