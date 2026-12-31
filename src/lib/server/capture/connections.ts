import { randomBytes, randomUUID } from "node:crypto";
import { execute, query, queryOne, queryOneAsSystem, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { writeAuditRow } from "@/lib/server/audit-write";
import { createUserNotification } from "@/lib/server/notifications";
import { publicAppOrigin } from "@/lib/server/public-app-url";
import { openSecretJson, sealSecretJson } from "@/lib/server/secret-encryption";
import { credentialRef } from "@/lib/server/secret-locations";
import { SourceError } from "@/lib/server/capture/sources";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";

// A workspace's own Meta app, or its Google Ads access: the keys (sealed, never given back) and what they open. What is
// done with them is in meta.ts and google-ads.ts.

export type ConnectionKind = "META" | "GOOGLE_ADS";
export type Account = { id: string; name: string; currency?: string };
export type ConnectionConfig = {
  appId?: string; pages?: Array<{ id: string; name: string }>; accounts?: Account[]; missing?: string[];
  /** META: whether Meta posts new leads to the CRM, and why not. */
  hook?: { on: boolean; note?: string; checkedAt: string } | null;
  /** The last lead no source takes. */
  unmatched?: { formId: string; pageId: string; at: string } | null;
  clientId?: string; managerId?: string;
};
export type MetaKeys = { accessToken: string; appSecret: string; verifyToken: string };
export type GoogleKeys = { developerToken: string; clientSecret: string; refreshToken: string };
export type Connection = { id: string; tenantId: string; kind: ConnectionKind; name: string; isActive: boolean; config: ConnectionConfig; secrets: unknown; lastCheckedAt: Date | null; lastError: string | null };
type Admin = { id: string; tenantId: string };

const context = (tenantId: string, id: string) => ({ purpose: "capture_connection.keys" as const, tenantId, ref: credentialRef("capture_connection.keys", id) });
export const keysOf = <T extends MetaKeys | GoogleKeys>(row: Pick<Connection, "id" | "tenantId" | "secrets">) => openSecretJson<T & Record<string, unknown>>(row.secrets, context(row.tenantId, row.id)) as T;

export const readConnection = (tenantId: string, id: string, client?: Queryable) => queryOne<Connection>(`select * from "CaptureConnection" where "tenantId" = $1 and id = $2`, [tenantId, id], client);
/** Before the workspace is known: Meta's message names only the connection. */
export const connectionForHook = (id: string) => queryOneAsSystem<Connection>(`select c.* from "CaptureConnection" c join "Tenant" t on t.id = c."tenantId" and t.status = 'ACTIVE' where c.id = $1 and c.kind = 'META'`, [id]);
export const hookAddress = (id: string) => `${publicAppOrigin()}/api/public/capture/meta/${id}`;
/** An address of the CRM whose connection is gone: Meta still posts there, and nobody listens. */
export async function isDeadHook(address: string): Promise<boolean> {
  const start = hookAddress(""), id = address.startsWith(start) ? address.slice(start.length) : "";
  return /^[A-Za-z0-9-]{1,60}$/.test(id) && !(await queryOneAsSystem(`select id from "CaptureConnection" where id = $1`, [id]));
}

const shown = (row: Connection & { used?: number }) => ({ id: row.id, kind: row.kind, name: row.name, isActive: row.isActive, config: row.config, lastCheckedAt: row.lastCheckedAt, lastError: row.lastError, used: row.used ?? 0, hookAddress: row.kind === "META" ? hookAddress(row.id) : null });
export type ConnectionShown = ReturnType<typeof shown>;
export async function listConnections(tenantId: string): Promise<ConnectionShown[]> {
  return (await query<Connection & { used: number }>(
    `select c.*, (select count(*)::int from "CaptureSource" s where s."tenantId" = c."tenantId" and s."archivedAt" is null and (s."connectionId" = c.id or s.settings->'spend'->>'connectionId' = c.id)) as used
       from "CaptureConnection" c where c."tenantId" = $1 order by lower(c.name), c.id`, [tenantId])).map(shown);
}

export type ConnectionInput = { kind: ConnectionKind; name: string; appId?: string; clientId?: string; managerId?: string; keys: Record<string, string> };
const clean = (value: unknown) => (typeof value === "string" ? value.trim() : "");
/** The keys that go with a kind; empty ones keep what is saved. */
export function keysFrom(kind: ConnectionKind, given: Record<string, string>, saved: Partial<MetaKeys & GoogleKeys> = {}): MetaKeys | GoogleKeys {
  const need = (name: keyof (MetaKeys & GoogleKeys), label: string) => {
    const value = clean(given[name]) || clean(saved[name]);
    if (!value) throw new SourceError(`Enter the ${label}.`);
    if (value.length > 2000 || /\s/.test(value)) throw new SourceError(`The ${label} isn't right: it has no spaces in it.`);
    return value;
  };
  return kind === "META"
    ? { accessToken: need("accessToken", "access token"), appSecret: need("appSecret", "app secret"), verifyToken: saved.verifyToken || randomBytes(24).toString("base64url") }
    : { developerToken: need("developerToken", "developer token"), clientSecret: need("clientSecret", "client secret"), refreshToken: need("refreshToken", "refresh token") };
}
export function configFrom(input: ConnectionInput): ConnectionConfig {
  if (input.kind === "META") {
    const appId = clean(input.appId);
    if (!/^\d{5,30}$/.test(appId)) throw new SourceError("The app ID is a number. It stands at the top of the app in Meta's developer pages.");
    return { appId };
  }
  const managerId = clean(input.managerId).replace(/\D/g, ""), clientId = clean(input.clientId);
  if (managerId.length !== 10) throw new SourceError("The Google Ads account number has ten digits.");
  if (!clientId || clientId.length > 300 || /\s/.test(clientId)) throw new SourceError("Enter the client ID.");
  return { managerId, clientId };
}

/** Saves a connection whose keys were just tried out (see the callers), with what they open. */
export async function saveConnection(user: Admin, id: string | null, input: Pick<ConnectionInput, "kind" | "name">, keys: MetaKeys | GoogleKeys, config: ConnectionConfig): Promise<string> {
  const name = input.name.trim();
  if (!name || name.length > 120) throw new SourceError("Give the connection a name of at most 120 characters.");
  const at = id ?? randomUUID();
  await withTransaction({ id: user.id, tenantId: user.tenantId }, async (tx) => {
    const sealed = JSON.stringify(sealSecretJson(keys, context(user.tenantId, at)));
    if (id) {
      const done = await tx.query(`update "CaptureConnection" set name = $3, secrets = $4::jsonb, config = config || $5::jsonb, "isActive" = true, "lastCheckedAt" = now(), "lastError" = null, "updatedAt" = now() where "tenantId" = $1 and id = $2 and kind = $6`, [user.tenantId, id, name, sealed, JSON.stringify(config), input.kind]);
      if (!done.rowCount) throw new Error("CONNECTION_NOT_FOUND");
    } else {
      if (Number((await tx.query(`select count(*)::int as count from "CaptureConnection" where "tenantId" = $1`, [user.tenantId])).rows[0].count) >= 20) throw new SourceError("A workspace can have at most 20 of these connections.");
      await tx.query(`insert into "CaptureConnection" (id, "tenantId", kind, name, secrets, config, "lastCheckedAt", "createdBy") values ($1, $2, $3, $4, $5::jsonb, $6::jsonb, now(), $7)`, [at, user.tenantId, input.kind, name, sealed, JSON.stringify(config), user.id]);
    }
    // Never the keys: which app or account it is, and that they were changed.
    await writeAuditRow(user as never, { action: id ? "UPDATE" : "CREATE", entityType: "CAPTURE_CONNECTION", entityId: at, after: { name, kind: input.kind, ...(config.appId ? { appId: config.appId } : {}), ...(config.managerId ? { managerId: config.managerId } : {}) } }, tx);
  });
  return at;
}

export async function removeConnection(user: Admin, id: string): Promise<void> {
  await withTransaction({ id: user.id, tenantId: user.tenantId }, async (tx) => {
    const row = (await tx.query<{ name: string }>(`select name from "CaptureConnection" where "tenantId" = $1 and id = $2 for update`, [user.tenantId, id])).rows[0];
    if (!row) throw new Error("CONNECTION_NOT_FOUND");
    const users = (await tx.query<{ name: string }>(`select name from "CaptureSource" where "tenantId" = $1 and "archivedAt" is null and ("connectionId" = $2 or settings->'spend'->>'connectionId' = $2) order by lower(name) limit 3`, [user.tenantId, id])).rows;
    if (users.length) throw new SourceError(`Still used by ${users.map((item) => `“${item.name}”`).join(", ")}. Change or remove ${users.length > 1 ? "those sources" : "that source"} first.`);
    if ((await tx.query(`select 1 from "AdResultPlan" where "tenantId" = $1 and "connectionId" = $2 and "isActive" limit 1`, [user.tenantId, id])).rows.length) throw new SourceError("Results are still sent back through it. Switch that off first, under Results of the lead source.");
    await tx.query(`update "CaptureSource" set "connectionId" = null where "tenantId" = $1 and "connectionId" = $2`, [user.tenantId, id]);
    await tx.query(`delete from "CaptureConnection" where "tenantId" = $1 and id = $2`, [user.tenantId, id]);
    await writeAuditRow(user as never, { action: "DELETE", entityType: "CAPTURE_CONNECTION", entityId: id, before: { name: row.name } }, tx);
  });
}

export const setConfig = (tenantId: string, id: string, config: ConnectionConfig) => execute(`update "CaptureConnection" set config = config || $3::jsonb, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, id, JSON.stringify(config)]);
/** Works again. */
export const connectionWorks = (row: Pick<Connection, "id" | "tenantId">) => execute(`update "CaptureConnection" set "lastError" = null, "lastCheckedAt" = now() where "tenantId" = $1 and id = $2 and "lastError" is not null`, [row.tenantId, row.id]);
/** Doesn't work any more: said on the page, and the admins are told once until it works again. */
export async function connectionFails(row: Pick<Connection, "id" | "tenantId" | "name">, message: string): Promise<void> {
  const changed = await queryOne<{ id: string }>(`update "CaptureConnection" c set "lastError" = $3, "lastCheckedAt" = now() from (select id, "lastError" from "CaptureConnection" where "tenantId" = $1 and id = $2 for update) before where c.id = before.id and before."lastError" is null returning c.id`, [row.tenantId, row.id, message.slice(0, 500)]);
  if (!changed) { await execute(`update "CaptureConnection" set "lastError" = $3, "lastCheckedAt" = now() where "tenantId" = $1 and id = $2`, [row.tenantId, row.id, message.slice(0, 500)]); return; }
  const admins = await query<{ id: string }>(`select u.id from "User" u join "Role" r on r.id = u."roleId" where u."tenantId" = $1 and u."deletedAt" is null and u.status = 'ACTIVE' and ${TENANT_ADMIN_ROLE_SQL}`, [row.tenantId]);
  for (const { id } of admins) await createUserNotification({ tenantId: row.tenantId, userId: id, category: "CAPTURES", title: "A lead source connection stopped working", message: `“${row.name}”: ${message}`, data: { type: "CAPTURE_CONNECTION_FAILED", link: "/dashboard/settings/integrations/lead-sources?tab=connections" } }).catch(() => undefined);
}
