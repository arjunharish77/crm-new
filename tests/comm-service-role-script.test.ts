import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fakeVps, type FakeVps } from "./helpers/shell-stubs";

// Communications P1 WP-2: deploy/vps/scripts/comm-service-role.sh with a docker stub. The SQL itself
// is proven on real PostgreSQL by the harness and scripts/comm-p1-migration-roles-smoke.ts.
const APP_PW = "a".repeat(12) + "0123456789ab";
const ENV = ["POSTGRES_DB=crm", "POSTGRES_USER=crm_app", `DATABASE_URL=postgresql://crm_app:${APP_PW}@postgres:5432/crm`, ""].join("\n");
const DB_ADMIN = "POSTGRES_ADMIN_USER=crm_admin\nDIRECT_DATABASE_URL=postgresql://crm_owner:bbbbbbbbbbbb0123456789ab@postgres:5432/crm\n";

const vpsList: FakeVps[] = [];
afterEach(() => {
  for (const vps of vpsList.splice(0)) rmSync(vps.root, { recursive: true, force: true });
});

function setup(opts: { env?: string; dbAdmin?: string | null; verdict?: string; notMigrated?: boolean; applyExit?: number } = {}) {
  const files: Record<string, string> = { ".env": opts.env ?? ENV, "docker-compose.yml": "services: {}\n" };
  if (opts.dbAdmin !== null) files[".env.db-admin"] = opts.dbAdmin ?? DB_ADMIN;
  const vps = fakeVps(["deploy/vps/scripts/comm-service-role.sh"], files);
  vpsList.push(vps);
  mkdirSync(join(vps.vps, "sql"));
  for (const file of ["comm-service-role.sql", "comm-service-role-check.sql"]) cpSync(`deploy/vps/sql/${file}`, join(vps.vps, "sql", file));
  const stdinDir = join(vps.root, "stdin");
  mkdirSync(stdinDir);
  vps.stub(
    "docker",
    `n=$(ls "${stdinDir}" | wc -l | tr -d ' ')
cat > "${stdinDir}/$n.sql"
if grep -q 'read-only report on the communications service' "${stdinDir}/$n.sql"; then
  echo "ok    some check"
  ${opts.notMigrated ? `echo "info  schema comm is not migrated yet (migration 0172); the role exists and gets its grants when it runs"` : ""}
  echo "${opts.verdict ?? "READY"}"
  exit 0
fi
if grep -q 'comm-service-role: committed' "${stdinDir}/$n.sql"; then exit ${opts.applyExit ?? 0}; fi
exit 0`,
  );
  const stdins = () => readdirSync(stdinDir).sort((a, b) => parseInt(a) - parseInt(b)).map((file) => readFileSync(join(stdinDir, file), "utf8"));
  return { vps, stdins };
}
const PSQL = "exec -T postgres psql -X -v ON_ERROR_STOP=1 -U crm_admin -d crm -v service_role=comm_service -v app_role=crm_app -f -";

