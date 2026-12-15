// Generated PostgreSQL fixture only. No provider, browser, running server or ordinary database.
// G5 (docs/communications-phase-0/G5_CREDENTIAL_CONTRACT.md §4.4): stored-secret keyring, v2 envelope
// format with AAD, the rewrap job and the secret access log, against the real schema and the real
// readers, in both runtime modes (legacy owner pool and ENFORCE_TENANT_RLS=true with the restricted
// role). Every key is generated here; plaintext markers are random and never printed.
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import type { Client } from "pg";
import { runWithTenantContext } from "../../src/lib/db/tenant-context";
import { withRestrictedTenantTransaction, withTransaction } from "../../src/lib/db/transaction";
import { encryptSecretWith, readStoredSecret, sealedKeyIdOf, sealSecret, type SecretContext } from "../../src/lib/server/secret-encryption";
import { explicitSecretKeyring, setSecretKeyringForProcess, type SecretKeyring } from "../../src/lib/server/secret-keyring";
import { credentialRef, type SecretPurpose } from "../../src/lib/server/secret-locations";
import { flushSecretAccess, recordCredentialChange, recordSecretReveal, resetSecretAccessBuffer } from "../../src/lib/server/secret-access";
import { ensureSecretKeyChecks, replaceKeyCheckRow } from "../../src/lib/server/secret-key-check";
import { rewrapSecrets, type RewrapReport } from "../../src/lib/server/secret-rewrap";
import { withOpenProviderSecrets, recordProviderWebhookForConfig } from "../../src/lib/server/communications";
import { verifyInboundWebhookRequest } from "../../src/lib/server/inbound-webhooks";
import { verifyTelephonyWebhookRequest } from "../../src/lib/server/telephony-webhook";
import { authenticateMarketplaceAppRequest } from "../../src/lib/server/marketplace-inbound";
import { appSignatureHeaders, APP_SIGNING_COLUMNS } from "../../src/lib/server/app-signing";
import { authenticateApiKeyRequest } from "../../src/lib/repositories/api-keys-postgres";
import { verifyMfaLoginCode } from "../../src/lib/server/mfa";
import { hotpWithRawKey } from "../../src/lib/server/totp";
import { plivoCredentials } from "../../src/lib/server/plivo";
import { providerKey } from "../../src/lib/server/voice-providers";

