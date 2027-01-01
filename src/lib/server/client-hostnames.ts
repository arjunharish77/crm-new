import { queryAsSystem } from "@/lib/db/query";

// The web addresses clients have connected (a workspace's own CRM address, a portal), read together and kept for five
// seconds. Anybody can send a request with any name in `Host`, and each new name cost one or two look-ups (ATK-08,
// audit of January 2027). With the list a made-up name costs none.
//
// It only ever says no: whether a listed address really leads somewhere (workspace open, module on, DNS proof there)
// is still looked up by the callers. It may be up to five seconds behind when the worker connects an address.
type Store = { names: Set<string> | null; until: number; loading: Promise<Set<string>> | null };

const KEEP_MS = 5_000;
// On globalThis, like the live streams: Next builds the proxy and the routes separately, and a route that connects an
// address must be able to make the proxy forget.
const shared = globalThis as typeof globalThis & { __crmClientHostnames?: Store };
const store = () => (shared.__crmClientHostnames ??= { names: null, until: 0, loading: null });

/** After an address was connected or taken away. A look that is under way is not kept. */
export function forgetClientHostnames() {
  delete shared.__crmClientHostnames;
}

async function load(into: Store): Promise<Set<string>> {
  try {
    const rows = await queryAsSystem<{ hostname: string }>(
      `select "domainHostname" as hostname from "TenantBranding" where "domainState" in ('DNS_VERIFIED', 'ACTIVE') and "domainHostname" is not null
       union select hostname from "PortalDomain" where status = 'CONNECTED'`);
    into.names = new Set(rows.map((row) => row.hostname));
    into.until = Date.now() + KEEP_MS;
    return into.names;
  } finally { into.loading = null; }
}

/** False: certainly nobody's address. True: look it up, also when the list could not be read. */
export async function mayBeClientHostname(hostname: string): Promise<boolean> {
  const current = store();
  if (current.names && current.until > Date.now()) return current.names.has(hostname);
  try { return (await (current.loading ??= load(current))).has(hostname); } catch { return true; }
}
