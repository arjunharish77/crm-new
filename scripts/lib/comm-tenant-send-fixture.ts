import { randomBytes, randomUUID } from "node:crypto";

// Communications P2 WP-J: TEST FIXTURE ONLY (disposable PostgreSQL 16 databases). Seeds a workspace
// that the guarded send intent and the tenant claim accept, with raw SQL as the database owner or a
// superuser: Communications features on (EMAIL, BULK, WORKFLOW, API), a workspace admin, an ACTIVE /
// ENABLED SES tenant, one VERIFIED domain (DKIM + MAIL FROM SUCCESS, association present), both
// configuration sets READY, one SHARED sender (all three categories, usable by automations) that is the
// default for every category, a credit account with an included quota and a platform price version.
// No production code writes rows this way; the real paths are the domain wizard, the provisioner,
// the sender settings and the Super Admin credit screens.

type Db = { query: (sql: string, args?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }> };

export type SendableTenant = {
  tenantId: string;
  adminUserId: string;
  adminRoleId: string;
  opaqueId: string;
  sesTenantId: string;
  domainId: string;
  domain: string;
  senderId: string;
  senderAddress: string;
};

export const FIXTURE_ACCOUNT = "433464105528";

export async function seedSendableTenant(db: Db, input: { tenantId: string; domain: string; includedQuota?: number; account?: string; region?: string }): Promise<SendableTenant> {
  const account = input.account ?? FIXTURE_ACCOUNT;
  const region = input.region ?? "ap-south-1";
  const { tenantId, domain } = input;
  // Idempotent per workspace: a second call returns what the first one seeded.
  const existing = (await db.query(
    `select st.id as "sesTenantId", st."opaqueId", d.id as "domainId", d.domain, s.id as "senderId", s.address
       from "CommunicationSesTenant" st join "CommunicationDomain" d on d."sesTenantId" = st.id and d."tenantId" = st."tenantId"
       join "SenderIdentity" s on s."domainId" = d.id and s."tenantId" = d."tenantId" and s.kind = 'SHARED'
      where st."tenantId" = $1 limit 1`, [tenantId])).rows[0];
  if (existing) {
    return { tenantId, adminUserId: `admin_${tenantId}`, adminRoleId: `role_${tenantId}`, opaqueId: existing.opaqueId, sesTenantId: existing.sesTenantId,
      domainId: existing.domainId, domain: existing.domain, senderId: existing.senderId, senderAddress: existing.address };
  }
  await db.query(`insert into "Tenant" (id, name, "updatedAt") values ($1, $2, now()) on conflict (id) do nothing`, [tenantId, `Workspace ${tenantId}`]);
  const adminRoleId = `role_${tenantId}`;
  const adminUserId = `admin_${tenantId}`;
  await db.query(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Admin', '{"modules":{"admin":"full"}}', now()) on conflict (id) do nothing`, [adminRoleId, tenantId]);
  await db.query(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, 'Admin User', 'not-a-login', $4, now()) on conflict (id) do nothing`,
    [adminUserId, tenantId, `admin@${tenantId.replace(/[^a-z0-9]/gi, "")}.invalid`, adminRoleId]);
  for (const key of ["COMMUNICATIONS_EMAIL", "COMMUNICATIONS_EMAIL_BULK", "COMMUNICATIONS_EMAIL_WORKFLOW", "COMMUNICATIONS_EMAIL_API"]) {
    await db.query(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = 'ENABLED'`, [randomUUID(), tenantId, key]);
  }
  const opaqueId = randomBytes(6).toString("hex");
  const sesTenantId = randomUUID();
  await db.query(`insert into "CommunicationSesTenant" (id, "tenantId", "awsAccountId", region, "opaqueId", "sesTenantName", state, "sendingStatus") values ($1, $2, $3, $4, $5, $6, 'ACTIVE', 'ENABLED')`,
    [sesTenantId, tenantId, account, region, opaqueId, `unnatify-prod-tenant-${opaqueId}`]);
  const domainId = randomUUID();
  await db.query(
    `insert into "CommunicationDomain" (id, "tenantId", "sesTenantId", "awsAccountId", region, domain, "displayDomain", "mailFromDomain", state, "dkimStatus", "mailFromStatus",
       "associationPresent", "verifiedForSending", "verifiedAt", "createdBy")
     values ($1, $2, $3, $4, $5, $6, $6, 'bounce.' || $6, 'VERIFIED', 'SUCCESS', 'SUCCESS', true, true, now(), 'fixture')`,
    [domainId, tenantId, sesTenantId, account, region, domain]);
  for (const profile of ["TX", "MKT"] as const) {
    await db.query(
      `insert into "CommunicationConfigurationSet" (id, "tenantId", "sesTenantId", "opaqueId", "awsAccountId", region, name, profile, state, "readyAt")
       values ($1, $2, $3, $4, $5, $6, $7, $8, 'READY', now())`,
      [randomUUID(), tenantId, sesTenantId, opaqueId, account, region, `unnatify-prod-tenant-${opaqueId}-${profile === "TX" ? "tx" : "mkt"}`, profile]);
  }
  const senderId = randomUUID();
  const senderAddress = `news@${domain}`;
  await db.query(
    `insert into "SenderIdentity" (id, "tenantId", channel, name, address, kind, "domainId", status, categories, "updatedAt")
     values ($1, $2, 'EMAIL', 'Acme News', $3, 'SHARED', $4, 'ACTIVE', '{TRANSACTIONAL,BUSINESS_COMMUNICATION,MARKETING}', now())`,
    [senderId, tenantId, senderAddress, domainId]);
  for (const principal of ["WORKFLOW", "API"]) {
    await db.query(`insert into "CommunicationSenderPermission" (id, "tenantId", "senderId", "principalType", "principalId") values ($1, $2, $3, 'AUTOMATION', $4)`, [randomUUID(), tenantId, senderId, principal]);
  }
  for (const category of ["TRANSACTIONAL", "BUSINESS_COMMUNICATION", "MARKETING"]) {
    await db.query(`insert into "CommunicationSenderDefault" ("tenantId", channel, category, "senderId") values ($1, 'EMAIL', $2, $3)`, [tenantId, category, senderId]);
  }
  await db.query(`insert into "CommunicationCreditAccount" ("tenantId", "includedQuotaPerPeriod", "updatedBy") values ($1, $2, 'fixture') on conflict ("tenantId") do nothing`, [tenantId, input.includedQuota ?? 1000]);
  const price = (await db.query(`select id from "CommunicationPriceVersion" where "tenantId" is null and currency = 'INR' limit 1`)).rows[0];
  if (!price) {
    await db.query(`insert into "CommunicationPriceVersion" (id, "tenantId", currency, "unitPriceMinor", "unitCredits", "effectiveFrom", reason, "createdBy") values ($1, null, 'INR', 3500, 1000, now() - interval '1 minute', 'Fixture price (not an approved tariff)', 'fixture')`,
      [`price_${randomBytes(6).toString("hex")}`]);
  }
  return { tenantId, adminUserId, adminRoleId, opaqueId, sesTenantId, domainId, domain, senderId, senderAddress };
}

/** A request-shaped admin user for the intent policy (the session would supply this). */
export function fixtureAdmin(t: SendableTenant) {
  return { id: t.adminUserId, tenantId: t.tenantId, isTenantAdmin: true, isPlatformAdmin: false, isPartner: false, role: { permissions: { modules: { admin: "full" } } }, permissionTemplates: [] };
}