type Subject = { id: string; tenantId: string };
type Input = { target: Client; runtimeRole: string; a: Subject; b: Subject };
type Form = "plain" | "v1" | "k0" | "k1";
const FORMS: Form[] = ["plain", "v1", "k0", "k1"];

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32Decode(input: string) {
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const char of input.replace(/=+$/, "").toUpperCase()) {
    value = (value << 5) | BASE32.indexOf(char);
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
const totpNow = (seed: string) => hotpWithRawKey(base32Decode(seed), Math.floor(Date.now() / 30_000));
const randomSeed = () => Array.from(randomBytes(16), byte => BASE32[byte % 32]).join("");
const hmac = (secret: string, payload: string) => createHmac("sha256", secret).update(payload).digest("hex");

export async function checkSecretKeyring({ target, runtimeRole, a, b }: Input) {
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  assert.match((await target.query("select current_database() db")).rows[0].db, /^comm_p0_check_[a-f0-9]+$/);
  const flags = { rls: process.env.ENFORCE_TENANT_RLS, format: process.env.SECRET_WRITE_FORMAT };
  const one = async (sql: string, args: unknown[] = []) => (await target.query(sql, args)).rows[0];
  const marker = `G5MARK${randomBytes(8).toString("hex")}`;
  const k0 = randomBytes(32), k1 = randomBytes(32);
  // legacyV1 is the old env master key text: the v1 values other fixture checks stored use it.
  const legacy = process.env.MARKETPLACE_SECRET_ENCRYPTION_KEY || process.env.JWT_SECRET || "";
  assert.ok(legacy.length >= 32, "the fixture needs the development master key (JWT_SECRET) for its v1 data");
  const ring = explicitSecretKeyring({ current: "k1", keys: { k0, k1 }, legacyV1: legacy });
  const ringK0: SecretKeyring = { ...ring, current: "k0" };
  const ringK9: SecretKeyring = explicitSecretKeyring({ current: "k9", keys: { k9: randomBytes(32) }, legacyV1: legacy });
  const seal = (plain: string, ctx: SecretContext, form: Form | "k9") =>
    form === "plain" ? plain : encryptSecretWith(plain, ctx, form === "k0" ? ringK0 : form === "k9" ? ringK9 : ring, form === "v1" ? "v1" : "v2");
  const ctxOf = (purpose: SecretPurpose, tenantId: string | null, rowId?: string): SecretContext => ({ purpose, tenantId, ref: credentialRef(purpose, rowId) });
  const plainOf = (tag: string) => `${marker}-${tag}`;
  const tenants = [a, b];
  const created = { users: [] as string[], roles: [] as string[], features: [] as string[], apps: [] as string[], providers: [] as string[] };
  const savedSingletons: Array<{ table: string; rows: unknown[] }> = [];
  const empty = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId: null, userId: null, roleId: null, requestId: "G5-probe" }, work);
  const scoped = <T>(subject: Subject, work: () => Promise<T>) => runWithTenantContext({ tenantId: subject.tenantId, userId: subject.id, roleId: null, requestId: "G5-probe" }, work);
  const failures: string[] = [];
  const expectReport = (label: string, condition: boolean) => { if (!condition) failures.push(label); };

  // Per-tenant seed bookkeeping: what each reader must return.
  type Seed = {
    tenant: Subject;
    tag: string;
    apiKeys: Array<{ id: string; secret: string; previous: string }>;
    providers: Array<{ id: string; password: string; token: string }>;
    integrations: string[];
    subscriptions: string[];
    apps: Array<{ appId: string; rowId: string; secret: string; signing: string; previousSigning: string }>;
    inbound: { id: string; current: string; previous: string };
    telephony: { id: string; current: string; previous: string; plivo: string; connector: string };
    voice: Record<string, string>;
    users: Array<{ id: string; seed: string }>;
  };

  const ownRoleId = async (subject: Subject) => (await one('select "roleId" from "User" where id=$1', [subject.id])).roleId as string;

  async function seedTenant(subject: Subject, tag: string): Promise<Seed> {
    const t = subject.tenantId;
    const seed: Seed = { tenant: subject, tag, apiKeys: [], providers: [], integrations: [], subscriptions: [], apps: [], inbound: null!, telephony: null!, voice: {}, users: [] };
    for (const [index, form] of FORMS.entries()) {
      const id = randomUUID(), secret = plainOf(`${tag}-api-${form}`), previous = plainOf(`${tag}-api-prev-${form}`);
      const ctx = ctxOf("api_key.secret", t, id);
      await target.query(`insert into "ApiKey" (id,"tenantId",name,secret,"previousSecret","previousSecretExpiresAt",permissions,"createdBy","updatedAt")
        values ($1,$2,$3,$4,$5,now()+interval '1 hour','{"leads":"full"}',$6,now())`, [id, t, `G5 ${tag} ${form} ${id}`, seal(secret, ctx, form), seal(previous, ctx, FORMS[(index + 1) % 4]), subject.id]);
      seed.apiKeys.push({ id, secret, previous });

      const providerId = randomUUID(), password = plainOf(`${tag}-smtp-${form}`), token = randomBytes(32).toString("hex");
      created.providers.push(providerId);
      const bag = { username: "u", password };
      await target.query(`insert into "CommunicationProviderConfig" (id,"tenantId",channel,"providerType",name,"secretConfig","webhookToken")
        values ($1,$2,'EMAIL','SMTP',$3,$4,$5)`, [providerId, t, `G5 ${tag} ${form} ${providerId}`,
        form === "plain" ? bag : { __enc: seal(JSON.stringify(bag), ctxOf("comm_provider.secret_config", t, providerId), form) },
        seal(token, ctxOf("comm_provider.webhook_token", t, providerId), form)]);
      seed.providers.push({ id: providerId, password, token });

      const integrationId = randomUUID(), bearer = plainOf(`${tag}-erp-${form}`);
      await target.query(`insert into "ExternalIntegration" (id,"tenantId",name,"endpointUrl","authType","secretConfig") values ($1,$2,$3,'https://erp.invalid','BEARER',$4)`,
        [integrationId, t, `G5 ${tag} ${form} ${integrationId}`, form === "plain" ? { bearerToken: bearer } : { __enc: seal(JSON.stringify({ bearerToken: bearer }), ctxOf("external_integration.secret_config", t, integrationId), form) }]);
      seed.integrations.push(integrationId);

      const subscriptionId = randomUUID();
      await target.query(`insert into "WebhookSubscription" (id,"tenantId",url,events,secret,"isActive","rateLimitPerMinute","updatedAt") values ($1,$2,'https://hooks.invalid/in','["LEAD_CREATED"]'::jsonb,$3,true,60,now())`,
        [subscriptionId, t, seal(plainOf(`${tag}-whsec-${form}`), ctxOf("webhook_subscription.secret", t, subscriptionId), form)]);
      seed.subscriptions.push(subscriptionId);

      const appId = randomUUID(), rowId = randomUUID();
      created.apps.push(appId);
      await target.query(`insert into "MarketplaceApp" (id,"tenantId",name,"ownerId","updatedAt") values ($1,$2,$3,$4,now())`, [appId, t, `G5 ${tag} ${form} ${appId}`, subject.id]);
      const app = { appId, rowId, secret: plainOf(`${tag}-app-${form}`), signing: plainOf(`${tag}-sign-${form}`), previousSigning: plainOf(`${tag}-sign-prev-${form}`) };
      await target.query(`insert into "TenantAppSecret" (id,"tenantId","appId",secret,"signingSecret","previousSigningSecret","previousSigningSecretExpiresAt") values ($1,$2,$3,$4,$5,$6,now()+interval '1 hour')`,
        [rowId, t, appId, seal(app.secret, ctxOf("marketplace.app_secret", t, rowId), form), seal(app.signing, ctxOf("marketplace.signing_secret", t, rowId), form),
          seal(app.previousSigning, ctxOf("marketplace.signing_secret", t, rowId), FORMS[(index + 2) % 4])]);
      seed.apps.push(app);

      const userId = randomUUID(), totp = randomSeed();
      created.users.push(userId);
      await target.query(`insert into "User" (id,"tenantId",email,name,password,"roleId","mfaEnabled","mfaSecret","updatedAt") values ($1,$2,$3,'G5 seed','not-a-login-password',$4,true,$5,now())`,
        [userId, t, `${userId}@test.invalid`, await ownRoleId(subject), seal(totp, ctxOf("user.mfa_secret", t, userId), form)]);
      seed.users.push({ id: userId, seed: totp });
    }
    // Singleton rows: one per workspace, every form across their fields.
    const inboundId = randomUUID();
    const inbound = { id: inboundId, current: plainOf(`${tag}-inbound`), previous: plainOf(`${tag}-inbound-prev`) };
    const inCtx = ctxOf("inbound_webhook.secret", t, inboundId);
    await target.query(`insert into "IntegrationSetting" (id,"tenantId",type,config,"isActive") values ($1,$2,'INBOUND_WEBHOOK',$3,true)`,
      [inboundId, t, { currentSecret: seal(inbound.current, inCtx, "k0"), previousSecret: seal(inbound.previous, inCtx, "plain"), previousSecretExpiresAt: new Date(Date.now() + 3_600_000).toISOString() }]);
    seed.inbound = inbound;
    const telId = randomUUID();
    const tel = { id: telId, current: plainOf(`${tag}-tel`), previous: plainOf(`${tag}-tel-prev`), plivo: plainOf(`${tag}-plivo`), connector: plainOf(`${tag}-connector`) };
    const head = (field: "click_to_call_header" | "disposition_header") => ctxOf(`telephony.${field}` as SecretPurpose, t, telId);
    await target.query(`insert into "IntegrationSetting" (id,"tenantId",type,config,"isActive") values ($1,$2,'TELEPHONY',$3,true)`, [telId, t, {
      provider: "plivo", plivoAuthId: "MAG5", webhookSecret: seal(tel.current, ctxOf("telephony.webhook_secret", t, telId), "v1"),
      previousWebhookSecret: seal(tel.previous, ctxOf("telephony.webhook_secret", t, telId), "k1"), previousWebhookSecretExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      plivoAuthTokenEncrypted: seal(tel.plivo, ctxOf("telephony.plivo_auth_token", t, telId), "k0"),
      connectorApiKeyEncrypted: seal(tel.connector, ctxOf("telephony.connector_api_key", t, telId), "plain"),
      clickToCallHeaders: FORMS.map(form => ({ key: `X-${form}`, value: seal(plainOf(`${tag}-ctc-${form}`), head("click_to_call_header"), form) })),
      callDispositionHeaders: FORMS.map(form => ({ key: `X-${form}`, value: seal(plainOf(`${tag}-disp-${form}`), head("disposition_header"), form) })),
    }]);
    seed.telephony = tel;
    const voiceCtx = ctxOf("voice_provider.key", t, t);
    seed.voice = { groq: plainOf(`${tag}-groq`), claude: plainOf(`${tag}-claude`), google: plainOf(`${tag}-google`), azure: plainOf(`${tag}-azure`) };
    await target.query(`insert into "VoiceProviderSettings" ("tenantId",config) values ($1,$2)`, [t, {
      groqKey: seal(seed.voice.groq, voiceCtx, "plain"), claudeKey: seal(seed.voice.claude, voiceCtx, "v1"), googleKey: seal(seed.voice.google, voiceCtx, "k0"), azureKey: seal(seed.voice.azure, voiceCtx, "k1"),
    }]);
    const aiCtx = ctxOf("ai_provider.secret_config", t, t);
    await target.query(`insert into "AiProviderSettings" ("tenantId","secretConfig") values ($1,$2)`, [t,
      Object.fromEntries(FORMS.map(form => [`key_${form}`, seal(plainOf(`${tag}-ai-${form}`), aiCtx, form)]))]);
    return seed;
  }

  async function clearTenantSeeds() {
    const ids = tenants.map(subject => subject.tenantId);
    await target.query(`delete from "ApiKey" where "tenantId"=any($1) and name like 'G5 %'`, [ids]);
    await target.query(`delete from "CommunicationDeliveryEvent" where "tenantId"=any($1) and "providerConfigId" = any($2)`, [ids, created.providers]).catch(() => undefined);
    await target.query(`delete from "CommunicationProviderConfig" where "tenantId"=any($1) and name like 'G5 %'`, [ids]);
    await target.query(`delete from "ExternalIntegration" where "tenantId"=any($1) and name like 'G5 %'`, [ids]);
    await target.query(`delete from "WebhookSubscription" where "tenantId"=any($1) and url='https://hooks.invalid/in'`, [ids]);
    await target.query(`delete from "TenantAppSecret" where "appId"=any($1)`, [created.apps]);
    await target.query(`delete from "MarketplaceApp" where id=any($1)`, [created.apps]);
    await target.query(`delete from "IntegrationSetting" where "tenantId"=any($1) and type in ('INBOUND_WEBHOOK','TELEPHONY')`, [ids]);
    await target.query(`delete from "VoiceProviderSettings" where "tenantId"=any($1)`, [ids]);
    await target.query(`delete from "AiProviderSettings" where "tenantId"=any($1)`, [ids]);
    await target.query(`delete from "User" where id=any($1) and "tenantId"=any($2)`, [created.users, ids]).catch(() => undefined);
  }

  // The real readers return the original values, in the current runtime mode.
  async function readersReturnOriginals(seed: Seed, label: string) {
    const t = seed.tenant.tenantId;
    for (const provider of seed.providers) {
      const row = await one(`select id,"secretConfig" from "CommunicationProviderConfig" where id=$1`, [provider.id]);
      assert.equal(withOpenProviderSecrets(row, t)?.secretConfig.password, provider.password, `${label}: provider send open`);
      const hook = await empty(() => recordProviderWebhookForConfig({ providerConfigId: provider.id, token: provider.token, payload: { status: "delivered" } }));
      assert.equal(hook.ok, true, `${label}: provider webhook token`);
    }
    const ts = String(Math.floor(Date.now() / 1000));
    for (const secret of [seed.inbound.current, seed.inbound.previous]) {
      assert.equal((await empty(() => verifyInboundWebhookRequest(t, "{}", { signature: hmac(secret, `${ts}.{}`), timestamp: ts }))).ok, true, `${label}: inbound verifier`);
    }
    for (const secret of [seed.telephony.current, seed.telephony.previous]) {
      assert.equal((await scoped(seed.tenant, () => verifyTelephonyWebhookRequest(t, "{}", { signature: hmac(secret, `${ts}.{}`), timestamp: ts }))).ok, true, `${label}: telephony verifier`);
    }
    for (const app of seed.apps) {
      const reason = await empty(() => authenticateMarketplaceAppRequest(new Request("http://localhost/api/v1/apps/leads", { headers: { authorization: `Bearer ${app.appId}.${app.secret}` } })))
        .then(() => "OK", (error: { reason?: string }) => error.reason ?? "ERROR");
      assert.notEqual(reason, "INVALID_SECRET", `${label}: marketplace app secret`);
      const signingRow = await one(`select ${APP_SIGNING_COLUMNS} from "TenantAppSecret" where id=$1`, [app.rowId]);
      const headers = appSignatureHeaders(signingRow, t, "1700000000", "{}");
      assert.equal(headers["x-app-signature"], hmac(app.signing, "1700000000.{}"), `${label}: marketplace signing`);
      assert.equal(headers["x-app-signature-previous"], hmac(app.previousSigning, "1700000000.{}"), `${label}: marketplace previous signing`);
    }
    const ctx = { method: "GET", path: "/api/v1/leads", rawBody: "" };
    for (const key of seed.apiKeys) {
      for (const secret of [key.secret, key.previous]) {
        const auth = await empty(() => authenticateApiKeyRequest(new Request(`http://localhost${ctx.path}`, { headers: { authorization: `Bearer ${key.id}.${secret}` } }), ctx));
        assert.equal(auth.tenantId, t, `${label}: API key auth`);
      }
    }
    await target.query(`update "User" set "mfaLastTotpStep"=null where id=any($1)`, [seed.users.map(user => user.id)]);
    for (const user of seed.users) {
      assert.equal((await empty(() => verifyMfaLoginCode({ id: user.id, tenantId: t }, totpNow(user.seed)))).valid, true, `${label}: TOTP verify`);
    }
    const tel = await one(`select config from "IntegrationSetting" where id=$1`, [seed.telephony.id]);
    assert.equal(plivoCredentials(tel.config, t).authToken, seed.telephony.plivo, `${label}: Plivo token`);
    for (const [provider, value] of Object.entries(seed.voice)) {
      assert.equal(await scoped(seed.tenant, () => providerKey(t, provider as "groq")), value, `${label}: voice key ${provider}`);
    }
    // AI keys, the connector key and webhook subscription secrets have no reader that runs without
    // a provider call; they are opened with the registry context their modules use.
    const ai = (await one(`select "secretConfig" from "AiProviderSettings" where "tenantId"=$1`, [t])).secretConfig;
    for (const form of FORMS) assert.equal(readStoredSecret(ai[`key_${form}`], ctxOf("ai_provider.secret_config", t)), plainOf(`${seed.tag}-ai-${form}`), `${label}: AI key ${form}`);
    for (const [index, id] of seed.subscriptions.entries()) {
      if (index === 3 && label.includes("(b)") && !label.includes("before")) continue; // tampered on purpose below
      const stored = (await one(`select secret from "WebhookSubscription" where id=$1`, [id])).secret;
      assert.equal(readStoredSecret(stored, ctxOf("webhook_subscription.secret", t, id)), plainOf(`${seed.tag}-whsec-${FORMS[index]}`), `${label}: webhook subscription secret`);
    }
    assert.equal(readStoredSecret(tel.config.connectorApiKeyEncrypted, ctxOf("telephony.connector_api_key", t)), seed.telephony.connector, `${label}: connector key`);
  }

  const valuesOf = (report: RewrapReport) => Object.fromEntries(report.entries.map(entry => [entry.purpose, entry.values]));
  const assertAllCurrent = (report: RewrapReport, label: string, exceptIds: string[] = []) => {
    for (const entry of report.entries) {
      for (const state of Object.keys(entry.values)) {
        if (state === "k1") continue;
        const failedHere = entry.failed.filter(failure => exceptIds.includes(failure.id)).length;
        assert.ok(failedHere >= entry.values[state], `${label}: ${entry.purpose} still has ${entry.values[state]} ${state} value(s)`);
      }
    }
  };

  const ids = tenants.map(subject => subject.tenantId);
  try {
    // Fixture grants for the restricted runtime role (the harness grants SecretAccess select/insert).
    await target.query(`grant select, update on "ApiKey", "IntegrationSetting", "User" to "${runtimeRole}";
      grant select on "TenantFeature","Role","Team","TeamMember","TenantModuleEntitlement","PlatformModule","VoiceProviderSettings","AiProviderSettings","Tenant","CommunicationOutbox" to "${runtimeRole}";
      grant select, insert on "CommunicationDeliveryEvent" to "${runtimeRole}"`);
    for (const table of ["VoiceProviderSettings", "AiProviderSettings"]) {
      savedSingletons.push({ table, rows: (await target.query(`select * from "${table}" where "tenantId"=any($1)`, [ids])).rows });
    }
    savedSingletons.push({ table: "IntegrationSetting", rows: (await target.query(`select * from "IntegrationSetting" where "tenantId"=any($1) and type in ('INBOUND_WEBHOOK','TELEPHONY')`, [ids])).rows });
    await clearTenantSeeds();
    for (const subject of tenants) {
      await target.query(`update "Tenant" set status='ACTIVE' where id=$1`, [subject.tenantId]);
      if ((await target.query(`select 1 from "TenantFeature" where "tenantId"=$1`, [subject.tenantId])).rowCount) {
        await target.query(`update "TenantFeature" set "apiAccessEnabled"=true where "tenantId"=$1`, [subject.tenantId]);
      } else {
        const id = randomUUID(); created.features.push(id);
        await target.query(`insert into "TenantFeature" (id,"tenantId","apiAccessEnabled","updatedAt") values ($1,$2,true,now())`, [id, subject.tenantId]);
      }
    }
    setSecretKeyringForProcess(ring);
    process.env.SECRET_WRITE_FORMAT = "v2";
    resetSecretAccessBuffer();

    // 0. Key-check canary: created per key id, verified, and a wrong keyring fails it.
    await target.query(`delete from "SecretKeyCheck"`);
    // Stored v1 data (written before the keyring) for the legacy key to be proven against.
    const v1Seed = randomUUID();
    await target.query(`insert into "ApiKey" (id,"tenantId",name,secret,permissions,"createdBy","updatedAt") values ($1,$2,$3,$4,'{}',$5,now())`,
      [v1Seed, a.tenantId, `G5 v1 seed ${v1Seed}`, seal(plainOf("v1-seed"), ctxOf("api_key.secret", a.tenantId, v1Seed), "v1"), a.id]);
    // Review item 2: a mistyped legacyV1 is refused while stored v1 data exists, and never locked in.
    const mistyped = await ensureSecretKeyChecks({ keyring: explicitSecretKeyring({ current: "k1", keys: { k0, k1 }, legacyV1: `${legacy}x` }) });
    assert.deepEqual(mistyped.failed, [{ keyId: "legacyv1", code: "SECRET_LEGACY_KEY_MISMATCH" }], "a legacyV1 that opens no stored v1 value is refused");
    assert.equal((await one(`select count(*)::int n from "SecretKeyCheck" where "keyId"='legacyv1'`)).n, 0, "the wrong legacy key is never locked in");
    await target.query(`delete from "SecretKeyCheck"`);
    const canary = await ensureSecretKeyChecks({ keyring: ring });
    assert.deepEqual(canary.created.sort(), ["k0", "k1", "legacyv1"]);
    assert.deepEqual(canary.failed, []);
    assert.equal(canary.legacy, "created", "the legacy row is created after a stored v1 value opened");
    // A fresh keyring (new key id) against this database is foreign: refused, nothing created.
    const foreign = await ensureSecretKeyChecks({ keyring: explicitSecretKeyring({ current: "knew", keys: { knew: randomBytes(32) }, legacyV1: legacy }) });
    assert.ok(foreign.failed.some(item => item.keyId === "knew" && item.code === "SECRET_KEYRING_FOREIGN"), "a foreign keyring is refused");
    assert.equal((await one(`select count(*)::int n from "SecretKeyCheck" where "keyId"='knew'`)).n, 0, "nothing is created under a foreign keyring");
    // Review item 6: once v2 keys are in use, the rewrap refuses to run toward v1.
    process.env.SECRET_WRITE_FORMAT = "v1";
    await assert.rejects(rewrapSecrets({ dryRun: true, pauseMs: 0, audit: false }), /SECRET_REWRAP_FORMAT_DOWNGRADE/);
    process.env.SECRET_WRITE_FORMAT = "v2";
    const wrong = await ensureSecretKeyChecks({ keyring: explicitSecretKeyring({ current: "k1", keys: { k0, k1: randomBytes(32) }, legacyV1: legacy }), create: false });
    assert.deepEqual(wrong.failed.map(item => item.keyId), ["k1"], "the wrong keyring fails the start-up canary");
    await assert.rejects(target.query(`update "SecretKeyCheck" set ciphertext=ciphertext`), /SECRET_KEY_CHECK_IMMUTABLE/);

    // Platform admin with no workspace: its TOTP seed is platform scope.
    const platformRole = randomUUID(); created.roles.push(platformRole);
    await target.query(`insert into "Role" (id,name,permissions,"updatedAt") values ($1,'Generated G5 platform','{}',now())`, [platformRole]);
    const platformUsers: Array<{ id: string; seed: string; form: Form }> = [];
    for (const form of FORMS) {
      const id = randomUUID(), seedText = randomSeed();
      created.users.push(id);
      await target.query(`insert into "User" (id,email,name,password,"roleId","mfaEnabled","mfaSecret","updatedAt") values ($1,$2,'Generated G5 platform','not-a-login-password',$3,true,$4,now())`,
        [id, `${id}@test.invalid`, platformRole, seal(seedText, ctxOf("user.mfa_secret", null, id), form)]);
      platformUsers.push({ id, seed: seedText, form });
    }
    for (const user of platformUsers) {
      assert.equal((await empty(() => verifyMfaLoginCode({ id: user.id, tenantId: null }, totpNow(user.seed)))).valid, true, `platform TOTP (${user.form})`);
    }

    for (const enforcement of ["false", "true"]) {
      process.env.ENFORCE_TENANT_RLS = enforcement;
      const mode = enforcement === "true" ? "restricted" : "legacy";
      await clearTenantSeeds();
      const seedA = await seedTenant(a, `${mode}-a`);
      const seedB = await seedTenant(b, `${mode}-b`);

      // 1. Real readers on mixed plain / v1 / v2:k0 / v2:k1 values.
      await readersReturnOriginals(seedA, `${mode} before rewrap (a)`);
      await readersReturnOriginals(seedB, `${mode} before rewrap (b)`);

      // 2. Negative: a ciphertext copied by SQL into another workspace's row fails closed.
      const stolen = (await one(`select secret from "ApiKey" where id=$1`, [seedA.apiKeys[3].id])).secret as string;
      assert.equal(sealedKeyIdOf(stolen), "k1");
      await target.query(`update "ApiKey" set secret=$1, "previousSecret"=null where id=$2`, [stolen, seedB.apiKeys[3].id]);
      const ctx = { method: "GET", path: "/api/v1/leads", rawBody: "" };
      const copied = await empty(() => authenticateApiKeyRequest(new Request(`http://localhost${ctx.path}`, { headers: { authorization: `Bearer ${seedB.apiKeys[3].id}.${seedA.apiKeys[3].secret}` } }), ctx))
        .then(() => "AUTHENTICATED", (error: { reason?: string }) => error.reason ?? "ERROR");
      assert.equal(copied, "INVALID_SECRET", `${mode}: a ciphertext copied into another workspace must not authenticate`);
      // A tampered value and a value under a key no longer in the keyring.
      const tamperedRow = seedB.subscriptions[3];
      const tamperedBefore = (await one(`select secret from "WebhookSubscription" where id=$1`, [tamperedRow])).secret as string;
      const parts = tamperedBefore.split(":");
      const data = Buffer.from(parts[5], "base64"); data[0] ^= 1; parts[5] = data.toString("base64");
      const tampered = parts.join(":");
      await target.query(`update "WebhookSubscription" set secret=$1 where id=$2`, [tampered, tamperedRow]);
      const retiredRow = seedB.integrations[3];
      const retired = { __enc: seal(JSON.stringify({ bearerToken: "x" }), ctxOf("external_integration.secret_config", b.tenantId, retiredRow), "k9") };
      await target.query(`update "ExternalIntegration" set "secretConfig"=$1 where id=$2`, [retired, retiredRow]);
      assert.throws(() => readStoredSecret(tampered, ctxOf("webhook_subscription.secret", b.tenantId)), /SECRET_DECRYPT_FAILED/);
      // Review M1: a malformed sealed value is unreadable, never re-sealed as plain text.
      const malformedRow = seedB.subscriptions[2];
      const malformed = "v2:K1:not:a:real:value";
      await target.query(`update "WebhookSubscription" set secret=$1 where id=$2`, [malformed, malformedRow]);
      assert.throws(() => readStoredSecret(malformed, ctxOf("webhook_subscription.secret", b.tenantId)), /SECRET_DECRYPT_FAILED/);
      // Review item 1: a ciphertext pasted into another workspace's field is sealed literally, never passed through.
      const pasted = sealSecret(stolen, ctxOf("telephony.connector_api_key", b.tenantId));
      assert.notEqual(pasted, stolen);
      assert.equal(readStoredSecret(pasted, ctxOf("telephony.connector_api_key", b.tenantId)), stolen, `${mode}: a pasted ciphertext opens to itself, not to the other workspace's secret`);

      // 3. Rewrap, workspace a only: dry run counts, real run, second run changes nothing.
      const dry = await rewrapSecrets({ tenantId: a.tenantId, dryRun: true, pauseMs: 0 });
      const values = valuesOf(dry);
      for (const purpose of ["api_key.secret", "comm_provider.secret_config", "comm_provider.webhook_token", "external_integration.secret_config", "webhook_subscription.secret",
        "marketplace.app_secret", "marketplace.signing_secret", "user.mfa_secret", "telephony.click_to_call_header", "telephony.disposition_header", "ai_provider.secret_config", "voice_provider.key"]) {
        for (const state of ["plain", "v1", "k0", "k1"]) assert.ok((values[purpose]?.[state] ?? 0) >= 1, `${mode}: dry run sees ${state} for ${purpose}`);
      }
      assert.equal(dry.totals.failed, 0, `${mode}: workspace a has no unreadable rows`);
      assert.equal(dry.totals.rowsUpdated, 0);
      assert.equal((await one(`select secret from "ApiKey" where id=$1`, [seedA.apiKeys[0].id])).secret, seedA.apiKeys[0].secret, `${mode}: dry run writes nothing`);
      const real = await rewrapSecrets({ tenantId: a.tenantId, pauseMs: 0 });
      assert.equal(real.totals.rewrapped, dry.totals.rewrapped, `${mode}: the real run rewraps what the dry run counted`);
      const again = await rewrapSecrets({ tenantId: a.tenantId, dryRun: true, pauseMs: 0 });
      assert.equal(again.totals.rewrapped, 0, `${mode}: a second run changes nothing`);
      assertAllCurrent(again, `${mode} after rewrap (a)`);
      await readersReturnOriginals(seedA, `${mode} after rewrap (a)`);
      // --tenant scope: workspace b is untouched.
      assert.equal((await one(`select secret from "ApiKey" where id=$1`, [seedB.apiKeys[0].id])).secret, seedB.apiKeys[0].secret, `${mode}: --tenant leaves other workspaces alone`);

      // 4. Race: an admin save between the rewrap's read and its compare-and-swap keeps the admin's value.
      const raceRow = seedB.apiKeys[1].id;
      let raced = false;
      const runB = await rewrapSecrets({
        tenantId: b.tenantId, pauseMs: 0,
        beforeUpdate: async (purpose, rowId) => {
          if (purpose !== "api_key.secret" || rowId !== raceRow || raced) return;
          raced = true;
          await scoped(b, () => withRestrictedTenantTransaction(b, tx => tx.query(`update "ApiKey" set secret=$1, "previousSecret"=null where id=$2`, [sealSecret("admin-saved-value", ctxOf("api_key.secret", b.tenantId, raceRow)), raceRow])));
        },
      });
      assert.ok(raced && runB.entries.find(entry => entry.purpose === "api_key.secret")!.raced >= 1, `${mode}: the race was exercised`);
      const raceValue = (await one(`select secret from "ApiKey" where id=$1`, [raceRow])).secret as string;
      assert.equal(readStoredSecret(raceValue, ctxOf("api_key.secret", b.tenantId)), "admin-saved-value", `${mode}: the admin's value wins the race`);
      assert.equal(sealedKeyIdOf(raceValue), "k1", `${mode}: the admin's value is under the current key`);
      // Unreadable rows are reported with ids and never overwritten.
      const failedIds = runB.entries.flatMap(entry => entry.failed.map(failure => `${failure.id}:${failure.code}`));
      assert.ok(failedIds.includes(`${tamperedRow}:SECRET_DECRYPT_FAILED`), `${mode}: the tampered row is reported`);
      assert.ok(failedIds.includes(`${retiredRow}:SECRET_KEY_RETIRED`), `${mode}: the retired-key row is reported`);
      assert.ok(failedIds.includes(`${malformedRow}:SECRET_DECRYPT_FAILED`), `${mode}: the malformed row is reported`);
      assert.equal((await one(`select secret from "WebhookSubscription" where id=$1`, [malformedRow])).secret, malformed, `${mode}: the malformed row is not overwritten`);
      assert.equal((await one(`select secret from "WebhookSubscription" where id=$1`, [tamperedRow])).secret, tampered, `${mode}: the tampered row is not overwritten`);
      assert.deepEqual((await one(`select "secretConfig" from "ExternalIntegration" where id=$1`, [retiredRow])).secretConfig, retired, `${mode}: the retired-key row is not overwritten`);
      const againB = await rewrapSecrets({ tenantId: b.tenantId, dryRun: true, pauseMs: 0 });
      assert.equal(againB.totals.rewrapped, 0);
      assertAllCurrent(againB, `${mode} after rewrap (b)`, [tamperedRow, retiredRow, malformedRow, seedB.apiKeys[3].id]);
      // Canary recovery: a key proven by stored data may have its canary row rewritten; another key may not.
      await replaceKeyCheckRow("k1", { client: target, keyring: ring });
      await assert.rejects(replaceKeyCheckRow("k1", { client: target, keyring: explicitSecretKeyring({ current: "k1", keys: { k0, k1: randomBytes(32) }, legacyV1: legacy }) }), /SECRET_KEY_NOT_PROVEN/);
      await replaceKeyCheckRow("legacyv1", { client: target, keyring: ring });
      assert.deepEqual((await ensureSecretKeyChecks({ keyring: ring, create: false })).failed, [], "the replaced canary rows verify");

      // 5. Access log: the copied ciphertext's failure is one row plus a platform alert intent; uses are counted.
      await flushSecretAccess();
      const failure = await one(`select count(*)::int n from "SecretAccess" where action='DECRYPT_FAILED' and "tenantId"=$1 and "credentialRef"=$2 and "errorCode"='SECRET_DECRYPT_FAILED'`, [b.tenantId, credentialRef("api_key.secret", seedB.apiKeys[3].id)]);
      assert.ok(failure.n >= 1, `${mode}: DECRYPT_FAILED row for the copied ciphertext`);
      const alert = await one(`select count(*)::int n from "DomainEventOutbox" where "tenantId"=$1 and "eventType"='crm.platform_admin_notification.requested' and payload->>'kind'='SECRET_DECRYPT_FAILED' and payload->'data'->>'purpose'='api_key.secret'`, [b.tenantId]);
      assert.ok(alert.n >= 1, `${mode}: platform alert intent for the failure`);
      const uses = await one(`select coalesce(sum(count),0)::int n from "SecretAccess" where action='DECRYPT_USE' and "tenantId"=$1 and purpose='api_key.secret'`, [a.tenantId]);
      assert.ok(uses.n >= 8, `${mode}: hourly use counts were flushed`);
      resetSecretAccessBuffer();

      // 6. REVEAL (inside a restricted workspace transaction in restricted mode) and CREDENTIAL_CHANGED.
      const actor = { id: a.id, tenantId: a.tenantId };
      if (mode === "restricted") {
        await scoped(a, () => withRestrictedTenantTransaction(a, tx => recordSecretReveal({ actor, purpose: "telephony.webhook_secret", tenantId: a.tenantId, rowId: seedA.telephony.id, field: "webhookSecret", reason: "reveal" }, tx)));
        // The restricted role may not write another workspace's reveal.
        await assert.rejects(scoped(a, () => withRestrictedTenantTransaction(a, tx => recordSecretReveal({ actor, purpose: "telephony.webhook_secret", tenantId: b.tenantId, rowId: seedB.telephony.id, reason: "reveal", auditLog: false }, tx))), /row-level security|violates/);
      } else {
        // Inside the caller's workspace transaction, as the real callers do (an earlier check leaves
        // pooled owner sessions with another workspace in app.tenant_id on purpose).
        await withTransaction({ id: a.id, tenantId: a.tenantId }, tx => recordSecretReveal({ actor, purpose: "telephony.webhook_secret", tenantId: a.tenantId, rowId: seedA.telephony.id, field: "webhookSecret", reason: "reveal" }, tx));
      }
      await scoped(a, () => withTransaction({ id: a.id, tenantId: a.tenantId }, tx => recordCredentialChange({ actor, purpose: "comm_provider.secret_config", tenantId: a.tenantId, rowId: seedA.providers[0].id, fields: ["password"] }, tx)));
      const ref = credentialRef("telephony.webhook_secret", seedA.telephony.id);
      assert.ok((await one(`select count(*)::int n from "SecretAccess" where action='REVEAL' and "credentialRef"=$1 and "principalId"=$2`, [ref, a.id])).n >= 1, `${mode}: REVEAL access row`);
      assert.ok((await one(`select count(*)::int n from "AuditLog" where action='REVEAL' and "entityId"=$1`, [ref])).n >= 1, `${mode}: REVEAL audit row`);
      assert.ok((await one(`select count(*)::int n from "AuditLog" where action='CREDENTIAL_CHANGED' and "entityId"=$1`, [credentialRef("comm_provider.secret_config", seedA.providers[0].id)])).n >= 1, `${mode}: CREDENTIAL_CHANGED audit row`);
      // Restricted reads see only the current workspace's access rows.
      if (mode === "restricted") {
        const visible = await withRestrictedTenantTransaction(a, tx => tx.query(`select distinct "tenantId" from "SecretAccess"`));
        assert.deepEqual(visible.rows.map(row => row.tenantId), [a.tenantId], "restricted role reads only its workspace's access rows");
        await assert.rejects(withRestrictedTenantTransaction(a, tx => tx.query(`update "SecretAccess" set count=count where "tenantId"=$1`, [a.tenantId])), /permission denied|SECRET_ACCESS_APPEND_ONLY/);
      }
    }

    // 7. Whole-database rewrap (platform scope too), then a dry run: only the planted unreadable rows remain.
    const whole = await rewrapSecrets({ pauseMs: 0 });
    const mfa = whole.entries.find(entry => entry.purpose === "user.mfa_secret")!;
    assert.equal(mfa.failed.length, 0, "every TOTP seed (workspace and platform) opens");
    for (const user of platformUsers) {
      const stored = (await one(`select "mfaSecret" from "User" where id=$1`, [user.id])).mfaSecret as string;
      assert.equal(sealedKeyIdOf(stored), "k1", "platform seeds are rewrapped");
      await target.query(`update "User" set "mfaLastTotpStep"=null where id=$1`, [user.id]);
      assert.equal((await empty(() => verifyMfaLoginCode({ id: user.id, tenantId: null }, totpNow(user.seed)))).valid, true, "platform TOTP after rewrap");
    }
    const final = await rewrapSecrets({ dryRun: true, pauseMs: 0 });
    assert.equal(final.totals.rewrapped, 0, "a final dry run finds nothing left to move");
    for (const entry of final.entries) for (const state of Object.keys(entry.values)) {
      if (state !== "k1") expectReport(`final: ${entry.purpose} has ${entry.values[state]} ${state} value(s) (unreadable: ${entry.failed.length})`, entry.failed.length >= entry.values[state]);
    }
    assert.ok((await one(`select count(*)::int n from "PlatformAuditLog" where action in ('SECRET_REWRAP_STARTED','SECRET_REWRAP_FINISHED') and "actorLabel"='secret-rewrap'`)).n >= 4, "rewrap start/finish platform audit rows");

    // 8. The access log and the audit log hold no plaintext marker and no ciphertext.
    const ciphertext = /v[12]:[A-Za-z0-9]{0,16}:[A-Za-z0-9+/=]{8,}:/;
    for (const table of ["SecretAccess", "AuditLog", "PlatformAuditLog"]) {
      const text = (await target.query(`select t::text as row from "${table}" t`)).rows.map(row => row.row as string);
      assert.ok(!text.some(row => row.includes(marker)), `${table} holds no seeded plaintext`);
      assert.ok(!text.some(row => ciphertext.test(row)), `${table} holds no ciphertext`);
    }

    // 9. Append-only access log, also in replica mode; the app role keeps no UPDATE (runner revoke).
    for (const replica of [false, true]) {
      await target.query("begin");
      try {
        if (replica) await target.query("set local session_replication_role = replica");
        for (const sql of [`update "SecretAccess" set count=count`, `delete from "SecretAccess"`, `truncate "SecretAccess"`]) {
          await target.query("savepoint s");
          await assert.rejects(target.query(sql), /SECRET_ACCESS_APPEND_ONLY/, `${sql} refused${replica ? " in replica mode" : ""}`);
          await target.query("rollback to savepoint s");
        }
      } finally {
        await target.query("rollback");
      }
    }
    const appRoleUpdate = (await one(`select r.rolname from pg_roles r where r.rolname like 'comm_p0_owner_%' and has_table_privilege(r.oid, 'public."SecretAccess"', 'UPDATE')`))?.rolname;
    assert.ok(!appRoleUpdate, "the migration runner revokes UPDATE on SecretAccess from the app role");

    // 10. A dump of the fixture holds no seeded plaintext.
    const url = process.env.DIRECT_DATABASE_URL;
    assert.ok(url && ["127.0.0.1", "localhost"].includes(new URL(url).hostname), "dump target must be the loopback fixture");
    const dump = spawnSync("pg_dump", ["--data-only", "--no-owner", url!], { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
    if (dump.error && (dump.error as NodeJS.ErrnoException).code === "ENOENT") {
      console.log("SKIP: G5 dump check (pg_dump not on PATH)");
    } else {
      assert.equal(dump.status, 0, "pg_dump of the fixture");
      assert.ok(!dump.stdout.includes(marker), "the fixture dump holds no seeded plaintext marker");
    }
    if (failures.length) throw new Error(`G5 secret keyring check: ${failures.join("; ")}`);
    console.log("PASS: G5 keyring, v2 AAD seal/open (pasted ciphertext sealed literally, malformed values unreadable), key-check canary (foreign keyring and mistyped legacyV1 refused, proven replace), no v2-to-v1 rewrap, real readers (provider send/webhook, inbound, telephony, marketplace, API key, TOTP, Plivo, voice), rewrap dry-run/real/idempotent/--tenant/race/unreadable rows, access log (use, failure + alert, reveal, change), append-only, no plaintext or ciphertext in logs or dump, legacy and restricted modes.");
  } finally {
    await target.query("rollback").catch(() => undefined);
    if (flags.rls === undefined) delete process.env.ENFORCE_TENANT_RLS; else process.env.ENFORCE_TENANT_RLS = flags.rls;
    if (flags.format === undefined) delete process.env.SECRET_WRITE_FORMAT; else process.env.SECRET_WRITE_FORMAT = flags.format;
    setSecretKeyringForProcess(null);
    resetSecretAccessBuffer();
    await clearTenantSeeds().catch(() => undefined);
    for (const saved of savedSingletons) {
      for (const row of saved.rows) await target.query(`insert into "${saved.table}" select * from json_populate_record(null::"${saved.table}", $1::json) on conflict do nothing`, [JSON.stringify(row)]).catch(() => undefined);
    }
    await target.query(`delete from "TenantFeature" where id=any($1)`, [created.features]).catch(() => undefined);
    await target.query(`delete from "User" where id=any($1)`, [created.users]).catch(() => undefined);
    await target.query(`delete from "Role" where id=any($1)`, [created.roles]).catch(() => undefined);
    await target.query(`delete from "DomainEventOutbox" where "tenantId"=any($1) and payload->>'kind'='SECRET_DECRYPT_FAILED'`, [ids]).catch(() => undefined);
    await target.query(`delete from "SecretKeyCheck"`).catch(() => undefined);
  }
}
