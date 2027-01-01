import { query, queryOne, queryOneAsSystem, jsonbParam } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { cleanMcpLimits, MCP_LIMIT_NAMES } from "@/lib/mcp/limits";
import { createAuditLog } from "@/lib/server/crm";
import { listMcpApps, MCP_APP_COLUMNS, toMcpApp } from "@/lib/server/mcp/apps";
import type { McpAppRow } from "@/lib/mcp/app-rules";

export type McpAccessLevel = "OFF" | "READ" | "CHANGE";
export type McpWorkspaceSettings = {
  changesEnabled: boolean;
  showContacts: boolean;
  allowAiNetworks: boolean;
  /** What an AI app's change sets off may send messages and start calls without a person. Stored beside the limits. */
  aiMayContact: boolean;
  allowedAppIds: string[];
  limits: Record<string, unknown>;
  noticeAcceptedAt: string | Date | null;
};

type Admin = { id: string; tenantId: string | null; roleId?: string | null };

export const EMPTY_MCP_SETTINGS: McpWorkspaceSettings = {
  changesEnabled: false, showContacts: false, allowAiNetworks: false, aiMayContact: false, allowedAppIds: [], limits: {}, noticeAcceptedAt: null,
};
const SETTINGS_COLUMNS = `"changesEnabled", "showContacts", "allowAiNetworks", "allowedAppIds", "limits", "noticeAcceptedAt"`;

function toSettings(row: any): McpWorkspaceSettings {
  if (!row) return { ...EMPTY_MCP_SETTINGS };
  const { mayContact, ...limits } = row.limits ?? {};
  return { ...row, allowedAppIds: Array.isArray(row.allowedAppIds) ? row.allowedAppIds : [], limits, aiMayContact: mayContact === true };
}

export async function getMcpWorkspaceSettings(tenantId: string) {
  return toSettings(await queryOne(`select ${SETTINGS_COLUMNS} from "McpWorkspaceSettings" where "tenantId" = $1`, [tenantId]));
}

export type McpAccessSnapshot = {
  stopped: boolean;
  ceilings: unknown;
  settings: McpWorkspaceSettings;
  level: McpAccessLevel;
  ownLimits: unknown;
  app: McpAppRow | null;
};

/** Everything that decides whether this person may use this app now, read together and never cached. */
export async function readMcpAccess(tenantId: string, userId: string, appId: string): Promise<McpAccessSnapshot> {
  // Before the workspace context exists, like the sign-in reads in auth-admin-postgres.ts. Both ids come
  // from a stored connection or a signed-in session, never from what an app sent.
  const row = await queryOneAsSystem<any>(
    `select p."stopped", p."limitCeilings", to_jsonb(s) as settings, a."level", a."limits" as "ownLimits",
            (select to_jsonb(x) from (select ${MCP_APP_COLUMNS} from "McpApp" where id = $3) x) as app
       from (select 1) one
       left join "McpPlatformSettings" p on p.id = 'platform'
       left join "McpWorkspaceSettings" s on s."tenantId" = $1
       left join "McpUserAccess" a on a."tenantId" = $1 and a."userId" = $2`,
    [tenantId, userId, appId],
  );
  return {
    // No platform row means the switch can't be read: treated as stopped.
    stopped: row?.stopped !== false,
    ceilings: row?.limitCeilings,
    settings: toSettings(row?.settings),
    level: row?.level === "READ" || row?.level === "CHANGE" ? row.level : "OFF",
    ownLimits: row?.ownLimits,
    app: row?.app ? toMcpApp(row.app) : null,
  };
}

export class McpSettingsError extends Error {}

const BOOLEANS = ["changesEnabled", "showContacts", "allowAiNetworks", "aiMayContact"] as const;

