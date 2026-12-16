/**
 * Local-only real-database check for the G5 rewrap job (scripts/secrets-rewrap.ts): plain-text API
 * key secrets, provider and integration secretConfig, inbound-webhook secrets, telephony webhook
 * secrets and header values, and TOTP seeds in a temporary workspace are sealed and still read
 * back to the same values (also through the real webhook verifiers); a second run changes nothing;
 * then, with SECRET_WRITE_FORMAT=v2, every v1 value moves to v2 under the current key and still
 * reads back. Temporary tenant, removed afterwards (the append-only audit rows stay).
 * Run: npx tsx scripts/secrets-at-rest-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { rewrapSecrets, type RewrapReport } from "../src/lib/server/secret-rewrap";
import { isEncryptedSecret, isSealedForCurrentWrite, isSealedSecretJson, openSecretJson, readStoredSecret, sealedKeyIdOf } from "../src/lib/server/secret-encryption";
import { getSecretKeyring } from "../src/lib/server/secret-keyring";
import type { SecretPurpose } from "../src/lib/server/secret-locations";
import { createHmac } from "crypto";
import { verifyInboundWebhookRequest } from "../src/lib/server/inbound-webhooks";
import { verifyTelephonyWebhookRequest } from "../src/lib/server/telephony-webhook";
import { openClickToCallHeaders, telephonyHeaderContext } from "../src/lib/server/telephony-secrets";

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

    // G5 §4.2: the registry-driven rewrap job replaces the old plain-text backfill.
    const ctx = (purpose: SecretPurpose) => ({ purpose, tenantId });
    const counts = (report: RewrapReport) => Object.fromEntries(report.entries.filter((entry) => entry.rewrapped).map((entry) => [entry.purpose, entry.rewrapped]));
    const dry = await rewrapSecrets({ tenantId, dryRun: true, pauseMs: 0 });
    check(JSON.stringify(counts(dry)) === JSON.stringify({
      "api_key.secret": 2, "comm_provider.secret_config": 1, "comm_provider.webhook_token": 2, "external_integration.secret_config": 1, "external_integration.endpoint_url": 1, "telephony.webhook_secret": 2,
      "telephony.click_to_call_header": 1, "inbound_webhook.secret": 2, "webhook_subscription.secret": 1, "user.mfa_secret": 1,
    }), "dry run counts every plain value (the empty provider secretConfig and empty header are skipped)");
    check(dry.totals.failed === 0 && dry.totals.rowsUpdated === 0, "dry run reports no unreadable rows and updates nothing");
    check((await q(`select secret from "ApiKey" where id = $1`, [apiKeyId])).rows[0].secret === "plain-current", "dry run changes nothing");

    const first = await rewrapSecrets({ tenantId, pauseMs: 0 });
    check(JSON.stringify(counts(first)) === JSON.stringify(counts(dry)), "the real run changes what the dry run counted");

    const verifyAll = async (label: string) => {
      const sealed = (value: unknown) => isEncryptedSecret(value) && isSealedForCurrentWrite(value);
      const key = (await q(`select secret, "previousSecret" from "ApiKey" where id = $1`, [apiKeyId])).rows[0];
      check(sealed(key.secret) && readStoredSecret(key.secret, ctx("api_key.secret")) === "plain-current", `${label}: API key secret is sealed and reads back`);
      check(sealed(key.previousSecret) && readStoredSecret(key.previousSecret, ctx("api_key.secret")) === "plain-previous", `${label}: API key previous secret is sealed and reads back`);
      const provider = (await q(`select "secretConfig" from "CommunicationProviderConfig" where id = $1`, [providerId])).rows[0].secretConfig;
      check(isSealedSecretJson(provider) && sealed(provider.__enc) && openSecretJson(provider, ctx("comm_provider.secret_config")).password === "p", `${label}: provider secretConfig is sealed and opens`);
      check(JSON.stringify((await q(`select "secretConfig" from "CommunicationProviderConfig" where id = $1`, [emptyProviderId])).rows[0].secretConfig) === "{}", `${label}: an empty provider secretConfig stays {}`);
      const integrationRow = (await q(`select "secretConfig", "endpointUrl" from "ExternalIntegration" where id = $1`, [integrationId])).rows[0];
      const integration = integrationRow.secretConfig;
      check(isSealedSecretJson(integration) && openSecretJson(integration, ctx("external_integration.secret_config")).bearerToken === "t0ken", `${label}: integration secretConfig is sealed and opens`);
      check(sealed(integrationRow.endpointUrl) && readStoredSecret(integrationRow.endpointUrl, ctx("external_integration.endpoint_url")) === "https://erp.smoke.invalid", `${label}: integration endpoint URL is sealed and reads back`);
      const inbound = (await q(`select config from "IntegrationSetting" where id = $1`, [settingId])).rows[0].config;
      check(readStoredSecret(inbound.currentSecret, ctx("inbound_webhook.secret")) === "inbound-current" && sealed(inbound.currentSecret), `${label}: inbound current secret is sealed`);
      check(readStoredSecret(inbound.previousSecret, ctx("inbound_webhook.secret")) === "inbound-previous" && sealed(inbound.previousSecret), `${label}: inbound previous secret is sealed`);
      const subscription = (await q(`select secret from "WebhookSubscription" where id = $1`, [subscriptionId])).rows[0].secret;
      check(sealed(subscription) && readStoredSecret(subscription, ctx("webhook_subscription.secret")) === "plain-whsec", `${label}: webhook subscription secret is sealed and reads back`);
      const tokens = (await q(`select "webhookToken" from "CommunicationProviderConfig" where "tenantId" = $1`, [tenantId])).rows.map((row) => row.webhookToken as string);
      check(tokens.length === 2 && tokens.every((token) => sealed(token) && /^[0-9a-f]{64}$/.test(readStoredSecret(token, ctx("comm_provider.webhook_token")) ?? "")), `${label}: provider webhook tokens are sealed and read back as the original 64-hex token`);
      const seed = (await q(`select "mfaSecret" from "User" where id = $1`, [userId])).rows[0].mfaSecret;
      check(sealed(seed) && readStoredSecret(seed, ctx("user.mfa_secret")) === "JBSWY3DPEHPK3PXP", `${label}: TOTP seed is sealed and reads back`);
      const telephony = (await q(`select config from "IntegrationSetting" where id = $1`, [telephonySettingId])).rows[0].config;
      check(sealed(telephony.webhookSecret) && readStoredSecret(telephony.webhookSecret, ctx("telephony.webhook_secret")) === "tel-current", `${label}: telephony webhook secret is sealed and reads back`);
      check(sealed(telephony.previousWebhookSecret) && readStoredSecret(telephony.previousWebhookSecret, ctx("telephony.webhook_secret")) === "tel-previous", `${label}: telephony previous webhook secret is sealed and reads back`);
      check(sealed(telephony.clickToCallHeaders[0].value) && JSON.stringify(openClickToCallHeaders(telephony.clickToCallHeaders, telephonyHeaderContext("clickToCallHeaders", tenantId))) === JSON.stringify([{ key: "X-Api-Key", value: "dialer-key" }, { key: "X-Empty", value: "" }]) && telephony.provider === "custom", `${label}: click-to-call header values are sealed, names and other settings untouched`);
      const ts = String(Math.floor(Date.now() / 1000));
      const sign = (secret: string) => createHmac("sha256", secret).update(`${ts}.{}`).digest("hex");
      check((await verifyInboundWebhookRequest(tenantId, "{}", { signature: sign("inbound-current"), timestamp: ts })).ok, `${label}: real inbound webhook verifier accepts the old secret`);
      check((await verifyTelephonyWebhookRequest(tenantId, "{}", { signature: sign("tel-current"), timestamp: ts })).ok, `${label}: real telephony webhook verifier accepts the old secret`);
    };
    await verifyAll("v1");

    const sealedBefore = (await q(`select secret from "ApiKey" where id = $1`, [apiKeyId])).rows[0].secret;
    const second = await rewrapSecrets({ tenantId, pauseMs: 0 });
    check(second.totals.rewrapped === 0 && second.totals.rowsUpdated === 0, "running it again changes nothing");
    check((await q(`select secret from "ApiKey" where id = $1`, [apiKeyId])).rows[0].secret === sealedBefore, "already-sealed values are not re-sealed");

    // Rollout step 2-3: writers move to v2, then the rewrap moves every v1 value to v2 under the current key.
    const previousFormat = process.env.SECRET_WRITE_FORMAT;
    process.env.SECRET_WRITE_FORMAT = "v2";
    try {
      const v2Dry = await rewrapSecrets({ tenantId, dryRun: true, pauseMs: 0 });
      check(JSON.stringify(counts(v2Dry)) === JSON.stringify(counts(dry)) && Object.values(v2Dry.entries).every((entry) => !entry.values.plain), "v2 dry run counts every v1 value and no plain text");
      const v2 = await rewrapSecrets({ tenantId, pauseMs: 0 });
      check(v2.totals.rewrapped === dry.totals.rewrapped && v2.totals.failed === 0, "the v2 rewrap moves every value");
      check(sealedKeyIdOf((await q(`select secret from "ApiKey" where id = $1`, [apiKeyId])).rows[0].secret) === getSecretKeyring().current, "values now carry the current key id");
      await verifyAll("v2");
      const v2Again = await rewrapSecrets({ tenantId, dryRun: true, pauseMs: 0 });
      check(v2Again.totals.rewrapped === 0 && v2Again.entries.every((entry) => !entry.values.v1 && !entry.values.plain), "a second dry run finds zero v1 and zero plain values");
    } finally {
      if (previousFormat === undefined) delete process.env.SECRET_WRITE_FORMAT; else process.env.SECRET_WRITE_FORMAT = previousFormat;
    }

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
