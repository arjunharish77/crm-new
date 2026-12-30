import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { execute, query, queryAsSystem, queryOne, queryOneAsSystem } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { checkBrandingDns } from "@/lib/server/tenant-branding-dns";
import { BrandingError, dnsInstructions, normalizeTenantSubdomain } from "@/lib/server/tenant-branding-rules";
import { assertPortals, findPortal, isPortalAdmin, type PortalUser } from "./access";
import { PortalError, portalInputError } from "./errors";
import { forgetPortalHosts, portalHostsEnabled } from "./hosts";
import { logPortal } from "./store";

// A portal's own web addresses. The workspace proves each one with two DNS records before anything answers on it, and
// the proof is looked at again every day: an address that was given away stops being theirs.

type DomainRow = { id: string; tenantId: string; portalId: string; environment: "STAGING" | "LIVE"; hostname: string; token: string; status: "WAITING" | "CONNECTED" | "PROBLEM"; isMain: boolean; checkedAt: Date | null; connectedAt: Date | null; lastError: string | null };
const recordsOf = (row: DomainRow) => { try { return dnsInstructions(row.hostname, row.token); } catch { return []; } };
const view = (row: DomainRow) => ({ id: row.id, environment: row.environment, hostname: row.hostname, status: row.status, isMain: row.isMain, records: recordsOf(row), checkedAt: row.checkedAt, lastError: row.lastError });

export async function listDomains(user: PortalUser, portalId: string) {
  const tenantId = await assertPortals(user, "read");
  await findPortal(tenantId, portalId);
  return { domains: (await query<DomainRow>(`select * from "PortalDomain" where "tenantId" = $1 and "portalId" = $2 order by environment desc, "createdAt"`, [tenantId, portalId])).map(view), ready: portalHostsEnabled() };
}
const input = z.object({ environment: z.enum(["STAGING", "LIVE"]), hostname: z.string().max(253) });
const words = (error: unknown): never => { if (error instanceof BrandingError) throw new PortalError(error.message.replaceAll("crm.yourcompany.com", "apply.yourcompany.com"), error.status, { fields: { hostname: error.message.replaceAll("crm.yourcompany.com", "apply.yourcompany.com") } }); throw error; };

