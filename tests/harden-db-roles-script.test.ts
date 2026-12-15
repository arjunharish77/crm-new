import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fakeVps, type FakeVps } from "./helpers/shell-stubs";

// Phase B B2-5: deploy/vps/scripts/harden-db-roles.sh, with a docker stub. The SQL itself is proven
// on real databases by scripts/db-restricted-login-smoke.ts and the B2-5 rehearsal.

const APP_PW = "a".repeat(12) + "0123456789ab"; // 24 URL-safe characters
const OWNER_PW = "b".repeat(12) + "0123456789ab";
const ENV = [
  "POSTGRES_DB=crm",
  "POSTGRES_USER=crm_admin",
  `DATABASE_URL=postgresql://crm_app:${APP_PW}@postgres:5432/crm`,
  `DIRECT_DATABASE_URL=postgresql://crm_app:${APP_PW}@postgres:5432/crm`,
  "UNNATIVIDYA_POSTGRES_DB=unnatividya",
  "UNNATIVIDYA_POSTGRES_USER=unnatividya_app",
  "",
].join("\n");
const DB_ADMIN = `POSTGRES_ADMIN_USER=crm_admin\nDIRECT_DATABASE_URL=postgresql://crm_owner:${OWNER_PW}@postgres:5432/crm\n`;

const vpsList: FakeVps[] = [];
afterEach(() => {
  for (const vps of vpsList.splice(0)) rmSync(vps.root, { recursive: true, force: true });
});

function setup(opts: { env?: string; dbAdmin?: string | null; afterVerdict?: string; hardenExit?: number } = {}) {
  const files: Record<string, string> = { ".env": opts.env ?? ENV, "docker-compose.yml": "services: {}\n" };
  if (opts.dbAdmin !== null) files[".env.db-admin"] = opts.dbAdmin ?? DB_ADMIN;
  const vps = fakeVps(["deploy/vps/scripts/harden-db-roles.sh"], files);
  vpsList.push(vps);
  mkdirSync(join(vps.vps, "sql"));
  for (const file of ["check-db-roles.sql", "harden-db-roles.sql", "harden-db-roles-rollback.sql"]) cpSync(`deploy/vps/sql/${file}`, join(vps.vps, "sql", file));
  const stdinDir = join(vps.root, "stdin");
  mkdirSync(stdinDir);
  // Each call's stdin is kept as stdin/<n>.sql. A check returns NOT HARDENED the first time
  // (before), then afterVerdict.
  vps.stub(
    "docker",
    `n=$(ls "${stdinDir}" | wc -l | tr -d ' ')
cat > "${stdinDir}/$n.sql"
if grep -q 'read-only report' "${stdinDir}/$n.sql"; then
  echo "ok    some check"
  if [ "$n" = 0 ]; then echo "NOT HARDENED"; else echo "${opts.afterVerdict ?? "HARDENED"}"; fi
  exit 0
fi
if grep -q 'harden-db-roles: committed' "${stdinDir}/$n.sql"; then exit ${opts.hardenExit ?? 0}; fi
exit 0`,
  );
  const stdins = () => readdirSync(stdinDir).sort((a, b) => parseInt(a) - parseInt(b)).map((file) => readFileSync(join(stdinDir, file), "utf8"));
  return { vps, stdins };
}

