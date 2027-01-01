import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fakeVps, type FakeVps } from "./helpers/shell-stubs";

// Phase B B2-4 (OPS-5): deploy.sh = check ledger -> (pending) backup -> stop web/worker -> migrate -> start.
// Stub binaries only: no Docker, AWS or server. Every docker call is logged with the CRM_VERSION that
// .env held at that moment, so the tests can tell which version each step ran against.

type Options = {
  pending?: boolean;
  ledger?: "drift" | "failed" | "unreachable";
  backupExit?: number;
  migrateExit?: number;
  upExit?: number;
  healthExit?: number;
  migrateService?: boolean;
  backupEnv?: boolean;
  dbAdminEnv?: boolean;
  pullExit?: number;
  /** Exit code of `docker image inspect` (LOCAL_IMAGE=1 path). */
  inspectExit?: number;
  configExit?: number;
  migrateSleep?: number;
  /** The worker's own last lines (scripts/worker.ts, worker-shutdown.ts). */
  workerLog?: string;
  stopWorkerExit?: number;
  env?: string;
  /** What the image probe answers: a G5 image (ships scripts/secrets-rewrap.ts), a pre-G5 image, or nothing. */
  image?: "g5" | "pre-g5" | "unreadable";
};

const vpsList: FakeVps[] = [];
afterEach(() => {
  for (const vps of vpsList.splice(0)) rmSync(vps.root, { recursive: true, force: true });
});

function setup(opts: Options = {}) {
  const files: Record<string, string> = { ".env": opts.env ?? "POSTGRES_DB=crm\nCRM_VERSION=sha-old\n", "docker-compose.yml": "services: {}\n" };
  if (opts.backupEnv !== false) files[".env.backup"] = "BACKUP_AGE_RECIPIENT=age1test\n";
  if (opts.dbAdminEnv) files[".env.db-admin"] = "POSTGRES_ADMIN_USER=crm_admin\n";
  const vps = fakeVps(["deploy/vps/scripts/deploy.sh"], files);
  vpsList.push(vps);
  const envFile = join(vps.vps, ".env");
  const version = `$(grep '^CRM_VERSION=' "${envFile}" | tail -1 | cut -d= -f2-)`;
  const lock = join(vps.vps, "backups/.offsite.lock");
  vps.stub(
    "docker",
    `printf '%s\\n' "  version=${version}" >> "${vps.log}"
args="$*"
case "$args" in
  *"config --services"*) ${opts.configExit ? `echo "yaml: line 3: bad indentation"; exit ${opts.configExit}` : `printf 'web\\nworker\\n'; ${opts.migrateService === false ? "" : "printf 'migrate\\n';"} exit 0`} ;;
  *" pull "*) exit ${opts.pullExit ?? 0} ;;
  *"image inspect "*) exit ${opts.inspectExit ?? 0} ;;
  *"secrets-rewrap.ts"*) ${opts.image === "g5" ? "echo G5_IMAGE" : opts.image === "unreadable" ? "exit 125" : "echo PRE_G5_IMAGE"} ;;
  *"check-migrations-applied.js"*)
    ${
      opts.ledger === "drift"
        ? `echo "Migration compatibility check failed (1 issue(s)):" >&2; echo "  - DRIFT: 0100_x.sql was applied but its content has since changed locally" >&2; exit 1`
        : opts.ledger === "failed"
          ? `echo "  - FAILED: 0170_x.sql previously failed to apply (canceling statement due to lock timeout)" >&2; echo "  - PENDING: 0171_y.sql has not been applied to this database" >&2; exit 1`
          : opts.ledger === "unreachable"
            ? `echo "Error: connect ECONNREFUSED 10.0.0.2:5432" >&2; exit 1`
            : opts.pending
              ? `echo "Migration compatibility check failed (2 issue(s)):" >&2; echo "  - PENDING: 0170_secret_access.sql has not been applied to this database" >&2; echo "  - PENDING: 0171_x.sql has not been applied to this database" >&2; exit 1`
              : `echo "Migration compatibility check passed. 170 migration file(s) all applied and unmodified."; exit 0`
    } ;;
  *"db-migrate-local.js --upgrade"*) if [ -d "${lock}" ]; then echo "  lock=held" >> "${vps.log}"; fi; ${opts.migrateSleep ? `sleep ${opts.migrateSleep};` : ""} exit ${opts.migrateExit ?? 0} ;;
  *" stop -t 120 worker") exit ${opts.stopWorkerExit ?? 0} ;;
  *" logs "*) printf '%s\\n' '${opts.workerLog ?? ""}' ;;
  *" up -d "*) exit ${opts.upExit ?? 0} ;;
  *"exec -T web node -e"*) exit ${opts.healthExit ?? 0} ;;
esac
exit 0`,
  );
  for (const [name, exit] of [["backup-offsite.sh", opts.backupExit ?? 0], ["backup-postgres.sh", 0]] as const) {
    const file = join(vps.vps, "scripts", name);
    writeFileSync(file, `#!/bin/bash\nprintf '%s\\n' "${name} $*" >> "${vps.log}"\nprintf '%s\\n' "  version=${version}" >> "${vps.log}"\nexit ${exit}\n`);
    chmodSync(file, 0o755);
  }
  return vps;
}

