import { randomUUID, randomBytes, createHash, createHmac, timingSafeEqual } from "crypto";
import { execute, query, queryOne, queryOneAsSystem } from "@/lib/db/query";
import { withKeyAdministrationTransaction, withKeyRotationTransaction, type KeyRotationActor } from "@/lib/server/api-key-rotation-context";
import { parseApiKeySettings } from "@/lib/server/api-key-input";
import { getEffectiveSecurityPolicy } from "@/lib/server/security-policy";
import { createAuditLog } from "@/lib/server/crm";
import { DatabaseError } from "@/lib/db/errors";
import { checkRateLimit, clientIpFromRequest } from "@/lib/server/rate-limit";
import { assertFeatureEnabled, isFeatureEnabledForTenant } from "@/lib/server/entitlements";
import { assertNotImpersonating } from "@/lib/server/sessions";
import { getTenantContext, runWithTenantContext } from "@/lib/db/tenant-context";
import { readStoredSecret, resealStoredSecretOrNull, sealSecret, type SecretContext } from "@/lib/server/secret-encryption";
import { credentialRef } from "@/lib/server/secret-locations";
import { recordSecretReveal } from "@/lib/server/secret-access";

// G5: key secrets are sealed for their workspace (AAD), so a ciphertext copied into another
// workspace's key fails to open instead of authenticating there.
function apiKeySecretContext(tenantId: string, keyId: string): SecretContext {
  return { purpose: "api_key.secret", tenantId, ref: credentialRef("api_key.secret", keyId) };
}

type TenantUser = {
  id: string;
  tenantId: string | null;
  role?: { permissions?: any } | string | null;
  isPlatformAdmin?: boolean;
  isImpersonating?: boolean;
};

type ModulePermissions = Record<string, "full" | Record<string, boolean>>;

type ApiKeyRow = {
  id: string;
  tenantId: string;
  name: string;
  secret: string;
  previousSecret: string | null;
  previousSecretExpiresAt: string | null;
  permissions: ModulePermissions;
  ipAllowlist: string[] | null;
  rateLimitPerMinute: number;
  expiresAt: string | null;
  lastUsedAt: string | null;
  lastUsedIp: string | null;
  isActive: boolean;
  revokedAt: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
  tenantStatus?: string | null;
};

const REPLAY_WINDOW_SECONDS = 5 * 60;
const ROTATION_GRACE_MS = 24 * 60 * 60 * 1000;

const COLUMNS =
  'id, "tenantId", name, secret, "previousSecret", "previousSecretExpiresAt", permissions, "ipAllowlist", "rateLimitPerMinute", "expiresAt", "lastUsedAt", "lastUsedIp", "isActive", "revokedAt", "createdBy", "createdAt", "updatedAt"';

// Excludes secret/previousSecret -- the plaintext value is only ever returned once, at
// creation/rotation time, matching the "shown once" convention this kind of credential needs
// regardless of how it's stored at rest.
function toPublicApiKey(row: ApiKeyRow) {
  const { secret: _secret, previousSecret: _previousSecret, tenantStatus: _tenantStatus, ...rest } = row;
  return rest;
}

export async function listApiKeysForTenant(user: TenantUser) {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  await assertFeatureEnabled(user.tenantId, "apiAccessEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const rows = await query<ApiKeyRow>(
    `select ${COLUMNS} from "ApiKey" where "tenantId" = $1 order by "createdAt" desc`,
    [user.tenantId],
  );
  return rows.map(toPublicApiKey);
}

type ApiKeySettingsBody = { name?: unknown; permissions?: unknown; ipAllowlist?: unknown; rateLimitPerMinute?: unknown; expiresAt?: unknown };

const isUniqueViolation = (error: unknown) => error instanceof DatabaseError && error.code === "23505" || (error as { code?: string } | null)?.code === "23505";