describe("harden-db-roles.sh (B2-5)", { timeout: 30_000 }, () => {
  it("checks, hardens with the env files' logins, then checks again", () => {
    const { vps, stdins } = setup();
    const run = vps.run("harden-db-roles.sh", []);
    expect(run.status, run.stderr).toBe(0);
    const inputs = stdins();
    expect(inputs).toHaveLength(3);
    expect(inputs[0]).toContain("read-only report");
    expect(inputs[1]).toMatch(new RegExp(`^\\\\set app_password '${APP_PW}'\\n\\\\set owner_password '${OWNER_PW}'\\n`));
    expect(inputs[1]).toContain("harden-db-roles: committed");
    expect(inputs[2]).toContain("read-only report");
    const calls = vps.calls();
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(call).toContain("exec -T postgres psql -X -v ON_ERROR_STOP=1 -U crm_admin -d crm -v app_role=crm_app -v owner_role=crm_owner -v admin_role=crm_admin -v website_db=unnatividya -v website_role=unnatividya_app -f -");
    }
    expect(run.stdout).toMatch(/HARDENED\n==> HARDENED/);
  });

  it("never puts a password on a command line or in its output", () => {
    const { vps } = setup();
    const run = vps.run("harden-db-roles.sh", []);
    for (const text of [vps.calls().join("\n"), run.stdout, run.stderr]) {
      expect(text).not.toContain(APP_PW);
      expect(text).not.toContain(OWNER_PW);
    }
  });

  it("fails when the final check doesn't say HARDENED, and points at --rollback", () => {
    const { vps } = setup({ afterVerdict: "NOT HARDENED" });
    const run = vps.run("harden-db-roles.sh", []);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("--rollback");
  });

  it("stops when the SQL fails, saying nothing changed", () => {
    const { vps, stdins } = setup({ hardenExit: 3 });
    const run = vps.run("harden-db-roles.sh", []);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("nothing was changed");
    expect(stdins()).toHaveLength(2);
  });

  it.each([
    ["no admin login", ENV, `DIRECT_DATABASE_URL=postgresql://crm_owner:${OWNER_PW}@postgres:5432/crm\n`, "POSTGRES_ADMIN_USER is not set"],
    ["the admin login is the app login", ENV, DB_ADMIN.replace("POSTGRES_ADMIN_USER=crm_admin", "POSTGRES_ADMIN_USER=crm_app"), "is the app login"],
    ["no owner URL", ENV, "POSTGRES_ADMIN_USER=crm_admin\n", "DIRECT_DATABASE_URL (the owner login"],
    ["the owner in .env", ENV.replace(`DIRECT_DATABASE_URL=postgresql://crm_app:${APP_PW}`, `DIRECT_DATABASE_URL=postgresql://crm_owner:${OWNER_PW}`), DB_ADMIN, "ml-service reads it first"],
    ["a short app password", ENV.replaceAll(APP_PW, "short"), DB_ADMIN, "crm_app's password"],
    ["a password with URL-unsafe characters", ENV, DB_ADMIN.replace(OWNER_PW, `${OWNER_PW}@x`), "password"],
    ["the same password twice", ENV, DB_ADMIN.replace(OWNER_PW, APP_PW), "must differ"],
    ["the .env.example placeholder for crm_app", ENV.replaceAll(APP_PW, "replace-with-a-long-random-password"), DB_ADMIN, "not the placeholder"],
    ["the db-admin.env.example placeholder for crm_owner", ENV, DB_ADMIN.replace(OWNER_PW, "replace-with-openssl-rand-hex-24"), "not the placeholder"],
    ["another database in DATABASE_URL", ENV.replace("@postgres:5432/crm\nDIRECT", "@postgres:5432/other\nDIRECT"), DB_ADMIN, "names database 'other'"],
  ])("refuses %s before touching the database", (_label, env, dbAdmin, message) => {
    const { vps, stdins } = setup({ env, dbAdmin });
    const run = vps.run("harden-db-roles.sh", []);
    expect(run.status).toBe(2);
    expect(run.stderr).toContain(message);
    expect(stdins()).toHaveLength(0);
  });

  it("--rollback runs the rollback file (no passwords) and reports", () => {
    const { vps, stdins } = setup({ afterVerdict: "NOT HARDENED" });
    const run = vps.run("harden-db-roles.sh", ["--rollback"]);
    expect(run.status, run.stderr).toBe(0);
    const inputs = stdins();
    expect(inputs[0]).toContain("harden-db-roles-rollback: committed");
    expect(inputs[0]).not.toContain("\\set app_password");
    expect(inputs[1]).toContain("read-only report");
    expect(run.stdout).toContain("Keep the current .env");
  });

  it("--check exits 0 when HARDENED and 3 when not; it may use POSTGRES_USER before .env.db-admin exists", () => {
    const before = setup({ dbAdmin: null });
    expect(before.vps.run("harden-db-roles.sh", ["--check"]).status).toBe(3);
    expect(before.vps.calls()[0]).toContain("-U crm_admin -d crm");
    const hardened = setup();
    hardened.vps.run("harden-db-roles.sh", ["--check"]); // the stub's first check says NOT HARDENED
    expect(hardened.vps.run("harden-db-roles.sh", ["--check"]).status).toBe(0);
  });

  it("rejects unknown arguments", () => {
    const { vps } = setup();
    expect(vps.run("harden-db-roles.sh", ["--force"]).status).toBe(2);
  });
});