const idx = (calls: string[], needle: string | RegExp) => calls.findIndex((call) => (typeof needle === "string" ? call.includes(needle) : needle.test(call)));
const versionAfter = (calls: string[], needle: string | RegExp) => calls[idx(calls, needle) + 1];
const envVersion = (vps: FakeVps) => readFileSync(join(vps.vps, ".env"), "utf8").match(/CRM_VERSION=(.*)\n?$/)?.[1];
const history = (vps: FakeVps) => (existsSync(join(vps.vps, ".deploy-history")) ? readFileSync(join(vps.vps, ".deploy-history"), "utf8") : "");
const STOP = / stop web worker$/;
const STOP_WORKER = / stop -t 120 worker$/;
const MIGRATE = "run --rm --no-deps -T migrate node scripts/db-migrate-local.js --upgrade";
const UP = "up -d --no-deps --wait --wait-timeout 300 web worker";

describe("deploy.sh safe migration flow (OPS-5, B2-4)", { timeout: 30_000 }, () => {
  it("without pending migrations: no backup and no stop, then the quick swap", () => {
    const vps = setup({ pending: false });
    const run = vps.run("deploy.sh", ["sha-new"]);
    expect(run.status, run.stderr).toBe(0);
    const calls = vps.calls();
    expect(calls.some((call) => call.includes("backup-offsite.sh"))).toBe(false);
    expect(idx(calls, STOP)).toBe(-1);
    expect(idx(calls, "db-migrate-local.js")).toBe(-1);
    expect(versionAfter(calls, "run --rm --no-deps -T migrate node scripts/check-migrations-applied.js")).toBe("  version=sha-new");
    expect(idx(calls, UP)).toBeGreaterThan(idx(calls, "check-migrations-applied.js"));
    expect(envVersion(vps)).toBe("sha-new");
    expect(history(vps)).toMatch(/ sha-new no-migrations\n$/);
  });

  it("with pending migrations: backup (of the running version), then stop, then migrate, then start", () => {
    const vps = setup({ pending: true });
    const run = vps.run("deploy.sh", ["sha-new"]);
    expect(run.status, run.stderr).toBe(0);
    const calls = vps.calls();
    const backup = idx(calls, "backup-offsite.sh --label predeploy --tag sha-new");
    expect(backup).toBeGreaterThan(idx(calls, "check-migrations-applied.js"));
    expect(calls[backup + 1]).toBe("  version=sha-old");
    expect(backup).toBeLessThan(idx(calls, STOP));
    expect(idx(calls, STOP)).toBeLessThan(idx(calls, MIGRATE));
    expect(versionAfter(calls, MIGRATE)).toBe("  version=sha-new");
    expect(idx(calls, MIGRATE)).toBeLessThan(idx(calls, UP));
    expect(run.stdout).toContain("Pending migrations: 0170_secret_access.sql 0171_x.sql");
    expect(envVersion(vps)).toBe("sha-new");
    expect(history(vps)).toMatch(/ sha-new migrated\n$/);
  });

  // OPS-07 (January 2027 audit): running jobs get up to 120 seconds, and web keeps answering meanwhile.
  it.each([["without", false], ["with", true]])("%s pending migrations: the worker stops first, with time for its jobs, while web still runs", (_name, pending) => {
    const vps = setup({ pending, workerLog: '{"level":"info","msg":"worker.stopped","running":3,"unfinished":1}' });
    const run = vps.run("deploy.sh", ["sha-new"]);
    expect(run.status, run.stderr).toBe(0);
    const calls = vps.calls();
    expect(calls.filter((call) => STOP_WORKER.test(call))).toHaveLength(1);
    expect(idx(calls, STOP_WORKER)).toBeGreaterThan(idx(calls, "check-migrations-applied.js"));
    expect(idx(calls, STOP_WORKER)).toBeLessThan(idx(calls, pending ? STOP : UP));
    expect(run.stdout.match(/Jobs running when the worker stopped.*/g)).toEqual(["Jobs running when the worker stopped: 3 (not finished in time: 1; the new worker starts those again)"]);
  });

  it("says only the number when every job finished, and nothing when the old worker didn't write it", () => {
    const all = setup({ workerLog: '{"level":"info","msg":"worker.stopped","running":2,"unfinished":0}' });
    expect(all.run("deploy.sh", ["sha-new"]).stdout).toMatch(/Jobs running when the worker stopped: 2\n/);
    const old = setup({ workerLog: "[worker] shutting down" });
    const run = old.run("deploy.sh", ["sha-new"]);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).not.toContain("Jobs running");
  });

  it("starts the previous version again when the worker can't be stopped", () => {
    const vps = setup({ stopWorkerExit: 1 });
    const run = vps.run("deploy.sh", ["sha-new"]);
    expect(run.status).not.toBe(0);
    expect(envVersion(vps)).toBe("sha-old");
    expect(versionAfter(vps.calls(), UP)).toBe("  version=sha-old");
  });

  it("aborts before stopping anything when the backup fails", () => {
    const vps = setup({ pending: true, backupExit: 5 });
    const run = vps.run("deploy.sh", ["sha-new"]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("pre-deploy backup failed (exit 5");
    const calls = vps.calls();
    expect(idx(calls, STOP)).toBe(-1);
    expect(idx(calls, "db-migrate-local.js")).toBe(-1);
    expect(idx(calls, UP)).toBe(-1);
    expect(envVersion(vps)).toBe("sha-old");
    expect(history(vps)).toBe("");
  });

  it("aborts with a clear message when off-server backups aren't set up", () => {
    const vps = setup({ pending: true, backupEnv: false });
    const run = vps.run("deploy.sh", ["sha-new"]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(".env.backup is missing");
    expect(run.stderr).toContain("PREDEPLOY_BACKUP=local");
    expect(idx(vps.calls(), STOP)).toBe(-1);
    expect(envVersion(vps)).toBe("sha-old");
  });

  it("takes an on-server dump instead with PREDEPLOY_BACKUP=local", () => {
    const vps = setup({ pending: true, backupEnv: false });
    const run = vps.run("deploy.sh", ["sha-new"], { PREDEPLOY_BACKUP: "local" });
    expect(run.status, run.stderr).toBe(0);
    const calls = vps.calls();
    expect(idx(calls, "backup-postgres.sh")).toBeGreaterThan(-1);
    expect(idx(calls, "backup-postgres.sh")).toBeLessThan(idx(calls, STOP));
    expect(idx(calls, "backup-offsite.sh")).toBe(-1);
  });

  it("skips the backup only with SKIP_PREDEPLOY_BACKUP=1, and still stops and migrates", () => {
    const vps = setup({ pending: true });
    const run = vps.run("deploy.sh", ["sha-new"], { SKIP_PREDEPLOY_BACKUP: "1" });
    expect(run.status, run.stderr).toBe(0);
    const calls = vps.calls();
    expect(idx(calls, "backup-offsite.sh")).toBe(-1);
    expect(idx(calls, STOP)).toBeLessThan(idx(calls, MIGRATE));
  });

  it("starts the previous version again when migrations fail", () => {
    const vps = setup({ pending: true, migrateExit: 1 });
    const run = vps.run("deploy.sh", ["sha-new"]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("Migrations failed; the previous version was started again");
    const calls = vps.calls();
    expect(idx(calls, UP)).toBeGreaterThan(idx(calls, MIGRATE));
    expect(versionAfter(calls, UP)).toBe("  version=sha-old");
    expect(envVersion(vps)).toBe("sha-old");
    expect(history(vps)).toBe("");
  });

  it("starts web and worker again even when redeploying the same version fails mid-migration", () => {
    const vps = setup({ pending: true, migrateExit: 1, env: "POSTGRES_DB=crm\nCRM_VERSION=latest\n" });
    const run = vps.run("deploy.sh", ["latest"]);
    expect(run.status).toBe(1);
    expect(idx(vps.calls(), UP)).toBeGreaterThan(idx(vps.calls(), MIGRATE));
  });

  it("reverts to the previous version when the new one isn't healthy after migrating", () => {
    const vps = setup({ pending: true, healthExit: 1 });
    const run = vps.run("deploy.sh", ["sha-new"]);
    expect(run.status).toBe(1);
    const calls = vps.calls();
    const ups = calls.map((call, i) => (call.includes(UP) ? calls[i + 1] : null)).filter(Boolean);
    expect(ups).toEqual(["  version=sha-new", "  version=sha-old"]);
    expect(envVersion(vps)).toBe("sha-old");
  });

  it("stops on a drift ledger entry without touching the running version", () => {
    const vps = setup({ ledger: "drift" });
    const run = vps.run("deploy.sh", ["sha-new"]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("Migration ledger problem:");
    const calls = vps.calls();
    expect(idx(calls, "backup-offsite.sh")).toBe(-1);
    expect(idx(calls, STOP)).toBe(-1);
    expect(idx(calls, "db-migrate-local.js")).toBe(-1);
    expect(idx(calls, UP)).toBe(-1);
    expect(envVersion(vps)).toBe("sha-old");
  });

  it("retries a migration that FAILED on an earlier run instead of blocking every later deploy", () => {
    const vps = setup({ ledger: "failed" });
    const run = vps.run("deploy.sh", ["sha-new"]);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("failed on an earlier run and will be retried: 0170_x.sql");
    expect(run.stdout).toContain("canceling statement due to lock timeout");
    expect(run.stdout).toContain("Pending migrations: 0170_x.sql 0171_y.sql");
    const calls = vps.calls();
    expect(idx(calls, "backup-offsite.sh")).toBeLessThan(idx(calls, STOP));
    expect(idx(calls, MIGRATE)).toBeGreaterThan(idx(calls, STOP));
    expect(history(vps)).toMatch(/ sha-new migrated\n$/);
  });

  it("holds the backup lock from after the backup through the migration, then releases it", () => {
    const vps = setup({ pending: true });
    const run = vps.run("deploy.sh", ["sha-new"]);
    expect(run.status, run.stderr).toBe(0);
    const calls = vps.calls();
    expect(calls[idx(calls, MIGRATE) + 1]).toBe("  version=sha-new");
    expect(calls).toContain("  lock=held");
    expect(existsSync(join(vps.vps, "backups/.offsite.lock"))).toBe(false);
  });

  it("aborts before stopping anything when a backup run holds the lock", () => {
    const vps = setup({ pending: true });
    mkdirSync(join(vps.vps, "backups/.offsite.lock"), { recursive: true });
    const run = vps.run("deploy.sh", ["sha-new"]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("A backup run holds");
    expect(idx(vps.calls(), STOP)).toBe(-1);
    expect(existsSync(join(vps.vps, "backups/.offsite.lock"))).toBe(true); // someone else's lock stays
    expect(envVersion(vps)).toBe("sha-old");
  });

  it("releases the lock when migrations fail", () => {
    const vps = setup({ pending: true, migrateExit: 1 });
    expect(vps.run("deploy.sh", ["sha-new"]).status).toBe(1);
    expect(existsSync(join(vps.vps, "backups/.offsite.lock"))).toBe(false);
  });

  it("starts the previous version again when interrupted after web and worker were stopped", async () => {
    const vps = setup({ pending: true, migrateSleep: 2 });
    const child = spawn("/bin/bash", [join(vps.vps, "scripts", "deploy.sh"), "sha-new"], {
      env: { PATH: `${vps.bin}:/usr/bin:/bin`, HOME: vps.root } as unknown as NodeJS.ProcessEnv,
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    const deadline = Date.now() + 15_000;
    while (!vps.calls().some((call) => call.includes("db-migrate-local.js")) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    child.kill("SIGHUP");
    const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
    expect(status).toBe(1);
    expect(stderr).toContain("Interrupted by a signal");
    const calls = vps.calls();
    expect(versionAfter(calls, UP)).toBe("  version=sha-old");
    expect(envVersion(vps)).toBe("sha-old");
    expect(existsSync(join(vps.vps, "backups/.offsite.lock"))).toBe(false);
  });

  it("does nothing else when the pull fails (no restart of the running version)", () => {
    const vps = setup({ pending: true, pullExit: 1 });
    const run = vps.run("deploy.sh", ["sha-new"]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("Couldn't pull sha-new; nothing was changed");
    expect(idx(vps.calls(), UP)).toBe(-1);
    expect(idx(vps.calls(), "check-migrations-applied.js")).toBe(-1);
    expect(envVersion(vps)).toBe("sha-old");
  });

  it("LOCAL_IMAGE=1 uses an image built on this server: no pull, then the normal backup/stop/migrate/start flow", () => {
    const vps = setup({ pending: true, pullExit: 1 });
    const run = vps.run("deploy.sh", ["sha-new"], { LOCAL_IMAGE: "1" });
    expect(run.status, run.stderr).toBe(0);
    const calls = vps.calls();
    expect(idx(calls, " pull ")).toBe(-1);
    expect(idx(calls, "image inspect unnatify-crm:sha-new")).toBeGreaterThan(-1);
    expect(idx(calls, "backup-offsite.sh")).toBeGreaterThan(-1);
    expect(idx(calls, MIGRATE)).toBeGreaterThan(idx(calls, STOP));
    expect(idx(calls, UP)).toBeGreaterThan(idx(calls, MIGRATE));
    expect(envVersion(vps)).toBe("sha-new");
  });

  it("LOCAL_IMAGE=1 stops before anything changes when that image isn't on the server", () => {
    const vps = setup({ pending: true, inspectExit: 1 });
    const run = vps.run("deploy.sh", ["sha-new"], { LOCAL_IMAGE: "1" });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("LOCAL_IMAGE=1 but unnatify-crm:sha-new isn't on this server");
    expect(idx(vps.calls(), STOP)).toBe(-1);
    expect(idx(vps.calls(), "check-migrations-applied.js")).toBe(-1);
    expect(envVersion(vps)).toBe("sha-old");
  });

  it("aborts when docker compose config fails instead of guessing the migration service", () => {
    const vps = setup({ pending: true, configExit: 15 });
    const run = vps.run("deploy.sh", ["sha-new"]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("docker compose config failed");
    expect(idx(vps.calls(), "check-migrations-applied.js")).toBe(-1);
  });

  it("aborts when .env.db-admin exists but the compose file has no migrate service", () => {
    const vps = setup({ pending: true, migrateService: false, dbAdminEnv: true });
    const run = vps.run("deploy.sh", ["sha-new"]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("no 'migrate' service");
    expect(idx(vps.calls(), "check-migrations-applied.js")).toBe(-1);
    expect(envVersion(vps)).toBe("sha-old");
  });

  it("stops when the ledger can't be read at all", () => {
    const vps = setup({ ledger: "unreachable" });
    const run = vps.run("deploy.sh", ["sha-new"]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("Couldn't read the migration ledger");
    expect(idx(vps.calls(), STOP)).toBe(-1);
    expect(envVersion(vps)).toBe("sha-old");
  });

  it("SKIP_MIGRATE=1 (rollback.sh) skips the check, backup and migration", () => {
    const vps = setup({ pending: true });
    const run = vps.run("deploy.sh", ["sha-new"], { SKIP_MIGRATE: "1" });
    expect(run.status, run.stderr).toBe(0);
    const calls = vps.calls();
    expect(idx(calls, "check-migrations-applied.js")).toBe(-1);
    expect(idx(calls, "backup-offsite.sh")).toBe(-1);
    expect(idx(calls, STOP)).toBe(-1);
    expect(history(vps)).toMatch(/ sha-new migrations-skipped\n$/);
  });

  it("uses the web service for migrations until docker-compose.yml has a migrate service", () => {
    const vps = setup({ pending: true, migrateService: false });
    const run = vps.run("deploy.sh", ["sha-new"]);
    expect(run.status, run.stderr).toBe(0);
    const calls = vps.calls();
    expect(idx(calls, "run --rm --no-deps -T web node scripts/check-migrations-applied.js")).toBeGreaterThan(-1);
    expect(idx(calls, "run --rm --no-deps -T web node scripts/db-migrate-local.js --upgrade")).toBeGreaterThan(-1);
    expect(run.stdout).toContain("no 'migrate' service");
  });

  it("refuses a G5 image when CRM_SECRET_KEYRING_HOST_FILE isn't set, before anything is stopped or migrated (G5 review M6)", () => {
    const vps = setup({ pending: true, image: "g5" });
    const run = vps.run("deploy.sh", ["sha-new"]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("CRM_SECRET_KEYRING_HOST_FILE is not set");
    const calls = vps.calls();
    expect(calls.find((call) => call.includes("secrets-rewrap.ts"))).toMatch(/^docker run --rm --network none --entrypoint sh unnatify-crm:sha-new -c /);
    expect(idx(calls, "check-migrations-applied.js")).toBe(-1);
    expect(idx(calls, STOP)).toBe(-1);
    expect(idx(calls, UP)).toBe(-1);
    expect(envVersion(vps)).toBe("sha-old");
  });

  it("deploys a G5 image when the keyring host file is configured, probing the configured image name", () => {
    const vps = setup({ pending: false, image: "g5", env: "POSTGRES_DB=crm\nCRM_IMAGE=ghcr.io/example/crm\nCRM_SECRET_KEYRING_HOST_FILE=/opt/unnatify-secrets/crm/secret_keyring\nCRM_VERSION=sha-old\n" });
    const run = vps.run("deploy.sh", ["sha-new"]);
    expect(run.status, run.stderr).toBe(0);
    expect(vps.calls().find((call) => call.includes("secrets-rewrap.ts"))).toContain(" ghcr.io/example/crm:sha-new ");
    expect(history(vps)).toMatch(/ sha-new no-migrations\n$/);
  });

  it("stops when the image can't be inspected for the keyring requirement", () => {
    const vps = setup({ pending: true, image: "unreadable" });
    const run = vps.run("deploy.sh", ["sha-new"]);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("Couldn't inspect unnatify-crm:sha-new");
    expect(idx(vps.calls(), STOP)).toBe(-1);
    expect(envVersion(vps)).toBe("sha-old");
  });

  it("keeps the deploy history readable by rollback.sh (version in field 2)", () => {
    const vps = setup({ pending: true });
    vps.run("deploy.sh", ["sha-new"]);
    expect(history(vps).trim().split(" ")[1]).toBe("sha-new");
  });
});