describe("comm-service-role.sh (P1 WP-2)", { timeout: 30_000 }, () => {
  it("applies the ops SQL as the admin, then checks; READY exits 0", () => {
    const { vps, stdins } = setup();
    const run = vps.run("comm-service-role.sh", []);
    expect(run.status, run.stderr).toBe(0);
    const inputs = stdins();
    expect(inputs).toHaveLength(2);
    expect(inputs[0]).toContain("comm-service-role: committed");
    expect(inputs[1]).toContain("read-only report on the communications service");
    for (const call of vps.calls()) expect(call).toContain(PSQL);
    expect(run.stdout).toMatch(/READY\n==> READY/);
  });

  it("before migration 0172 the role is created and the run still succeeds", () => {
    const { vps } = setup({ verdict: "NOT READY", notMigrated: true });
    const run = vps.run("comm-service-role.sh", []);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toMatch(/migration 0172 applies its grants/);
  });

  it("fails when the check is NOT READY after applying, or when the SQL fails", () => {
    expect(setup({ verdict: "NOT READY" }).vps.run("comm-service-role.sh", []).status).toBe(1);
    const failed = setup({ applyExit: 3 });
    const run = failed.vps.run("comm-service-role.sh", []);
    expect(run.status).toBe(1);
    expect(failed.vps.calls()).toHaveLength(1);
    expect(run.stderr).toMatch(/nothing was changed/);
  });

  it("--check is read-only: exit 0 when READY, 3 when not", () => {
    const ready = setup();
    expect(ready.vps.run("comm-service-role.sh", ["--check"]).status).toBe(0);
    expect(ready.stdins()).toHaveLength(1);
    expect(ready.stdins()[0]).not.toContain("comm-service-role: committed");
    expect(setup({ verdict: "NOT READY" }).vps.run("comm-service-role.sh", ["--check"]).status).toBe(3);
  });

  it("falls back to POSTGRES_ADMIN_USER in .env, then POSTGRES_USER (before the restricted-login release)", () => {
    const viaEnv = setup({ dbAdmin: null, env: ENV + "POSTGRES_ADMIN_USER=crm_admin\n" });
    viaEnv.vps.run("comm-service-role.sh", ["--check"]);
    expect(viaEnv.vps.calls()[0]).toContain("-U crm_admin");
    const legacy = setup({ dbAdmin: null });
    expect(legacy.vps.run("comm-service-role.sh", ["--check"]).status).toBe(0);
    expect(legacy.vps.calls()[0]).toContain("-U crm_app -d crm -v service_role=comm_service -v app_role=crm_app");
  });

  it("never passes or prints the app password", () => {
    const { vps } = setup();
    const run = vps.run("comm-service-role.sh", []);
    for (const text of [vps.calls().join("\n"), run.stdout, run.stderr]) expect(text).not.toContain(APP_PW);
  });

  it("refuses a service-role DATABASE_URL, a bad admin name and missing files", () => {
    const svc = setup({ env: ENV.replace("crm_app:", "comm_service:") });
    expect(svc.vps.run("comm-service-role.sh", ["--check"]).status).toBe(2);
    expect(svc.vps.calls()).toHaveLength(0);
    const badAdmin = setup({ dbAdmin: "POSTGRES_ADMIN_USER=Crm-Admin\n" });
    expect(badAdmin.vps.run("comm-service-role.sh", ["--check"]).status).toBe(2);
    const noDb = setup({ env: ENV.replace("POSTGRES_DB=crm\n", "") });
    expect(noDb.vps.run("comm-service-role.sh", []).status).toBe(2);
  });

  it("--enable-login needs an interactive terminal and a sane connection limit; nothing runs otherwise", () => {
    const { vps } = setup();
    const run = vps.run("comm-service-role.sh", ["--enable-login"]);
    expect(run.status).toBe(2);
    expect(run.stderr).toMatch(/interactive terminal/);
    for (const limit of ["0", "51", "abc", "-1", "05"]) expect(vps.run("comm-service-role.sh", ["--enable-login", "--connection-limit", limit]).status).toBe(2);
    expect(vps.run("comm-service-role.sh", ["--check", "--connection-limit", "7"]).status).toBe(2);
    expect(vps.run("comm-service-role.sh", ["--check", "--disable-login"]).status).toBe(2);
    expect(vps.run("comm-service-role.sh", ["--bogus"]).status).toBe(2);
    expect(vps.calls()).toHaveLength(0);
  });

  it("--disable-login sets NOLOGIN and ends the role's sessions, then checks", () => {
    const { vps, stdins } = setup();
    const run = vps.run("comm-service-role.sh", ["--disable-login"]);
    expect(run.status, run.stderr).toBe(0);
    expect(stdins()[0]).toContain(`alter role :"service_role" nologin;`);
    expect(stdins()[0]).toContain("pg_terminate_backend(pid)");
    expect(stdins()[1]).toContain("read-only report on the communications service");
  });
});
