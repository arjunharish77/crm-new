import { queryOneAsSystem } from "@/lib/db/query";
import { PORTALS_MODULE_KEY } from "@/lib/module-availability";
import { forgetClientHostnames, mayBeClientHostname } from "@/lib/server/client-hostnames";
import { isPlatformHostname, requestHostname } from "@/lib/server/tenant-branding-rules";

// Which portal a web address belongs to. The address is all a visitor brings, so it is the only thing that says which
// workspace and portal a request is for; nothing of the request's body, query or other headers ever does.

export type PortalHost = { tenantId: string; portalId: string; environment: "STAGING" | "LIVE"; hostname: string; isMain: boolean; mainHostname: string | null };

const cache = new Map<string, { host: PortalHost | null; until: number }>();
const FOUND_MS = 20_000, NOT_FOUND_MS = 5_000, MOST = 2000;
export const forgetPortalHosts = () => { cache.clear(); forgetClientHostnames(); };

export const portalHostsEnabled = () => process.env.TENANT_CUSTOM_DOMAINS_ENABLED === "true";

export async function portalForHostname(hostname: string, fresh = false): Promise<PortalHost | null> {
  if (!portalHostsEnabled() || !hostname || hostname.length > 253 || isPlatformHostname(hostname)) return null;
  const known = fresh ? undefined : cache.get(hostname);
  if (known && known.until > Date.now()) return known.host;
  if (!fresh && !(await mayBeClientHostname(hostname))) return null;
  // Off for the workspace, or the workspace is closed: its portals are gone at once.
  const host = await queryOneAsSystem<PortalHost>(
    `select d."tenantId", d."portalId", d.environment, d.hostname, d."isMain",
            (select m.hostname from "PortalDomain" m where m."portalId" = d."portalId" and m.environment = d.environment and m."isMain" and m.status = 'CONNECTED') as "mainHostname"
       from "PortalDomain" d join "Portal" p on p."tenantId" = d."tenantId" and p.id = d."portalId" and p.status <> 'ARCHIVED'
       join "Tenant" t on t.id = d."tenantId" and t.status = 'ACTIVE'
      where d.hostname = $1 and d.status = 'CONNECTED'
        and exists (select 1 from "TenantModuleEntitlement" e where e."tenantId" = d."tenantId" and e."moduleKey" = $2 and e.status in ('ENABLED', 'TRIAL') and (e.status <> 'TRIAL' or e."trialEndsAt" is null or e."trialEndsAt" > now()))`,
    [hostname, PORTALS_MODULE_KEY]) ?? null;
  if (cache.size >= MOST) cache.delete(cache.keys().next().value!);
  cache.set(hostname, { host, until: Date.now() + (host ? FOUND_MS : NOT_FOUND_MS) });
  return host;
}
export const portalForRequest = (request: Request) => portalForHostname(requestHostname(request));