export async function addDomain(user: PortalUser, portalId: string, raw: unknown) {
  const tenantId = await assertPortals(user, "full");
  const checked = input.safeParse(raw);
  if (!checked.success) throw portalInputError(checked.error);
  const { environment } = checked.data;
  if (environment === "LIVE" && !isPortalAdmin(user)) throw new PortalError("Only a workspace admin can add a live address.", 403);
  let hostname = "";
  try { hostname = normalizeTenantSubdomain(checked.data.hostname.replace(/^https?:\/\//i, "").replace(/\/+$/, "")); } catch (error) { words(error); }
  const taken = await queryOneAsSystem<{ mine: boolean }>(
    `select "tenantId" = $2 as mine from "PortalDomain" where hostname = $1 and (status <> 'WAITING' or "portalId" = $3)
     union all select "tenantId" = $2 as mine from "TenantBranding" where "domainHostname" = $1 limit 1`, [hostname, tenantId, portalId]);
  if (taken) throw new PortalError(taken.mine ? "This address is already used in your workspace." : "This address is already in use.", 409, { fields: { hostname: "Already in use" } });
  await withTransaction({ id: user.id, tenantId }, async (tx) => {
    await findPortal(tenantId, portalId, tx, true);
    const others = await query<{ isMain: boolean }>(`select "isMain" from "PortalDomain" where "tenantId" = $1 and "portalId" = $2 and environment = $3`, [tenantId, portalId, environment], tx);
    if (others.length >= (environment === "LIVE" ? 5 : 1)) throw new PortalError(environment === "LIVE" ? "A portal can have five live addresses." : "A portal has one staging address. Remove it first.", 409);
    await execute(`insert into "PortalDomain" (id, "tenantId", "portalId", environment, hostname, token, "isMain", "createdBy") values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [randomUUID(), tenantId, portalId, environment, hostname, randomBytes(24).toString("hex"), !others.some((other) => other.isMain), user.id], tx);
    await logPortal(tx, user, tenantId, portalId, "ADDRESS_ADDED", null, { hostname, environment });
  });
  return listDomains(user, portalId);
}

const loadDomain = async (tenantId: string, portalId: string, id: string) => {
  const row = await queryOne<DomainRow>(`select * from "PortalDomain" where "tenantId" = $1 and "portalId" = $2 and id = $3`, [tenantId, portalId, id]);
  if (!row) throw new PortalError("This address isn't there any more.", 404);
  return row;
};
// Two days since the last proof: the daily look finds it gone after one, and then it is looked at every hour for a day.
const KEEP_MS = 49 * 60 * 60 * 1000;
/** Looks at the DNS now and keeps what it found. One that worked before keeps working for a day after its records were found gone. */
async function checkDomain(row: DomainRow): Promise<DomainRow["status"]> {
  const proven = await checkBrandingDns({ domainHostname: row.hostname, domainToken: row.token });
  const grace = row.status === "CONNECTED" && !!row.connectedAt && Date.now() - row.connectedAt.getTime() < KEEP_MS;
  const status = proven ? "CONNECTED" : row.status === "WAITING" ? "WAITING" : grace ? "CONNECTED" : "PROBLEM";
  try {
    // `connectedAt` is the last time the proof was there.
    await execute(`update "PortalDomain" set status = $3, "checkedAt" = now(), "connectedAt" = case when $4 then now() else "connectedAt" end, "lastError" = $5 where "tenantId" = $1 and id = $2`, [row.tenantId, row.id, status, proven, proven ? null : "The two DNS records aren't there yet. They can take up to a day after they were added."]);
  } catch (error) {
    if ((error as { code?: string }).code !== "23505") throw error;
    await execute(`update "PortalDomain" set "checkedAt" = now(), "lastError" = 'Another workspace has connected this address.' where "tenantId" = $1 and id = $2`, [row.tenantId, row.id]);
    return "WAITING";
  }
  forgetPortalHosts();
  return status;
}
export async function checkDomainNow(user: PortalUser, portalId: string, id: string) {
  const tenantId = await assertPortals(user, "full");
  const row = await loadDomain(tenantId, portalId, id), status = await checkDomain(row);
  if (status === "CONNECTED" && row.status !== "CONNECTED") await logPortal(undefined, user, tenantId, portalId, "ADDRESS_CONNECTED", null, { hostname: row.hostname, environment: row.environment });
  return listDomains(user, portalId);
}
export async function makeMainDomain(user: PortalUser, portalId: string, id: string) {
  const tenantId = await assertPortals(user, "full");
  const row = await loadDomain(tenantId, portalId, id);
  if (row.environment === "LIVE" && !isPortalAdmin(user)) throw new PortalError("Only a workspace admin can change the live addresses.", 403);
  if (row.status !== "CONNECTED") throw new PortalError("This address isn't connected yet. Links in messages would lead nowhere.", 409);
  await withTransaction({ id: user.id, tenantId }, async (tx) => {
    await execute(`update "PortalDomain" set "isMain" = false where "tenantId" = $1 and "portalId" = $2 and environment = $3 and "isMain"`, [tenantId, portalId, row.environment], tx);
    await execute(`update "PortalDomain" set "isMain" = true where "tenantId" = $1 and id = $2`, [tenantId, id], tx);
    await logPortal(tx, user, tenantId, portalId, "ADDRESS_MAIN", null, { hostname: row.hostname });
  });
  forgetPortalHosts();
  return listDomains(user, portalId);
}
export async function removeDomain(user: PortalUser, portalId: string, id: string) {
  const tenantId = await assertPortals(user, "full");
  const row = await loadDomain(tenantId, portalId, id);
  if (row.environment === "LIVE" && !isPortalAdmin(user)) throw new PortalError("Only a workspace admin can remove a live address.", 403);
  await withTransaction({ id: user.id, tenantId }, async (tx) => {
    await execute(`delete from "PortalDomain" where "tenantId" = $1 and id = $2`, [tenantId, id], tx);
    if (row.isMain) await execute(`update "PortalDomain" set "isMain" = true where id = (select id from "PortalDomain" where "tenantId" = $1 and "portalId" = $2 and environment = $3 order by (status = 'CONNECTED') desc, "createdAt" limit 1)`, [tenantId, portalId, row.environment], tx);
    await logPortal(tx, user, tenantId, portalId, "ADDRESS_REMOVED", null, { hostname: row.hostname });
  });
  forgetPortalHosts();
  return listDomains(user, portalId);
}

/** For the certificate question of the web server: an address of a portal whose records are there now. */
export async function mayHaveCertificate(hostname: string): Promise<boolean> {
  const row = await queryOneAsSystem<DomainRow>(`select d.* from "PortalDomain" d join "Tenant" t on t.id = d."tenantId" and t.status = 'ACTIVE' join "Portal" p on p.id = d."portalId" and p."tenantId" = d."tenantId" and p.status <> 'ARCHIVED' where d.hostname = $1 and d.status = 'CONNECTED'`, [hostname]);
  return !!row && checkBrandingDns({ domainHostname: row.hostname, domainToken: row.token }, true);
}
/** The worker: waiting ones often in their first days, connected ones once a day. */
export async function checkDueDomains(limit = 40): Promise<number> {
  const rows = await queryAsSystem<DomainRow>(
    `select * from "PortalDomain" where "checkedAt" is null or (status = 'WAITING' and "createdAt" > now() - interval '7 days' and "checkedAt" < now() - interval '10 minutes')
        or (status <> 'WAITING' and "checkedAt" < now() - case when "lastError" is null then interval '24 hours' else interval '1 hour' end) order by "checkedAt" nulls first limit $1`, [limit]);
  for (const row of rows) await runInWorkspace(row.tenantId, () => checkDomain(row)).catch(() => undefined);
  return rows.length;
}
