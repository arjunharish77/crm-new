import { getTenantContext } from "@/lib/db/tenant-context";

// Settings of a workspace that are read at nearly every request and decide NO access: its time zone, the country of its
// phone numbers, the names of its lead statuses (audit January 2027, BE-104). Each process keeps them for at most 30
// seconds, so a change made in one (the web) reaches the others (the workers) after that time at the latest. The process
// that saves one forgets it at once (`forgetWorkspaceSetup`, after the commit).
//
// Never put anything here that decides what somebody may see or do: modules, features, roles, custom fields with their
// hidden flags. Never use it in a transaction: whoever holds one reads on its client, which also sees its own changes.
export const WORKSPACE_SETUP_KEPT_MS = 30_000;
const MOST_WORKSPACES = 2_000;

type Kept = Map<string, { at: number; value: unknown }>;

// On globalThis, like the database pools: Next builds some files more than once. tests/setup.ts empties it before each test.
function workspaces(): Map<string, Kept> {
  const shared = globalThis as typeof globalThis & { __crmWorkspaceSetup?: Map<string, Kept> };
  return (shared.__crmWorkspaceSetup ??= new Map());
}

/** `load` answers null when nothing is saved; that is never kept. What it gives is shared: don't change it, copy it. */
export async function workspaceSetup<T>(tenantId: string, name: string, load: () => Promise<T | null>): Promise<T | null> {
  // With row security on, somebody at work in another workspace (or in none) finds nothing. As without this file.
  if (process.env.ENFORCE_TENANT_RLS === "true" && getTenantContext()?.tenantId !== tenantId) return load();

  const all = workspaces();
  let kept = all.get(tenantId);
  if (!kept) {
    if (all.size >= MOST_WORKSPACES) all.clear();
    all.set(tenantId, (kept = new Map()));
  }
  const at = Date.now();
  const known = kept.get(name);
  if (known && at - known.at < WORKSPACE_SETUP_KEPT_MS) return known.value as T;
  const value = await load();
  // `kept` is no longer the workspace's own when it was forgotten meanwhile: an old answer that comes late is lost with it.
  if (value !== null && value !== undefined) kept.set(name, { at, value });
  return value;
}

/** After a save, once it is committed; also in a script that changes such a setting with its own SQL. Without an id: all. */
export function forgetWorkspaceSetup(tenantId?: string) {
  if (tenantId) workspaces().delete(tenantId);
  else workspaces().clear();
}