// B15: create/edit/revoke validate input first, then run in the shared key-administration
// transaction (saved admin rechecked after the key lock, active workspace, API Access) and
// commit a redacted real-user audit with the change. The audit never holds a secret.
export async function createApiKeyForTenant(user: TenantUser, input: ApiKeySettingsBody) {
  assertNotImpersonating(user, "create_api_key");
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const settings = parseApiKeySettings(input, "create");
  const id = randomUUID();
  const secret = randomBytes(24).toString("hex");
  try {
    const row = await withKeyAdministrationTransaction(user, null, "create_api_key", async tx => {
      const now = new Date().toISOString();
      const created = await queryOne<ApiKeyRow>(
        `insert into "ApiKey"
          (id, "tenantId", name, secret, permissions, "ipAllowlist", "rateLimitPerMinute", "expiresAt", "isActive", "createdBy", "createdAt", "updatedAt")
         values ($1, $2, $3, $4, $5, $6, $7, $8, true, $9, $10, $10)
         returning ${COLUMNS}`,
        [id, user.tenantId, settings.name, sealSecret(secret, apiKeySecretContext(user.tenantId!, id)), settings.permissions, settings.ipAllowlist, settings.rateLimitPerMinute, settings.expiresAt, user.id, now],
        tx,
      );
      if (!created) throw new Error("API_KEY_INSERT_FAILED");
      await createAuditLog(user, "CREATE", "API_KEY", id, null, toPublicApiKey(created), { operation: "CREATE" }, tx);
      // The one-time display of the new secret is a REVEAL (G5 §3.6), in the same transaction.
      await recordSecretReveal({ actor: user, purpose: "api_key.secret", tenantId: user.tenantId!, rowId: id, field: "secret", reason: "create" }, tx);
      return created;
    });
    // The only time the plaintext secret is ever returned -- callers must copy it now.
    return { ...toPublicApiKey(row), secret };
  } catch (error) {
    if (isUniqueViolation(error)) throw new Error("DUPLICATE_API_KEY_NAME");
    throw error;
  }
}