/** A workspace admin's change to the MCP settings. The caller has checked that they are an admin. */
export async function updateMcpWorkspaceSettings(admin: Admin, input: Record<string, unknown>) {
  const tenantId = admin.tenantId;
  if (!tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const change: Partial<McpWorkspaceSettings> = {};
  for (const key of BOOLEANS) {
    if (!(key in input)) continue;
    if (typeof input[key] !== "boolean") throw new McpSettingsError("Choose on or off.");
    change[key] = input[key] as boolean;
  }
  if ("allowedAppIds" in input) {
    const known = new Set((await listMcpApps({ activeOnly: true })).map((app) => app.id));
    const ids = Array.isArray(input.allowedAppIds) ? [...new Set(input.allowedAppIds)] : null;
    if (!ids || !ids.every((id): id is string => typeof id === "string" && known.has(id))) throw new McpSettingsError("Choose apps from the approved list.");
    change.allowedAppIds = ids as string[];
  }
  if ("limits" in input) change.limits = readWorkspaceLimits(input.limits, await getMcpCeilings());
  const acceptsNotice = input.acceptNotice === true;
  return withTransaction(admin, async (tx) => {
    await tx.query(`insert into "McpWorkspaceSettings" ("tenantId") values ($1) on conflict ("tenantId") do nothing`, [tenantId]);
    const before = toSettings((await tx.query(`select ${SETTINGS_COLUMNS} from "McpWorkspaceSettings" where "tenantId" = $1 for update`, [tenantId])).rows[0]);
    // Names, notes and messages reach the AI company the person uses. An admin says they have read that
    // before anything can be opened (docs/crm/modules/mcp.md, Known limits).
    if (!before.noticeAcceptedAt && !acceptsNotice && (change.allowedAppIds?.length || change.changesEnabled || change.showContacts || change.allowAiNetworks || change.aiMayContact)) {
      throw new McpSettingsError("Read and accept the notice about AI apps first.");
    }
    const next = { ...before, ...change };
    const after = toSettings((await tx.query(
      `update "McpWorkspaceSettings"
          set "changesEnabled" = $2, "showContacts" = $3, "allowAiNetworks" = $4, "allowedAppIds" = $5::jsonb, "limits" = $6::jsonb,
              "noticeAcceptedBy" = case when $7 and "noticeAcceptedAt" is null then $8 else "noticeAcceptedBy" end,
              "noticeAcceptedAt" = case when $7 and "noticeAcceptedAt" is null then now() else "noticeAcceptedAt" end,
              "updatedBy" = $8, "updatedAt" = now()
        where "tenantId" = $1 returning ${SETTINGS_COLUMNS}`,
      [tenantId, next.changesEnabled, next.showContacts, next.allowAiNetworks, jsonbParam(next.allowedAppIds), jsonbParam({ ...next.limits, ...(next.aiMayContact ? { mayContact: true } : {}) }), acceptsNotice, admin.id],
    )).rows[0]);
    await createAuditLog(admin as any, "UPDATE", "MCP_SETTINGS", tenantId, before, after, null, tx as any);
    return after;
  });
}

export async function getMcpCeilings() {
  const row = await queryOneAsSystem<{ limitCeilings: unknown }>(`select "limitCeilings" from "McpPlatformSettings" where id = 'platform'`);
  const { MCP_DEFAULT_CEILINGS } = await import("@/lib/mcp/limits");
  return { ...MCP_DEFAULT_CEILINGS, ...cleanMcpLimits(row?.limitCeilings) };
}

function readWorkspaceLimits(value: unknown, ceilings: Record<string, number>) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new McpSettingsError("The limits couldn't be read. Try again.");
  const result: Record<string, unknown> = {};
  for (const kind of ["PERSON", "AGENT"]) {
    if (kind in value) result[kind] = readMcpLimits((value as Record<string, unknown>)[kind], ceilings);
  }
  return result;
}

/** Limits typed by an admin: refused, not quietly lowered, when they are above what the platform allows. */
export function readMcpLimits(value: unknown, ceilings: Record<string, number>) {
  const limits = cleanMcpLimits(value);
  const given = value && typeof value === "object" ? Object.keys(value).length : 0;
  if (Object.keys(limits).length !== given) throw new McpSettingsError("Limits must be whole numbers.");
  for (const name of MCP_LIMIT_NAMES) {
    if (limits[name] !== undefined && limits[name]! > ceilings[name]!) throw new McpSettingsError(`The highest limit allowed is ${ceilings[name]!.toLocaleString("en-IN")}.`);
  }
  return limits;
}

export const MAX_ACCESS_CHANGES = 500;

