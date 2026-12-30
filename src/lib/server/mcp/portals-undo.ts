import { query, queryOne } from "@/lib/db/query";
import type { AiChange, AiChangeField } from "@/lib/mcp/ai-changes";
import { assertPortals, mayUsePortals, type PortalUser } from "@/lib/server/portals/access";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { bringBack } from "@/lib/server/mcp/portals";

// Undo for what an AI app built in a portal (undo.ts). Before its first change in a while the draft became a version
// of its own (keepDraft in portals.ts); Undo puts that version back into the draft, as long as nobody else has worked
// on the draft since. Staging and live never move by it.

type Row = { id: string; action: string; entityId: string; userId?: string | null; after?: any; createdAt: Date | string; recent: boolean };
export type PortalChange = { name: string; href: string | null; what: string; undo: AiChange["undo"]; versionId: string | null; version: number | null };

const KEPT = "PORTAL_DRAFT_KEPT";
const WHAT: Record<string, (version: number | null) => string> = {
  [KEPT]: () => "Changed the draft of portal", PORTAL_CREATED: () => "Created portal", PORTAL_RESTORED: (version) => `Put version ${version ?? ""} back into the draft of portal`.replace("  ", " "),
  PORTAL_TO_STAGING: (version) => `Put version ${version ?? ""} on staging of portal`.replace("  ", " "), PORTAL_SETTINGS_CHANGED: () => "Changed texts of portal",
};
const INSTEAD: Record<string, string> = {
  PORTAL_CREATED: "A new portal has no Undo. A workspace admin can delete it in its settings.", PORTAL_TO_STAGING: "Staging has no Undo. Put another version on staging, on the portal's Versions tab.",
  PORTAL_SETTINGS_CHANGED: "These texts have no Undo. Change them in the portal's settings.", PORTAL_RESTORED: "The draft from before is a version of its own. Bring it back on the portal's Versions tab.",
};

/** The portal rows among these, in words, with whether the draft can go back. */
export async function portalChanges(user: PortalUser, rows: readonly Row[]): Promise<Map<string, PortalChange>> {
  const out = new Map<string, PortalChange>(), tenantId = user.tenantId!;
  if (!rows.length) return out;
  const open = mayUsePortals(user, "read") && (await isModuleEnabledForTenant(tenantId, "PORTALS")), ids = [...new Set(rows.map((row) => row.entityId))];
  const portals = open ? new Map((await query<{ id: string; name: string; status: string; via: string; by: string | null; lastKept: string | null }>(
    `select p.id, p.name, p.status, p."draftUpdatedVia" as via, p."draftUpdatedBy" as by,
            (select l."versionId" from "PortalLog" l where l."tenantId" = $1 and l."portalId" = p.id and l.action = 'DRAFT_KEPT' order by l."createdAt" desc, l.id desc limit 1) as "lastKept"
       from "Portal" p where p."tenantId" = $1 and p.id = any($2::text[])`, [tenantId, ids])).map((portal) => [portal.id, portal])) : new Map();
  for (const row of rows) {
    const portal = portals.get(row.entityId), there = portal && portal.status !== "ARCHIVED", version = Number(row.after?.version) || null, versionId = typeof row.after?.versionId === "string" ? row.after.versionId : null;
    const none = (note: string | null): AiChange["undo"] => ({ state: "NONE", note });
    const undo = !portal ? none(null) : !there ? none("This portal was deleted.") : row.action !== KEPT ? none(INSTEAD[row.action] ?? "This has no Undo. Open the portal and change it there.")
      : !mayUsePortals(user, "write") ? none("Your role can't change portals.") : !versionId ? none("The earlier draft isn't on record.")
        : portal.via !== "MCP" || portal.by !== row.userId || portal.lastKept !== versionId ? none(`Somebody has worked on the draft since. The draft from before is version ${version ?? ""}, on the portal's Versions tab.`)
          : !row.recent ? none(`This is too long ago for Undo. The draft from before is version ${version ?? ""}, on the portal's Versions tab.`) : { state: "OFFERED" as const, note: null };
    out.set(row.id, { name: portal?.name ?? (open ? "A portal that is no longer there" : "A portal you can't open"), href: there ? `/dashboard/portals/${row.entityId}` : null, what: (WHAT[row.action] ?? (() => "Changed portal"))(version), undo, versionId, version });
  }
  return out;
}
export const portalField = (change: PortalChange): AiChangeField & { to: unknown } => ({ field: "draft", label: "Draft", type: "TEXT", before: `Version ${change.version}`, after: "What the AI app made", now: "What the AI app made", state: "READY", reason: null, to: change.version });

/** The kept draft again. What the AI app made becomes a version as well, so an Undo can be taken back too. */
export async function putDraftBack(user: PortalUser, row: { entityId: string; userId?: string | null }, version: number) {
  const tenantId = await assertPortals(user, "write");
  const now = await queryOne<{ revision: number }>(`select "draftRevision" as revision from "Portal" where "tenantId" = $1 and id = $2 and "draftUpdatedVia" = 'MCP' and "draftUpdatedBy" is not distinct from $3 and status <> 'ARCHIVED'`, [tenantId, row.entityId, row.userId ?? null]);
  if (!now) return false;
  await bringBack(user, row.entityId, version, now.revision, "What the AI app made, before it was undone");
  return true;
}
