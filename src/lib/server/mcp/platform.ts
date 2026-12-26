import { randomUUID } from "crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { queryAsSystem, queryOneAsSystem, jsonbParam } from "@/lib/db/query";
import { MCP_LIMIT_NAMES, type McpLimitName } from "@/lib/mcp/limits";
import { readMcpAppDetails } from "@/lib/mcp/app-editor";
import { MCP_MODULE_KEY } from "@/lib/module-availability";
import { MCP_APP_COLUMNS, toMcpApp } from "@/lib/server/mcp/apps";
import { getMcpCeilings } from "@/lib/server/mcp/settings";
import { withPlatformAdminTransaction, writePlatformAuditRow } from "@/lib/server/platform-audit";

// Super Admin › AI apps: the emergency switch, the approved apps, the highest limits a workspace may set, and
// how much each workspace uses it. The route has checked the Super Admin; every change here checks the saved
// membership again on its own connection and writes the platform audit log in the same transaction.
//
// Nothing is cached: access.ts reads the switch and the app on every request, so both work at once.

type Admin = { id: string };
export type McpPlatformContext = { requestId?: string | null; sourceIp?: string | null };

export class McpPlatformError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export const MCP_SWITCH_WORDS = { stop: "STOP", start: "START" } as const;
const USE_DAYS = 30;
/** What a workspace may ever be given, whatever is typed here. A bulk request is held to 100 (decision 11). */
const HIGHEST: Record<McpLimitName, number> = { requestsPerMinute: 1_000, recordsPerDay: 200_000, changesPerDay: 20_000, bulkRecords: 100 };

const reason = z.string().trim().min(5, "Give a reason of at least 5 characters.").max(500, "Keep the reason under 500 characters.");
const switchInput = z.strictObject({ stopped: z.boolean(), reason, confirmation: z.string().max(20) });
const limitsInput = z.strictObject({ limits: z.strictObject(Object.fromEntries(MCP_LIMIT_NAMES.map((name) => [name, z.number().int().min(1).max(HIGHEST[name])])) as Record<McpLimitName, z.ZodNumber>), reason });
const appInput = z.strictObject({
  name: z.string(), clientId: z.string(), clientIdRule: z.string(), redirectUris: z.array(z.string()), loopback: z.boolean(), addressRanges: z.array(z.string()), isActive: z.boolean(), reason,
});

function read<T>(schema: z.ZodType<T>, raw: unknown, otherwise: string): T {
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const about = parsed.error.issues.find((issue) => issue.path[0] === "reason" && issue.code !== "invalid_type");
  throw new McpPlatformError(about?.message ?? otherwise);
}

const audit = (tx: PoolClient, admin: Admin, context: McpPlatformContext, entry: { action: string; target: { type: string; id: string }; before?: Record<string, unknown> | null; after: Record<string, unknown>; reason: string }) =>
  writePlatformAuditRow(tx, { actor: { kind: "PLATFORM_ADMIN", userId: admin.id }, channel: "HTTP", requestId: context.requestId ?? null, sourceIp: context.sourceIp ?? null, before: null, ...entry }, { authorityClient: tx });

/** Everything the page shows. Numbers per workspace only: no person and no record is ever in it. */
export async function getMcpPlatformOverview() {
  const [state, ceilings, apps, workspaces] = await Promise.all([
    queryOneAsSystem<{ stopped: boolean; stoppedReason: string | null }>(`select "stopped", "stoppedReason" from "McpPlatformSettings" where id = 'platform'`),
    getMcpCeilings(),
    queryAsSystem<any>(
      `select ${MCP_APP_COLUMNS}, jsonb_array_length("addressRangeUrls") > 0 as "rangesArePublished", "addressRangesReadAt",
              (select count(*)::int from "McpConnection" c where c."appId" = "McpApp".id and c."revokedAt" is null and c."expiresAt" > now()) as "openConnections"
         from "McpApp" order by lower("name"), id`),
    queryAsSystem<{ id: string; name: string; isOn: boolean; requests: number; recordsRead: number; changes: number; openConnections: number }>(
      `select t.id, t.name, coalesce(e.status in ('ENABLED', 'TRIAL'), false) as "isOn",
              coalesce(d.requests, 0)::int as requests, coalesce(d."recordsRead", 0)::int as "recordsRead", coalesce(d.changes, 0)::int as changes, coalesce(c.open, 0)::int as "openConnections"
         from "Tenant" t
         left join "TenantModuleEntitlement" e on e."tenantId" = t.id and e."moduleKey" = $1
         left join (select "tenantId", sum("requests") as requests, sum("recordsRead") as "recordsRead", sum("changes") as changes from "McpUsageDay" where "day" > current_date - $2::int group by 1) d on d."tenantId" = t.id
         left join (select "tenantId", count(*) as open from "McpConnection" where "revokedAt" is null and "expiresAt" > now() group by 1) c on c."tenantId" = t.id
        where e.status in ('ENABLED', 'TRIAL') or d."tenantId" is not null or c."tenantId" is not null
        order by requests desc, t.name, t.id limit 1000`, [MCP_MODULE_KEY, USE_DAYS]),
  ]);
  return {
    // No row is read as stopped by access.ts, so it is shown as stopped.
    stopped: state?.stopped !== false, stoppedReason: state?.stoppedReason ?? null,
    ceilings, highest: HIGHEST, useDays: USE_DAYS, workspaces,
    apps: apps.map(({ rangesArePublished, addressRangesReadAt, openConnections, ...row }) => ({ ...toMcpApp(row), rangesArePublished, addressRangesReadAt, openConnections })),
  };
}