/** Decision 3: Off, Read only, or Read and change, for one person or many. */
export async function setMcpUserAccess(admin: Admin, input: { userIds: unknown; level: unknown }) {
  const tenantId = admin.tenantId;
  if (!tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const level = input.level;
  if (level !== "OFF" && level !== "READ" && level !== "CHANGE") throw new McpSettingsError("Choose Off, Read only, or Read and change.");
  const userIds = Array.isArray(input.userIds) ? [...new Set(input.userIds)].filter((id): id is string => typeof id === "string" && !!id) : [];
  if (!userIds.length) throw new McpSettingsError("Choose at least one person.");
  if (userIds.length > MAX_ACCESS_CHANGES) throw new McpSettingsError(`Change at most ${MAX_ACCESS_CHANGES} people at a time.`);
  return withTransaction(admin, async (tx) => {
    if (level !== "OFF") {
      const settings = toSettings((await tx.query(`select ${SETTINGS_COLUMNS} from "McpWorkspaceSettings" where "tenantId" = $1`, [tenantId])).rows[0]);
      if (!settings.noticeAcceptedAt) throw new McpSettingsError("Read and accept the notice about AI apps first.");
    }
    // Partners are out for now (decision 1), Super Admins can't connect (P4).
    const people = (await tx.query<{ id: string; level: string | null }>(
      `select u.id, a."level" from "User" u
         left join "Role" r on r.id = u."roleId"
         left join "McpUserAccess" a on a."tenantId" = u."tenantId" and a."userId" = u.id
        where u."tenantId" = $1 and u.id = any($2::text[]) and u."deletedAt" is null
          and ($3 = 'OFF' or (coalesce(r.permissions ->> 'isPartnerRole', 'false') <> 'true'
               and not exists (select 1 from "PlatformAdmin" p where p."userId" = u.id and p."isActive")))`,
      [tenantId, userIds, level],
    )).rows;
    const changed = people.filter((person) => (person.level ?? "OFF") !== level);
    const ids = changed.map((person) => person.id);
    if (ids.length) {
      if (level === "OFF") {
        await tx.query(`delete from "McpUserAccess" where "tenantId" = $1 and "userId" = any($2::text[])`, [tenantId, ids]);
        await tx.query(
          `update "McpConnection" set "revokedAt" = now(), "revokedReason" = 'ACCESS_OFF' where "tenantId" = $1 and "userId" = any($2::text[]) and "revokedAt" is null`,
          [tenantId, ids],
        );
      } else {
        await tx.query(
          `insert into "McpUserAccess" ("tenantId", "userId", "level", "updatedBy") select $1, unnest($2::text[]), $3, $4
           on conflict ("tenantId", "userId") do update set "level" = excluded."level", "updatedBy" = excluded."updatedBy", "updatedAt" = now()`,
          [tenantId, ids, level, admin.id],
        );
      }
      for (const person of changed) await createAuditLog(admin as any, "UPDATE", "MCP_ACCESS", person.id, { level: person.level ?? "OFF" }, { level }, null, tx as any);
    }
    return { changed: ids.length, skipped: userIds.length - people.length };
  });
}

export async function listMcpUserAccess(tenantId: string) {
  return query<{ userId: string; name: string | null; email: string; teamId: string | null; teamName: string | null; roleId: string | null; roleName: string | null; level: McpAccessLevel; openConnections: number }>(
    `select u.id as "userId", u.name, u.email, u."teamId", t.name as "teamName", u."roleId", r.name as "roleName", coalesce(a."level", 'OFF') as "level",
            (select count(*)::int from "McpConnection" c where c."tenantId" = u."tenantId" and c."userId" = u.id and c."revokedAt" is null and c."expiresAt" > now()) as "openConnections"
       from "User" u
       left join "Role" r on r.id = u."roleId"
       left join "Team" t on t.id = u."teamId" and t."tenantId" = u."tenantId"
       left join "McpUserAccess" a on a."tenantId" = u."tenantId" and a."userId" = u.id
      where u."tenantId" = $1 and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE'
        and coalesce(r.permissions ->> 'isPartnerRole', 'false') <> 'true'
      order by u.name nulls last, u.id`,
    [tenantId],
  );
}

/** Off, Read only, or Read and change, for one person: the row the Allow screen and every request read. */
export async function getMcpAccessLevel(tenantId: string, userId: string): Promise<McpAccessLevel> {
  const row = await queryOne<{ level: string }>(`select "level" from "McpUserAccess" where "tenantId" = $1 and "userId" = $2`, [tenantId, userId]);
  return row?.level === "READ" || row?.level === "CHANGE" ? row.level : "OFF";
}

/** The Super Admin's emergency switch. No row, as in readMcpAccess, means stopped. */
export async function isMcpStopped() {
  return (await queryOneAsSystem<{ stopped: boolean }>(`select "stopped" from "McpPlatformSettings" where id = 'platform'`))?.stopped !== false;
}
