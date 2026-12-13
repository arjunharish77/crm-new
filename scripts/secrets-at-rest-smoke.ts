/**
 * Local-only real-database check for the secret backfill: plain-text API key secrets, provider and
 * integration secretConfig, inbound-webhook secrets, telephony webhook secrets and header values,
 * and TOTP seeds in a temporary workspace are encrypted and still read back to the same values
 * (also through the real webhook verifiers), and a second run changes nothing and never
 * re-encrypts. Temporary tenant, removed afterwards.
 * Run: npx tsx scripts/secrets-at-rest-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { encryptPlaintextSecrets } from "../src/lib/server/secret-backfill";
import { isEncryptedSecret, isSealedSecretJson, openSecretJson, readStoredSecret } from "../src/lib/server/secret-encryption";
import { createHmac } from "crypto";
import { verifyInboundWebhookRequest } from "../src/lib/server/inbound-webhooks";
import { verifyTelephonyWebhookRequest } from "../src/lib/server/telephony-webhook";
import { openClickToCallHeaders } from "../src/lib/server/telephony-secrets";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const tenantId = randomUUID();
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Secrets at rest smoke', now())`, [tenantId]);
    const roleId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke', '{"recordAccess":"OWN"}', now())`, [roleId, tenantId]);
    const userId = randomUUID();
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "mfaEnabled", "mfaSecret", "updatedAt") values ($1, $2, $3, 'Smoke', 'x', $4, 'ACTIVE', true, 'JBSWY3DPEHPK3PXP', now())`, [userId, tenantId, `secrets.${userId.slice(0, 8)}@smoke.invalid`, roleId]);
    const apiKeyId = randomUUID();
    await q(`insert into "ApiKey" (id, "tenantId", name, secret, "previousSecret", "previousSecretExpiresAt") values ($1, $2, 'Smoke key', 'plain-current', 'plain-previous', now() + interval '1 day')`, [apiKeyId, tenantId]);
    const providerId = randomUUID();
    await q(`insert into "CommunicationProviderConfig" (id, "tenantId", channel, "providerType", name, "secretConfig") values ($1, $2, 'EMAIL', 'SMTP', 'Smoke SMTP', $3)`, [providerId, tenantId, { username: "u", password: "p" }]);
    const emptyProviderId = randomUUID();
    await q(`insert into "CommunicationProviderConfig" (id, "tenantId", channel, "providerType", name) values ($1, $2, 'SMS', 'GENERIC_HTTP', 'Smoke empty')`, [emptyProviderId, tenantId]);
    const integrationId = randomUUID();
    await q(`insert into "ExternalIntegration" (id, "tenantId", name, "endpointUrl", "authType", "secretConfig") values ($1, $2, 'Smoke ERP', 'https://erp.smoke.invalid', 'BEARER', $3)`, [integrationId, tenantId, { bearerToken: "t0ken" }]);
    const subscriptionId = randomUUID();
    await q(`insert into "WebhookSubscription" (id, "tenantId", url, events, secret, "isActive", "rateLimitPerMinute", "updatedAt") values ($1, $2, 'https://hooks.smoke.invalid/in', '["LEAD_CREATED"]'::jsonb, 'plain-whsec', true, 60, now())`, [subscriptionId, tenantId]);
    const settingId = randomUUID();
    await q(`insert into "IntegrationSetting" (id, "tenantId", type, config, "isActive") values ($1, $2, 'INBOUND_WEBHOOK', $3, true)`, [settingId, tenantId, { currentSecret: "inbound-current", previousSecret: "inbound-previous", previousSecretExpiresAt: null }]);

    const telephonySettingId = randomUUID();
    await q(`insert into "IntegrationSetting" (id, "tenantId", type, config, "isActive") values ($1, $2, 'TELEPHONY', $3, true)`, [telephonySettingId, tenantId, {
      provider: "custom", clickToCallUrl: "https://dialer.smoke.invalid/call", webhookSecret: "tel-current", previousWebhookSecret: "tel-previous",
      clickToCallHeaders: [{ key: "X-Api-Key", value: "dialer-key" }, { key: "X-Empty", value: "" }],
    }]);

    const dry = await encryptPlaintextSecrets({ tenantId, dryRun: true });
    check(dry.apiKeys === 1 && dry.communicationProviders === 1 && dry.externalIntegrations === 1 && dry.inboundWebhooks === 1 && dry.totpSeeds === 1 && dry.telephony === 1 && dry.webhookSubscriptions === 1 && dry.providerWebhookTokens === 2, "dry run counts one of each (both connectors have a token) and skips the empty provider secretConfig");
    check((await q(`select secret from "ApiKey" where id = $1`, [apiKeyId])).rows[0].secret === "plain-current", "dry run changes nothing");

    const first = await encryptPlaintextSecrets({ tenantId });
    check(JSON.stringify(first) === JSON.stringify(dry), "the real run changes what the dry run counted");

    const key = (await q(`select secret, "previousSecret" from "ApiKey" where id = $1`, [apiKeyId])).rows[0];
    check(isEncryptedSecret(key.secret) && readStoredSecret(key.secret) === "plain-current", "API key secret is encrypted and reads back");
    check(isEncryptedSecret(key.previousSecret) && readStoredSecret(key.previousSecret) === "plain-previous", "API key previous secret is encrypted and reads back");
    const provider = (await q(`select "secretConfig" from "CommunicationProviderConfig" where id = $1`, [providerId])).rows[0].secretConfig;
    check(isSealedSecretJson(provider) && openSecretJson(provider).password === "p", "provider secretConfig is sealed and opens");
    check(JSON.stringify((await q(`select "secretConfig" from "CommunicationProviderConfig" where id = $1`, [emptyProviderId])).rows[0].secretConfig) === "{}", "an empty provider secretConfig stays {}");
    const integration = (await q(`select "secretConfig" from "ExternalIntegration" where id = $1`, [integrationId])).rows[0].secretConfig;
    check(isSealedSecretJson(integration) && openSecretJson(integration).bearerToken === "t0ken", "integration secretConfig is sealed and opens");
    const inbound = (await q(`select config from "IntegrationSetting" where id = $1`, [settingId])).rows[0].config;
    check(readStoredSecret(inbound.currentSecret) === "inbound-current" && isEncryptedSecret(inbound.currentSecret), "inbound current secret is encrypted");
    check(readStoredSecret(inbound.previousSecret) === "inbound-previous" && isEncryptedSecret(inbound.previousSecret), "inbound previous secret is encrypted");
    const subscription = (await q(`select secret from "WebhookSubscription" where id = $1`, [subscriptionId])).rows[0].secret;
    check(isEncryptedSecret(subscription) && readStoredSecret(subscription) === "plain-whsec", "webhook subscription secret is encrypted and reads back");
    const tokens = (await q(`select "webhookToken" from "CommunicationProviderConfig" where "tenantId" = $1`, [tenantId])).rows.map((row) => row.webhookToken as string);
    check(tokens.length === 2 && tokens.every((token) => isEncryptedSecret(token) && /^[0-9a-f]{64}$/.test(readStoredSecret(token) ?? "")), "provider webhook tokens are encrypted and read back as the original 64-hex token");
    const seed = (await q(`select "mfaSecret" from "User" where id = $1`, [userId])).rows[0].mfaSecret;
    check(isEncryptedSecret(seed) && readStoredSecret(seed) === "JBSWY3DPEHPK3PXP", "TOTP seed is encrypted and reads back");

    const telephony = (await q(`select config from "IntegrationSetting" where id = $1`, [telephonySettingId])).rows[0].config;
    check(isEncryptedSecret(telephony.webhookSecret) && readStoredSecret(telephony.webhookSecret) === "tel-current", "telephony webhook secret is encrypted and reads back");
    check(isEncryptedSecret(telephony.previousWebhookSecret) && readStoredSecret(telephony.previousWebhookSecret) === "tel-previous", "telephony previous webhook secret is encrypted and reads back");
    check(isEncryptedSecret(telephony.clickToCallHeaders[0].value) && JSON.stringify(openClickToCallHeaders(telephony.clickToCallHeaders)) === JSON.stringify([{ key: "X-Api-Key", value: "dialer-key" }, { key: "X-Empty", value: "" }]) && telephony.provider === "custom", "click-to-call header values are encrypted, names and other settings untouched");

    const sealedBefore = (await q(`select secret from "ApiKey" where id = $1`, [apiKeyId])).rows[0].secret;
    const second = await encryptPlaintextSecrets({ tenantId });
    check(Object.values(second).every((count) => count === 0), "running it again changes nothing");
    check((await q(`select secret from "ApiKey" where id = $1`, [apiKeyId])).rows[0].secret === sealedBefore, "already-encrypted values are not re-encrypted");

    const ts = String(Math.floor(Date.now() / 1000));
    const sign = (secret: string) => createHmac("sha256", secret).update(`${ts}.{}`).digest("hex");
    check((await verifyInboundWebhookRequest(tenantId, "{}", { signature: sign("inbound-current"), timestamp: ts })).ok, "real inbound webhook verifier accepts the old secret after the backfill");
    check((await verifyTelephonyWebhookRequest(tenantId, "{}", { signature: sign("tel-current"), timestamp: ts })).ok, "real telephony webhook verifier accepts the old secret after the backfill");

    console.log(`secrets-at-rest-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
