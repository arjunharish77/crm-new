/** Local disposable-database check. Never uses a remote database or provider. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { getPool, closePool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { readWorkspaceBranding, saveWorkspaceBranding, setWorkspaceDomain, removeWorkspaceDomain } from "../src/lib/server/tenant-branding-write";
import { findPublicBrandingByKey, readPublishedBrandAsset, getOwnPublicBranding } from "../src/lib/server/tenant-branding-read";
import { deletePrivateFile } from "../src/lib/storage/file-storage";

async function main() {
  const database = new URL(process.env.DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1"].includes(database.hostname), "Local database required");
  assert.ok(process.env.FILE_STORAGE_ROOT, "Set a disposable FILE_STORAGE_ROOT");
  assert.equal(process.env.APP_URL, "https://app.unnatify.com", "Use the fixture's non-contacted platform URL");
  const pool = getPool();
  const suffix = randomUUID().replaceAll("-", "");
  const tenants = [randomUUID(), randomUUID()];
  const users = [randomUUID(), randomUUID()];
  const roles = [randomUUID(), randomUUID()];
  const platformUser = randomUUID();
  const platformRole = randomUUID();
  const auditFunction = `branding_audit_failure_${suffix}`;
  let checks = 0;
  const ok = (actual: unknown, label: string) => { assert.ok(actual, label); checks++; };
  const actor = (i: number) => ({ id: users[i], tenantId: tenants[i], roleId: roles[i] });
  const scope = <T>(i: number, work: () => Promise<T>) => runWithTenantContext({ tenantId: tenants[i], userId: users[i], roleId: roles[i] }, work);
  const image = await sharp({ create: { width: 300, height: 100, channels: 4, background: "#007234" } }).png().toBuffer();
  try {
    for (let i = 0; i < 2; i++) {
      await pool.query(`insert into "Tenant" (id,name,"updatedAt") values ($1,'Branding fixture',now())`, [tenants[i]]);
      await pool.query(`insert into "TenantConfig" (id,"tenantId","featureFlags") values ($1,$2,'{}')`, [randomUUID(), tenants[i]]);
      await pool.query(`insert into "Role" (id,"tenantId",name,permissions,"updatedAt") values ($1,$2,'Branding admin',$3,now())`, [roles[i], tenants[i], { modules: { admin: "full" } }]);
      await pool.query(`insert into "User" (id,"tenantId",email,name,password,"roleId","updatedAt") values ($1,$2,$3,'Branding tester','not-a-real-password',$4,now())`, [users[i], tenants[i], `${users[i]}@branding.invalid`, roles[i]]);
    }
    const initial = await scope(0, () => readWorkspaceBranding(actor(0)));
    ok(initial.revision === 0 && !initial.publicKey, "unconfigured workspace has no public identity");
    const saved = await scope(0, () => saveWorkspaceBranding(actor(0), { displayName: "UNext", revision: 0, removeLogo: false, removeMark: false, logo: image }));
    ok(saved.logoUrl && saved.publicKey && saved.revision === 1, "logo and public key saved together");
    const id = saved.logoUrl!.split("/").at(-1)!;
    const bytes = await readPublishedBrandAsset(saved.publicKey!, id);
    ok(bytes && (await sharp(bytes).metadata()).format === "png", "published reference serves a real sanitised PNG");
    const row = await findPublicBrandingByKey(saved.publicKey!);
    ok(row?.tenantId === tenants[0], "public key resolves its saved tenant");
    await assert.rejects(scope(0, () => saveWorkspaceBranding(actor(0), { displayName: "Stale", revision: 0, removeLogo: true, removeMark: false }))); checks++;
    ok((await scope(0, () => readWorkspaceBranding(actor(0)))).displayName === "UNext", "stale save preserves branding");
    const concurrent = await Promise.allSettled([0, 1].map(() => scope(0, () => saveWorkspaceBranding(actor(0), { displayName: "UNext", revision: saved.revision, removeLogo: false, removeMark: false }))));
    ok(concurrent.filter(result => result.status === "fulfilled").length === 1 && concurrent.filter(result => result.status === "rejected").length === 1, "concurrent saves cannot overwrite the same revision");
    await assert.rejects(scope(1, () => saveWorkspaceBranding({ ...actor(0), tenantId: tenants[1] }, { displayName: "Foreign", revision: 0, removeLogo: false, removeMark: false }))); checks++;
    ok(await scope(1, () => getOwnPublicBranding(tenants[1])) === null, "other tenant has no copied branding");
    if (process.env.ENFORCE_TENANT_RLS === "true") {
      ok(await scope(1, () => getOwnPublicBranding(tenants[0])) === null, "restricted SQL hides a foreign tenant even with its exact ID");
    }
    const other = await scope(1, () => saveWorkspaceBranding(actor(1), { displayName: "Other tenant", revision: 0, removeLogo: false, removeMark: false, logo: image }));
    const otherFile = other.logoUrl!.split("/").at(-1)!;
    ok(await readPublishedBrandAsset(saved.publicKey!, otherFile) === null, "a valid foreign file ID cannot be published under this tenant's public key");
    await assert.rejects(pool.query(`update "TenantBranding" set "logoFileId"=$1 where "tenantId"=$2`, [otherFile, tenants[0]])); checks++;
    const domain = `crm-${suffix}.example.com`;
    const added = await scope(0, () => setWorkspaceDomain(actor(0), domain));
    ok(added.domain?.state === "PENDING" && added.domain.dns.length === 2, "one pending domain has exact DNS instructions");
    await assert.rejects(scope(0, () => setWorkspaceDomain(actor(0), `other-${suffix}.example.com`))); checks++;
    await assert.rejects(scope(1, () => setWorkspaceDomain(actor(1), domain))); checks++;
    ok((await pool.query(`select count(*)::int as n from "TenantBranding" where "domainHostname"=$1`, [domain])).rows[0].n === 1, "hostname unique across tenants");
    await scope(0, () => removeWorkspaceDomain(actor(0), domain));
    ok(!(await scope(0, () => readWorkspaceBranding(actor(0)))).domain, "domain removal preserves workspace identity");
    await pool.query(`create function public.${auditFunction}() returns trigger language plpgsql as $$ begin if new."tenantId"='${tenants[0]}' and new.action='TENANT_BRANDING_UPDATED' then raise exception 'BRANDING_AUDIT_FIXTURE'; end if; return new; end $$`);
    await pool.query(`create trigger ${auditFunction} before insert on "AuditLog" for each row execute function public.${auditFunction}()`);
    const before = await scope(0, () => readWorkspaceBranding(actor(0)));
    await assert.rejects(scope(0, () => saveWorkspaceBranding(actor(0), { displayName: "Must roll back", revision: before.revision, removeLogo: false, removeMark: false, logo: image }))); checks++;
    ok((await scope(0, () => readWorkspaceBranding(actor(0)))).logoUrl === before.logoUrl, "audit failure rolls branding and file reference back together");
    ok((await pool.query(`select count(*)::int as n from "FileObject" where "tenantId"=$1`, [tenants[0]])).rows[0].n === 1, "no registered orphan after failed audit");
    await pool.query(`drop trigger ${auditFunction} on "AuditLog"`);
    await pool.query(`drop function public.${auditFunction}()`);
    const replaced = await scope(0, () => saveWorkspaceBranding(actor(0), { displayName: "UNext updated", revision: before.revision, removeLogo: false, removeMark: false, logo: image, mark: image }));
    ok(replaced.logoUrl !== saved.logoUrl && replaced.markUrl, "replacement and optional compact mark saved");
    ok(await readPublishedBrandAsset(saved.publicKey!, id) === null, "old published logo no longer resolves");
    await pool.query(`update "Role" set permissions='{}' where id=$1`, [roles[0]]);
    await assert.rejects(scope(0, () => readWorkspaceBranding(actor(0)))); checks++;
    await assert.rejects(scope(0, () => setWorkspaceDomain(actor(0), domain))); checks++;
    await pool.query(`update "Role" set permissions=$1 where id=$2`, [{ modules: { admin: "full" } }, roles[0]]);
    await assert.rejects(scope(0, () => saveWorkspaceBranding({ ...actor(0), isImpersonating: true }, { displayName: "Blocked", revision: replaced.revision, removeLogo: false, removeMark: false }))); checks++;
    const removed = await scope(0, () => saveWorkspaceBranding(actor(0), { displayName: "UNext updated", revision: replaced.revision, removeLogo: true, removeMark: true }));
    ok(!removed.logoUrl && !removed.markUrl, "both images can be removed without deleting tenant identity");
    ok((await pool.query(`select count(*)::int as n from "AuditLog" where "tenantId"=$1 and action like 'TENANT_%'`, [tenants[0]])).rows[0].n >= 5, "successful changes have required audit rows");
    // UI-20: a Super Admin may change any workspace's branding from the platform pages; saying so isn't enough.
    await pool.query(`insert into "Role" (id,"tenantId",name,permissions,"updatedAt") values ($1,null,'Branding platform fixture','{}',now())`, [platformRole]);
    await pool.query(`insert into "User" (id,"tenantId",email,name,password,"roleId","updatedAt") values ($1,null,$2,'Platform fixture','not-a-real-password',$3,now())`, [platformUser, `${platformUser}@branding.invalid`, platformRole]);
    const platform = { id: platformUser, tenantId: tenants[0], isPlatformAdmin: true, forPlatform: true };
    const platformScope = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId: tenants[0], userId: platformUser, roleId: null }, work);
    await assert.rejects(platformScope(() => readWorkspaceBranding(platform))); checks++;
    await pool.query(`insert into "PlatformAdmin" (id,"userId",permissions,"isActive","updatedAt") values ($1,$2,'{}',true,now())`, [randomUUID(), platformUser]);
    const seen = await platformScope(() => readWorkspaceBranding(platform));
    const byPlatform = await platformScope(() => saveWorkspaceBranding(platform, { displayName: "Set by platform", revision: seen.revision, removeLogo: false, removeMark: false, logo: image }));
    ok(byPlatform.displayName === "Set by platform" && byPlatform.logoUrl, "an active Super Admin can set another workspace's name and logo");
    ok((await platformScope(() => setWorkspaceDomain(platform, domain))).domain?.hostname === domain, "and its domain");
    ok((await pool.query(`select count(*)::int as n from "AuditLog" where "tenantId"=$1 and "userId"=$2`, [tenants[0], platformUser])).rows[0].n === 2, "the workspace's own audit log names the Super Admin");
    await assert.rejects(platformScope(() => readWorkspaceBranding({ ...platform, forPlatform: undefined }))); checks++;
    await pool.query(`update "PlatformAdmin" set "isActive"=false where "userId"=$1`, [platformUser]);
    await assert.rejects(platformScope(() => removeWorkspaceDomain(platform, domain))); checks++;
    console.log(`Tenant branding smoke passed: ${checks} checks; RLS=${process.env.ENFORCE_TENANT_RLS === "true"}.`);
  } finally {
    await pool.query(`drop trigger if exists ${auditFunction} on "AuditLog"`);
    await pool.query(`drop function if exists public.${auditFunction}()`);
    const files = await pool.query(`select "storageKey" from "FileObject" where "tenantId"=any($1::text[])`, [tenants]);
    await pool.query(`delete from "TenantBranding" where "tenantId"=any($1::text[])`, [tenants]);
    for (const table of ["FileObject", "AuditLog", "User", "Role", "TenantConfig"]) await pool.query(`delete from "${table}" where "tenantId"=any($1::text[])`, [tenants]);
    await pool.query(`delete from "PlatformAdmin" where "userId"=$1`, [platformUser]);
    await pool.query(`delete from "User" where id=$1`, [platformUser]);
    await pool.query(`delete from "Role" where id=$1`, [platformRole]);
    await pool.query(`delete from "Tenant" where id=any($1::text[])`, [tenants]);
    await Promise.all(files.rows.map(file => deletePrivateFile(file.storageKey)));
    await closePool();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