export async function updateApiKeyForTenant(user: TenantUser, id: string, input: ApiKeySettingsBody) {
  assertNotImpersonating(user, "update_api_key");
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const settings = parseApiKeySettings(input, "update");
  try {
    return await withKeyAdministrationTransaction(user, id, "update_api_key", async tx => {
      const existing = await queryOne<ApiKeyRow>(`select ${COLUMNS} from "ApiKey" where "tenantId"=$1 and id=$2`, [user.tenantId, id], tx);
      if (!existing) throw new Error("API_KEY_NOT_FOUND");
      if (!existing.isActive) throw new Error("API_KEY_REVOKED");
      const patch: Record<string, unknown> = { ...settings, updatedAt: new Date().toISOString() };
      const columns = Object.keys(patch);
      const assignments = columns.map((column, index) => `"${column}" = $${index + 1}`).join(", ");
      const row = await queryOne<ApiKeyRow>(
        `update "ApiKey" set ${assignments} where "tenantId" = $${columns.length + 1} and id = $${columns.length + 2} returning ${COLUMNS}`,
        [...columns.map(column => patch[column]), user.tenantId, id],
        tx,
      );
      if (!row) throw new Error("API_KEY_NOT_FOUND");
      await createAuditLog(user, "UPDATE", "API_KEY", id, toPublicApiKey(existing), toPublicApiKey(row), { operation: "UPDATE_SETTINGS", fields: Object.keys(settings) }, tx);
      return toPublicApiKey(row);
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new Error("DUPLICATE_API_KEY_NAME");
    throw error;
  }
}

// Soft-revoke ("revoke flow") -- keeps the row (and its usage/audit history) rather than
// deleting it, matching this session's established convention for credential-bearing rows
// (WebhookSubscription.isActive, ExternalIntegration.isActive) over hard delete. Revoking an
// already revoked key is a no-op success: the original revokedAt and its one audit stay.
export async function revokeApiKeyForTenant(user: TenantUser, id: string) {
  assertNotImpersonating(user, "revoke_api_key");
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  return withKeyAdministrationTransaction(user, id, "revoke_api_key", async tx => {
    const existing = await queryOne<ApiKeyRow>(`select ${COLUMNS} from "ApiKey" where "tenantId"=$1 and id=$2`, [user.tenantId, id], tx);
    if (!existing) throw new Error("API_KEY_NOT_FOUND");
    if (!existing.isActive) return toPublicApiKey(existing);
    const now = new Date().toISOString();
    const row = await queryOne<ApiKeyRow>(
      `update "ApiKey" set "isActive" = false, "revokedAt" = $1, "updatedAt" = $1 where "tenantId" = $2 and id = $3 and "isActive" returning ${COLUMNS}`,
      [now, user.tenantId, id],
      tx,
    );
    if (!row) throw new Error("API_KEY_REVOKE_FAILED");
    await createAuditLog(user, "UPDATE", "API_KEY", id, toPublicApiKey(existing), toPublicApiKey(row), { operation: "REVOKE" }, tx);
    return toPublicApiKey(row);
  });
}

// Same rotation shape as rotateInboundWebhookSecret: the outgoing secret keeps working for a
// 24h grace window (previousSecret/previousSecretExpiresAt) instead of invalidating in-flight
// callers instantly -- a key is a long-lived credential potentially embedded in a script that
// isn't watching for an out-of-band "you must update now" signal.
export async function rotateApiKeyForTenant(user: TenantUser, id: string, approvalRequestId?: string) {
  return withKeyRotationTransaction(user, id, async tx => {
    const existing = await queryOne<ApiKeyRow>(`select ${COLUMNS} from "ApiKey" where "tenantId"=$1 and id=$2`,[user.tenantId,id],tx);
    if (!existing) throw new Error("API_KEY_NOT_FOUND");
    if (!existing.isActive) throw new Error("API_KEY_REVOKED");
    const policy = await getEffectiveSecurityPolicy(user.tenantId,tx);
    if (policy.privilegedActionApprovalRequired && !approvalRequestId) throw new Error("ROTATION_APPROVAL_REQUIRED");
    if (approvalRequestId) {
      const approval = await queryOne<{payload:Record<string,unknown>}>(`select payload from "PrivilegedActionRequest"
        where id=$1 and "tenantId"=$2 and "targetId"=$3 and "targetType"='API_KEY' and "actionType"='CONNECTOR_SECRET_UPDATE'
          and status='APPROVED' and "requestedBy"=$4 and "decidedBy"<>$4 and "decidedAt" is not null for update`,[approvalRequestId,user.tenantId,id,user.id],tx);
      if (!approval) throw new Error("REQUEST_NOT_APPROVED");
      if (approval.payload.keyVersion !== keyRotationVersion(existing.secret)) throw new Error("ROTATION_APPROVAL_STALE");
    }
    const now = new Date(), secret = randomBytes(24).toString("hex");
    const row = await queryOne<ApiKeyRow>(`update "ApiKey" set secret=$1,"previousSecret"=$2,"previousSecretExpiresAt"=$3,"updatedAt"=$4
      where id=$5 and "tenantId"=$6 returning ${COLUMNS}`,
      [sealSecret(secret,apiKeySecretContext(existing.tenantId,id)),resealStoredSecretOrNull(existing.secret,apiKeySecretContext(existing.tenantId,id)),new Date(now.getTime()+ROTATION_GRACE_MS).toISOString(),now.toISOString(),id,user.tenantId],tx);
    if (!row) throw new Error("API_KEY_ROTATE_FAILED");
    if (approvalRequestId && await execute(`update "PrivilegedActionRequest" set status='EXECUTED',"executedAt"=$1
      where id=$2 and "tenantId"=$3 and status='APPROVED'`,[now.toISOString(),approvalRequestId,user.tenantId],tx)!==1) throw new Error("REQUEST_NOT_APPROVED");
    await createAuditLog(user,"UPDATE","API_KEY",id,toPublicApiKey(existing),toPublicApiKey(row),{operation:"ROTATE_SECRET",...(approvalRequestId?{requestId:approvalRequestId}:{})},tx);
    await recordSecretReveal({actor:user,purpose:"api_key.secret",tenantId:existing.tenantId,rowId:id,field:"secret",reason:"rotate"},tx);
    return {...toPublicApiKey(row),secret};
  });
}

function keyRotationVersion(stored: string) { return createHash("sha256").update(stored).digest("hex"); }

// Approval stores only an opaque version of the current ciphertext, never the new secret.
// Repeated clicks for this requester/key version reuse their pending/approved request.
export async function requestApiKeyRotationForTenant(user: TenantUser, id: string) {
  return withKeyRotationTransaction(user,id,async tx=>{
    const saved=await queryOne<{secret:string;isActive:boolean}>('select secret,"isActive" from "ApiKey" where id=$1 and "tenantId"=$2',[id,user.tenantId],tx);
    if(!saved)throw new Error("API_KEY_NOT_FOUND");
    if(!saved.isActive)throw new Error("API_KEY_REVOKED");
    const keyVersion=keyRotationVersion(saved.secret);
    const existing=await queryOne<{id:string;status:string}>(`select id,status from "PrivilegedActionRequest" where "tenantId"=$1 and "targetId"=$2 and "requestedBy"=$3
      and "actionType"='CONNECTOR_SECRET_UPDATE' and "targetType"='API_KEY' and status in ('PENDING','APPROVED') and payload->>'keyVersion'=$4 order by "createdAt" desc limit 1`,[user.tenantId,id,user.id,keyVersion],tx);
    if(existing)return{pendingApproval:true as const,requestId:existing.id,approvalStatus:existing.status};
    const requestId=randomUUID();
    if(await execute(`insert into "PrivilegedActionRequest" (id,"tenantId","actionType","targetType","targetId",payload,status,"requestedBy","createdAt")
      values ($1,$2,'CONNECTOR_SECRET_UPDATE','API_KEY',$3,$4,'PENDING',$5,$6)`,[requestId,user.tenantId,id,{keyVersion},user.id,new Date().toISOString()],tx)!==1)throw new Error("APPROVAL_REQUEST_FAILED");
    await createAuditLog(user,"PRIVILEGED_ACTION_REQUESTED","API_KEY",id,null,null,{actionType:"CONNECTOR_SECRET_UPDATE",requestId},tx);
    return{pendingApproval:true as const,requestId,approvalStatus:"PENDING"};
  });
}

// Only this action changes to deferred execution; other approval domains keep their contract.
export async function decideApiKeyRotationRequest(user:KeyRotationActor, input:{id:string;targetId:string}, decision:"APPROVED"|"REJECTED", note?:string|null) {
  return withKeyRotationTransaction(user,input.targetId,async tx=>{
    const request=await queryOne<{requestedBy:string;payload:Record<string,unknown>}>(`select "requestedBy",payload from "PrivilegedActionRequest" where id=$1 and "tenantId"=$2
      and "targetId"=$3 and "targetType"='API_KEY' and "actionType"='CONNECTOR_SECRET_UPDATE' and status='PENDING' for update`,[input.id,user.tenantId,input.targetId],tx);
    if(!request)throw new Error("REQUEST_NOT_PENDING");
    if(request.requestedBy===user.id)throw new Error("CANNOT_APPROVE_OWN_REQUEST");
    if(decision==="APPROVED") {
      const saved=await queryOne<{secret:string}>('select secret from "ApiKey" where id=$1 and "tenantId"=$2',[input.targetId,user.tenantId],tx);
      if(!saved || request.payload.keyVersion!==keyRotationVersion(saved.secret))throw new Error("ROTATION_APPROVAL_STALE");
    }
    if(await execute(`update "PrivilegedActionRequest" set status=$1,"decidedBy"=$2,"decidedAt"=$3,"decisionNote"=$4
      where id=$5 and "tenantId"=$6 and status='PENDING'`,[decision,user.id,new Date().toISOString(),note??null,input.id,user.tenantId],tx)!==1)throw new Error("REQUEST_NOT_PENDING");
    await createAuditLog(user,decision==="APPROVED"?"PRIVILEGED_ACTION_APPROVED":"PRIVILEGED_ACTION_REJECTED","API_KEY",input.targetId,null,null,{actionType:"CONNECTOR_SECRET_UPDATE",requestId:input.id},tx);
    return{status:decision};
  }, {requireApiAccess: decision === "APPROVED"});
}

function hmacHex(secret: string, payload: string) {
  return createHmac("sha256", secret).update(payload).digest("hex");
}

function safeEqualHex(a: string, b: string) {
  if (!/^[a-f0-9]{64}$/i.test(a) || !/^[a-f0-9]{64}$/i.test(b)) return false;
  const bufferA = Buffer.from(a, "hex");
  const bufferB = Buffer.from(b, "hex");
  if (bufferA.length !== bufferB.length) return false;
  return timingSafeEqual(bufferA, bufferB);
}

function safeEqualUtf8(a: string, b: string) {
  const bufferA = Buffer.from(a, "utf8");
  const bufferB = Buffer.from(b, "utf8");
  if (bufferA.length !== bufferB.length) return false;
  return timingSafeEqual(bufferA, bufferB);
}

export type ApiKeyAuthError =
  | "MISSING_CREDENTIALS"
  | "API_KEY_NOT_FOUND"
  | "API_KEY_REVOKED"
  | "API_KEY_OWNER_UNAVAILABLE"
  | "API_KEY_EXPIRED"
  | "FEATURE_DISABLED"
  | "WORKSPACE_SUSPENDED"
  | "INVALID_SECRET"
  | "STALE_TIMESTAMP"
  | "INVALID_SIGNATURE"
  | "IP_NOT_ALLOWED"
  | "RATE_LIMITED";

export class ApiKeyAuthenticationError extends Error {
  reason: ApiKeyAuthError;
  constructor(reason: ApiKeyAuthError) {
    super(reason);
    this.reason = reason;
  }
}

// Secrets are stored encrypted (legacy rows may still be plain text until backfilled); compare
// against the decrypted values. The previous secret counts only inside its rotation grace window.
// A secret that can't be opened (wrong or retired key, tampered, copied from another workspace)
// matches nothing; the failure is recorded (DECRYPT_FAILED + platform alert) by the crypto module.
function storedSecrets(row: ApiKeyRow) {
  const ctx = apiKeySecretContext(row.tenantId, row.id);
  const open = (value: string | null) => {
    try {
      return readStoredSecret(value, ctx);
    } catch {
      return null;
    }
  };
  const previousLive = !!row.previousSecret && !!row.previousSecretExpiresAt && new Date(row.previousSecretExpiresAt).getTime() > Date.now();
  return { current: open(row.secret), previous: previousLive ? open(row.previousSecret) : null };
}

function matchesSecret(candidate: string, row: ApiKeyRow) {
  const { current, previous } = storedSecrets(row);
  if (current && safeEqualUtf8(candidate, current)) return true;
  return !!previous && safeEqualUtf8(candidate, previous);
}

function matchesSignature(signature: string, timestamp: string, method: string, path: string, rawBody: string, row: ApiKeyRow) {
  const signedPayload = `${timestamp}.${method.toUpperCase()}.${path}.${rawBody}`;
  const { current, previous } = storedSecrets(row);
  if (current && safeEqualHex(hmacHex(current, signedPayload), signature)) return true;
  return !!previous && safeEqualHex(hmacHex(previous, signedPayload), signature);
}

function ipAllowed(ip: string, allowlist: string[] | null) {
  if (!allowlist || allowlist.length === 0) return true;
  return allowlist.includes(ip);
}

/**
 * The one entry point external callers authenticate through -- supports two modes:
 *  - Simple bearer: `Authorization: Bearer <keyId>.<secret>` (secret sent directly).
 *  - Signed: `X-Api-Key-Id`, `X-Api-Timestamp`, `X-Api-Signature` headers, no secret ever sent
 *    over the wire -- the "request signing" sub-item, reusing the exact timestamp-bound
 *    HMAC-SHA256 + timingSafeEqual scheme this session already built for inbound/outbound
 *    webhook governance (inbound-webhooks.ts / webhook-outbox.ts), for consistency.
 * Enforces expiry, revocation, IP allowlist, per-key rate limit, and records last-used
 * tracking -- all in one place so every route that authenticates via API key gets every
 * sub-item of this checklist item for free, rather than each route re-implementing a subset.
 */
export async function authenticateApiKeyRequest(
  request: Request,
  context: { method: string; path: string; rawBody: string },
) {
  const authHeader = request.headers.get("authorization");
  const keyIdHeader = request.headers.get("x-api-key-id");
  const timestampHeader = request.headers.get("x-api-timestamp");
  const signatureHeader = request.headers.get("x-api-signature");

  let keyId: string | null = null;
  let mode: "bearer" | "signed";
  let bearerSecret: string | null = null;

  if (keyIdHeader && timestampHeader && signatureHeader) {
    mode = "signed";
    keyId = keyIdHeader;
  } else if (authHeader?.startsWith("Bearer ")) {
    mode = "bearer";
    const token = authHeader.slice("Bearer ".length).trim();
    const separatorIndex = token.indexOf(".");
    if (separatorIndex === -1) throw new ApiKeyAuthenticationError("MISSING_CREDENTIALS");
    keyId = token.slice(0, separatorIndex);
    bearerSecret = token.slice(separatorIndex + 1);
  } else {
    throw new ApiKeyAuthenticationError("MISSING_CREDENTIALS");
  }
  if (!keyId) throw new ApiKeyAuthenticationError("MISSING_CREDENTIALS");

  // WP07 (F04): DELEGATED_API, disposition B -- the key's own tenant is exactly what this
  // lookup discovers; genuinely pre-tenant, like a login-by-email lookup.
  // The workspace status comes with the key, so a suspended workspace's keys (and SCIM, which
  // authenticates through here) stop working at once, like interactive sign-in does.
  const row = await queryOneAsSystem<ApiKeyRow>(
    `select ${COLUMNS}, (select t.status from "Tenant" t where t.id = "ApiKey"."tenantId") as "tenantStatus"
     from "ApiKey" where id = $1 limit 1`,
    [keyId],
  );
  if (!row) throw new ApiKeyAuthenticationError("API_KEY_NOT_FOUND");
  if (!row.isActive) throw new ApiKeyAuthenticationError("API_KEY_REVOKED");
  if (row.expiresAt && new Date(row.expiresAt).getTime() <= Date.now()) throw new ApiKeyAuthenticationError("API_KEY_EXPIRED");
  if (row.tenantStatus !== "ACTIVE") throw new ApiKeyAuthenticationError("WORKSPACE_SUSPENDED");
  if (mode === "bearer") {
    if (!bearerSecret || !matchesSecret(bearerSecret, row)) throw new ApiKeyAuthenticationError("INVALID_SECRET");
  } else {
    const timestampSeconds = Number(timestampHeader);
    if (!Number.isFinite(timestampSeconds) || Math.abs(Date.now() / 1000 - timestampSeconds) > REPLAY_WINDOW_SECONDS) {
      throw new ApiKeyAuthenticationError("STALE_TIMESTAMP");
    }
    if (!matchesSignature(signatureHeader!, timestampHeader!, context.method, context.path, context.rawBody, row)) {
      throw new ApiKeyAuthenticationError("INVALID_SIGNATURE");
    }
  }

  // Credential proof precedes ordinary tenant policy reads. Authentication returns a
  // value without mutating its caller's store; handlers use runApiKeyRequest below.
  return runWithTenantContext({ tenantId: row.tenantId, userId: null, roleId: null, requestId: getTenantContext()?.requestId }, async () => {
    if (!(await isFeatureEnabledForTenant(row.tenantId, "apiAccessEnabled"))) throw new ApiKeyAuthenticationError("FEATURE_DISABLED");
    const ip = clientIpFromRequest(request);
    if (!ipAllowed(ip, row.ipAllowlist)) throw new ApiKeyAuthenticationError("IP_NOT_ALLOWED");
    const rateLimit = await checkRateLimit({ key: `apikey:${row.id}`, limit: row.rateLimitPerMinute, windowSeconds: 60 });
    if (!rateLimit.allowed) throw new ApiKeyAuthenticationError("RATE_LIMITED");
    // Metadata remains best effort, with exact saved tenant/id predicates and ordinary
    // scoped SQL. It cannot choose a tenant or extend the verified request's authority.
    await execute(`update "ApiKey" set "lastUsedAt" = $1, "lastUsedIp" = $2 where id = $3 and "tenantId" = $4`,
      [new Date().toISOString(), ip, row.id, row.tenantId]).catch(() => undefined);
    return { apiKey: toPublicApiKey(row), tenantId: row.tenantId, mode };
  });
}

/** Execute an existing delegated API handler in its credential's scope, never a cookie
 * user's scope. No SQL transaction is held while the handler executes. */
export async function runApiKeyRequest<T>(
  request: Request,
  context: { method: string; path: string; rawBody: string },
  work: (authenticated: Awaited<ReturnType<typeof authenticateApiKeyRequest>>) => Promise<T>,
): Promise<T> {
  const authenticated = await authenticateApiKeyRequest(request, context);
  return runWithTenantContext({ tenantId: authenticated.tenantId, userId: null, roleId: null, requestId: getTenantContext()?.requestId }, () => work(authenticated));
}

export function hasApiKeyPermission(permissions: ModulePermissions | undefined, moduleName: string, action: string) {
  const scope = permissions?.[moduleName];
  if (!scope) return false;
  if (scope === "full") return true;
  return scope[action] === true;
}