/** Decision 9: stops every AI app and agent in every workspace at once, or lets them work again. */
export async function setMcpStopped(admin: Admin, raw: unknown, context: McpPlatformContext = {}) {
  const input = read(switchInput, raw, "The change couldn't be read. Try again.");
  if (input.confirmation !== (input.stopped ? MCP_SWITCH_WORDS.stop : MCP_SWITCH_WORDS.start)) throw new McpPlatformError(`Type ${input.stopped ? MCP_SWITCH_WORDS.stop : MCP_SWITCH_WORDS.start} to confirm.`);
  await withPlatformAdminTransaction(admin, { tenantId: null }, async (tx) => {
    await tx.query(`insert into "McpPlatformSettings" (id, "stopped") values ('platform', true) on conflict (id) do nothing`);
    const before = (await tx.query<{ stopped: boolean }>(`select "stopped" from "McpPlatformSettings" where id = 'platform' for update`)).rows[0]!;
    if (before.stopped === input.stopped) throw new McpPlatformError(input.stopped ? "AI apps are already stopped." : "AI apps are already working.", 409);
    await tx.query(`update "McpPlatformSettings" set "stopped" = $1, "stoppedReason" = $2, "updatedBy" = $3, "updatedAt" = now() where id = 'platform'`, [input.stopped, input.stopped ? input.reason : null, admin.id]);
    await audit(tx, admin, context, { action: input.stopped ? "MCP_STOPPED" : "MCP_RESUMED", target: { type: "MCP_PLATFORM", id: "platform" }, before, after: { stopped: input.stopped }, reason: input.reason });
  });
}

/** Decision 11: the most a workspace admin may set. A workspace already above it is held to it at once. */
export async function setMcpCeilings(admin: Admin, raw: unknown, context: McpPlatformContext = {}) {
  const input = read(limitsInput, raw, `Enter whole numbers from 1, up to ${MCP_LIMIT_NAMES.map((name) => HIGHEST[name].toLocaleString("en-IN")).join(", ")}.`);
  const before = await getMcpCeilings();
  await withPlatformAdminTransaction(admin, { tenantId: null }, async (tx) => {
    const saved = await tx.query(`update "McpPlatformSettings" set "limitCeilings" = $1::jsonb, "updatedBy" = $2, "updatedAt" = now() where id = 'platform'`, [jsonbParam(input.limits), admin.id]);
    if (!saved.rowCount) throw new McpPlatformError("The platform's AI app settings are missing. Use the emergency switch once to restore them.", 409);
    await audit(tx, admin, context, { action: "MCP_LIMIT_CEILINGS_CHANGED", target: { type: "MCP_PLATFORM", id: "platform" }, before, after: input.limits, reason: input.reason });
  });
}

/** Adds an approved app (`id` null) or changes one. Turned off, it is refused on its next request everywhere. */
export async function saveMcpApp(admin: Admin, id: string | null, raw: unknown, context: McpPlatformContext = {}) {
  const { reason: why, ...fields } = read(appInput, raw, "Fill in the app's details.");
  const app = readMcpAppDetails(fields);
  return withPlatformAdminTransaction(admin, { tenantId: null }, async (tx) => {
    // One change to the list at a time, so two apps can't be given the same name together.
    await tx.query(`select pg_advisory_xact_lock(hashtext('mcp-app-list'))`);
    const others = (await tx.query<any>(`select ${MCP_APP_COLUMNS}, "addressRangeUrls" from "McpApp"`)).rows;
    const before = id ? others.find((row: any) => row.id === id) : null;
    if (id && !before) throw new McpPlatformError("This app isn't in the list any more.", 404);
    for (const other of others) {
      if (other.id === id) continue;
      if (other.name.toLowerCase() === app.name.toLowerCase()) throw new McpPlatformError("Another app already has this name.", 409);
      if (other.clientId === app.clientId) throw new McpPlatformError(`${other.name} already has this identity address.`, 409);
    }
    if (before) {
      // Open connections were allowed for the app as it was, so they never move to another identity.
      if (before.clientId !== app.clientId || before.clientIdRule !== app.clientIdRule) {
        const open = await tx.query(`select 1 from "McpConnection" where "appId" = $1 and "revokedAt" is null and "expiresAt" > now() limit 1`, [id]);
        if (open.rowCount) throw new McpPlatformError("People are connected with this app, so its identity address can't change. Turn it off and add a new one.", 409);
      }
      if (before.addressRangeUrls?.length && JSON.stringify(before.addressRanges) !== JSON.stringify(app.addressRanges)) {
        throw new McpPlatformError("This app's address ranges are read from the list its maker publishes, so they can't be typed.", 409);
      }
    }
    const appId = id ?? randomUUID();
    const values = [appId, app.name, app.clientId, app.clientIdRule, jsonbParam(app.redirectUris), app.loopback, jsonbParam(app.addressRanges), app.isActive];
    await tx.query(
      before
        ? `update "McpApp" set "name" = $2, "clientId" = $3, "clientIdRule" = $4, "redirectUris" = $5::jsonb, "loopback" = $6, "addressRanges" = $7::jsonb, "isActive" = $8, "updatedAt" = now() where id = $1`
        : `insert into "McpApp" (id, "name", "clientId", "clientIdRule", "redirectUris", "loopback", "addressRanges", "isActive") values ($1, $2, $3, $4, $5::jsonb, $6, $7::jsonb, $8)`,
      values,
    );
    await audit(tx, admin, context, { action: before ? "MCP_APP_CHANGED" : "MCP_APP_ADDED", target: { type: "MCP_APP", id: appId }, before: before ? toMcpApp(before) : null, after: app, reason: why });
    return { id: appId, ...app };
  });
}
