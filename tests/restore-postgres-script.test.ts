import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fakeVps, type FakeVps } from "./helpers/shell-stubs";

// Phase B B2-5 review: restores keep the dump's owners (crm_owner, unnatividya_app) and run as the admin.
const ENV = "POSTGRES_DB=crm\nPOSTGRES_USER=crm_admin\nPOSTGRES_ADMIN_USER=crm_admin\n";
const vpsList: FakeVps[] = [];
afterEach(() => { for (const vps of vpsList.splice(0)) rmSync(vps.root, { recursive: true, force: true }); });

function setup(opts: { restoreExit?: number; dbAdmin?: boolean } = {}) {
  const files: Record<string, string> = { ".env": ENV, "docker-compose.yml": "services: {}\n" };
  if (opts.dbAdmin) files[".env.db-admin"] = "POSTGRES_ADMIN_USER=crm_admin\n";
  const vps = fakeVps(["deploy/vps/scripts/restore-postgres.sh"], files);
  vpsList.push(vps);
  vps.stub("docker", `case "$*" in *pg_restore*) exit ${opts.restoreExit ?? 0} ;; esac\nexit 0`);
  const dump = join(vps.root, "crm.dump");
  writeFileSync(dump, "PGDMP");
  return { vps, dump };
}
const restoreCall = (vps: FakeVps) => vps.calls().find((call) => call.includes("pg_restore")) ?? "";

describe("restore-postgres.sh", () => {
  it("restores into production with the recorded owners, as the admin login, and points at the role check", () => {
    const { vps, dump } = setup({ dbAdmin: true });
    const run = vps.run("restore-postgres.sh", [dump, "crm"], { RESTORE_ALLOW_PRODUCTION_TARGET: "yes" });
    expect(run.status, run.stderr).toBe(0);
    expect(restoreCall(vps)).toContain("exec -T postgres pg_restore --clean --if-exists -U crm_admin -d crm /backups/crm.dump");
    expect(restoreCall(vps)).not.toContain("--no-owner");
    expect(vps.calls().some((call) => call.includes("revoke connect"))).toBe(false); // production keeps its grants
    expect(run.stdout).toContain("harden-db-roles.sh --check");
  });

  it("revokes PUBLIC CONNECT and TEMP on a scratch target", () => {
    const { vps, dump } = setup();
    const run = vps.run("restore-postgres.sh", [dump, "crm_scratch"]);
    expect(run.status, run.stderr).toBe(0);
    expect(vps.calls().some((call) => call.includes('revoke connect, temporary on database "crm_scratch" from public'))).toBe(true);
    expect(run.stdout).not.toContain("harden-db-roles.sh --check");
  });

  it("keeps the old --no-owner behaviour only with RESTORE_NO_OWNER=1", () => {
    const { vps, dump } = setup();
    expect(vps.run("restore-postgres.sh", [dump, "crm_scratch"], { RESTORE_NO_OWNER: "1" }).status).toBe(0);
    expect(restoreCall(vps)).toContain("--clean --if-exists --no-owner -U crm_admin");
  });

  it("explains a failed restore (missing roles) and exits non-zero", () => {
    const { vps, dump } = setup({ restoreExit: 1 });
    const run = vps.run("restore-postgres.sh", [dump, "crm_scratch"]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("RESTORE_NO_OWNER=1");
    expect(run.stderr).toContain("harden-db-roles.sh");
  });

  it("refuses production without the explicit opt-in, and odd database names", () => {
    const { vps, dump } = setup();
    expect(vps.run("restore-postgres.sh", [dump, "crm"]).status).toBe(1);
    expect(vps.run("restore-postgres.sh", [dump, 'x"; drop']).status).toBe(1);
    expect(readFileSync(vps.log, "utf8")).toBe("");
  });
});
