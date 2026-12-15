import { describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fakeVps } from "./helpers/shell-stubs";

// deploy/vps/scripts/check-upgrade-env.py: the G5 warnings (Communications P0 group 5). It reads
// deploy/vps/.env and docker-compose.yml next to its own folder, so both are copied into a fake VPS.
// Warnings never fail the check and never print a value. Dummy values only.
const SCRIPT = "deploy/vps/scripts/check-upgrade-env.py";
const COMPOSE = readFileSync("deploy/vps/docker-compose.yml", "utf8");
const MASTER = "master-dummy-value-0123456789abcdef0123456789";
const uid = process.getuid ? process.getuid() : 0;

const BASE: Record<string, string> = {
  APP_DOMAIN: "app.example.test", API_DOMAIN: "api.example.test", ACME_EMAIL: "ops@example.test",
  POSTGRES_DB: "crm", POSTGRES_USER: "crm_app", POSTGRES_PASSWORD: "pg-dummy-password",
  REDIS_PASSWORD: "redis-dummy-password", DATABASE_URL: "postgresql://crm_app:pg-dummy-password@postgres:5432/crm",
  DIRECT_DATABASE_URL: "postgresql://crm_app:pg-dummy-password@postgres:5432/crm", REDIS_URL: "redis://:redis-dummy-password@redis:6379",
  JWT_SECRET: "jwt-dummy-value-0123456789abcdef0123456789", ML_SERVICE_SECRET: "ml-dummy-value-0123456789abcdef0123456789",
  MARKETPLACE_SECRET_ENCRYPTION_KEY: MASTER, NODE_ENV: "production",
};

function check(overrides: Record<string, string | null> = {}) {
  const values: Record<string, string> = { ...BASE };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) delete values[key];
    else values[key] = value;
  }
  const env = Object.entries(values).map(([key, value]) => `${key}=${value}`).join("\n") + "\n";
  const vps = fakeVps([SCRIPT], { ".env": env, "docker-compose.yml": COMPOSE });
  const run = () => spawnSync("python3", [join(vps.vps, "scripts/check-upgrade-env.py")], {
    env: { PATH: "/usr/bin:/bin", HOME: vps.root } as unknown as NodeJS.ProcessEnv,
    encoding: "utf8",
  });
  return { vps, values, run };
}

const warnings = (stdout: string) => stdout.split("\n").filter((line) => line.startsWith("WARN: "));

function expectNoValues(text: string, values: Record<string, string>) {
  for (const key of ["JWT_SECRET", "ML_SERVICE_SECRET", "MARKETPLACE_SECRET_ENCRYPTION_KEY", "POSTGRES_PASSWORD", "AWS_SECRET_ACCESS_KEY"]) {
    if (values[key]) expect(text).not.toContain(values[key]);
  }
}

// A secrets folder (0700) holding one file with the given mode; returns the file path.
function secretFile(root: string, name: string, body: string, mode = 0o400) {
  const dir = join(root, "opt/unnatify-secrets/crm");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const file = join(dir, name);
  writeFileSync(file, body, { mode: 0o600 });
  chmodSync(file, mode);
  return file;
}

describe("check-upgrade-env.py G5 warnings", () => {
  it("a clean env with distinct secrets and no secret files warns only that the G5 keyring is not configured (review M6)", () => {
    const { run } = check();
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    expect(warnings(result.stdout)).toEqual([
      "WARN: CRM_SECRET_KEYRING_HOST_FILE is not set: CRM images with the G5 secret keyring will not start and deploy.sh refuses to deploy them. Create the keyring first (SECRET_KEYS.md, keyring-init.sh).",
    ]);
    expect(result.stdout).toContain("Required environment keys are present");
  });

  it("warns (without failing) when ML_SERVICE_SECRET equals JWT_SECRET and the master key", () => {
    const { run, values } = check({ JWT_SECRET: MASTER, ML_SERVICE_SECRET: MASTER, FILE_DOWNLOAD_SIGNING_SECRET: MASTER });
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    const lines = warnings(result.stdout);
    expect(lines).toContain("WARN: ML_SERVICE_SECRET has the same value as JWT_SECRET. Give it its own random value (SECRET_KEYS.md section 6).");
    expect(lines).toContain("WARN: ML_SERVICE_SECRET has the same value as MARKETPLACE_SECRET_ENCRYPTION_KEY. Give it its own random value (SECRET_KEYS.md section 6).");
    expect(lines.some((line) => line.includes("share the master key's value: FILE_DOWNLOAD_SIGNING_SECRET, JWT_SECRET."))).toBe(true);
    expectNoValues(result.stdout + result.stderr, values);
  });

  it("warns when the keyring host file is configured but missing", () => {
    const { run, vps } = check();
    const missing = join(vps.root, "opt/unnatify-secrets/crm/secret_keyring");
    mkdirSync(join(vps.root, "opt/unnatify-secrets/crm"), { recursive: true, mode: 0o700 });
    writeFileSync(join(vps.vps, ".env"), readFileSync(join(vps.vps, ".env"), "utf8") + `CRM_SECRET_KEYRING_HOST_FILE=${missing}\n`);
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    expect(warnings(result.stdout).some((line) => line.includes(`CRM_SECRET_KEYRING_HOST_FILE is set but ${missing} does not exist`))).toBe(true);
  });

  it("warns about the keyring file's mode and owner, and .env lines holding keyring material", () => {
    const { run, vps, values } = check({ MARKETPLACE_SECRET_ENCRYPTION_KEY: null, JWT_SECRET: MASTER });
    const ring = { current: "k202612", keys: { k202612: { key: Buffer.alloc(32, 9).toString("base64"), created: "2026-12-13" } }, legacyV1: MASTER };
    const file = secretFile(vps.root, "secret_keyring", JSON.stringify(ring), 0o440);
    writeFileSync(join(vps.vps, ".env"), readFileSync(join(vps.vps, ".env"), "utf8") + `CRM_SECRET_KEYRING_HOST_FILE=${file}\nSECRET_WRITE_FORMAT=v2\n`);
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    const lines = warnings(result.stdout);
    expect(lines).toContain(`WARN: The keyring file ${file} has mode 440; expected 400.`);
    if (uid !== 1001) expect(lines.some((line) => line.includes(`is owned by uid ${uid}; expected 1001`))).toBe(true);
    expect(lines).toContain("WARN: These .env keys hold keyring key material: JWT_SECRET. Reissue them (SECRET_KEYS.md section 3, step 4).");
    expect(lines.some((line) => line.includes("no keyring file is configured"))).toBe(false);
    expect(lines.some((line) => line.includes("SECRET_WRITE_FORMAT"))).toBe(false);
    expectNoValues(result.stdout + result.stderr, values);
    expect(result.stdout).not.toContain(ring.keys.k202612.key);
  });

  it("accepts a 0400 keyring in a 0700 folder (only the owner differs in a non-root test)", () => {
    const { run, vps } = check();
    const ring = { current: "k1", keys: { k1: { key: Buffer.alloc(32, 1).toString("base64"), created: "2026-12-13" } }, legacyV1: MASTER };
    const file = secretFile(vps.root, "secret_keyring", JSON.stringify(ring));
    writeFileSync(join(vps.vps, ".env"), readFileSync(join(vps.vps, ".env"), "utf8") + `CRM_SECRET_KEYRING_HOST_FILE=${file}\n`);
    const lines = warnings(run().stdout);
    expect(lines.some((line) => line.includes("has mode"))).toBe(false);
    expect(lines.some((line) => line.includes("does not exist"))).toBe(false);
    expect(lines.some((line) => line.includes("key material"))).toBe(false);
  });

  it("warns about the AWS file: keys still in .env, rotation due, and directly-set variables", () => {
    const { run, vps, values } = check({ AWS_ACCESS_KEY_ID: "AKIADUMMYDUMMYDUMMY", AWS_SECRET_ACCESS_KEY: "aws-secret-dummy-value", SECRET_KEYRING_FILE: "/run/secrets/crm_secret_keyring" });
    const file = secretFile(vps.root, "aws_app_files", "[crm-files]\naws_access_key_id = AKIADUMMY\naws_secret_access_key = dummy\n");
    const old = new Date(Date.now() - 85 * 86_400_000).toISOString().slice(0, 10);
    writeFileSync(`${file}.created`, `${old}\n`);
    writeFileSync(join(vps.vps, ".env"), readFileSync(join(vps.vps, ".env"), "utf8") + `CRM_AWS_APP_FILES_HOST_FILE=${file}\n`);
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    const lines = warnings(result.stdout);
    expect(lines.some((line) => line.includes("AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY are still in .env"))).toBe(true);
    expect(lines.some((line) => /was created 8\d days ago; rotate it before 90 days/.test(line))).toBe(true);
    expect(lines.some((line) => line.startsWith("WARN: SECRET_KEYRING_FILE is set in .env"))).toBe(true);
    expect(result.stdout).not.toContain("AKIADUMMYDUMMYDUMMY");
    expectNoValues(result.stdout + result.stderr, values);
  });

  it("warns about a bad write format, v2 without a keyring, a relative path and a missing master key", () => {
    const { run } = check({ SECRET_WRITE_FORMAT: "v3", MARKETPLACE_SECRET_ENCRYPTION_KEY: null, CRM_AWS_APP_FILES_HOST_FILE: "secrets/aws" });
    const lines = warnings(run().stdout);
    expect(lines).toContain("WARN: SECRET_WRITE_FORMAT must be v1 or v2.");
    expect(lines).toContain("WARN: CRM_AWS_APP_FILES_HOST_FILE must be an absolute path (Compose would resolve it against deploy/vps).");
    expect(lines.some((line) => line.includes("MARKETPLACE_SECRET_ENCRYPTION_KEY is not set and no keyring file is configured"))).toBe(true);
    const v2 = check({ SECRET_WRITE_FORMAT: "v2" });
    expect(warnings(v2.run().stdout)).toContain("WARN: SECRET_WRITE_FORMAT=v2 without CRM_SECRET_KEYRING_HOST_FILE: there is no keyring to write with.");
  });

  it("still fails on missing required values, naming keys only", () => {
    const { run } = check({ JWT_SECRET: null });
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Missing/placeholder values (values hidden): JWT_SECRET");
  });

  it("G-8: checks the comm secret files (uid 10010, mode 0400) and warns about comm AWS key rotation", () => {
    const { run, vps, values } = check();
    const dir = join(vps.root, "opt/unnatify-secrets/comm");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const sender = join(dir, "aws_ses_sender");
    writeFileSync(sender, "[comm-send]\naws_access_key_id = AKIADUMMY\naws_secret_access_key = dummy\n", { mode: 0o600 });
    chmodSync(sender, 0o400);
    writeFileSync(`${sender}.created`, `${new Date(Date.now() - 82 * 86_400_000).toISOString().slice(0, 10)}\n`);
    const events = join(dir, "aws_sqs_events");
    writeFileSync(events, "[comm-events]\naws_access_key_id = AKIADUMMY\naws_secret_access_key = dummy\n", { mode: 0o600 });
    chmodSync(events, 0o644);
    writeFileSync(join(vps.vps, ".env"), readFileSync(join(vps.vps, ".env"), "utf8")
      + `COMM_AWS_SES_SENDER_HOST_FILE=${sender}\nCOMM_AWS_SQS_EVENTS_HOST_FILE=${events}\nCOMM_AWS_PROVISIONER_HOST_FILE=/dev/null\n`);
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    const lines = warnings(result.stdout);
    expect(lines.some((line) => /The comm SES sender AWS credentials file was created 8\d days ago; rotate it before 90 days/.test(line))).toBe(true);
    expect(lines.some((line) => line.includes("The comm SQS events AWS credentials file") && line.includes("has mode 644; expected 400"))).toBe(true);
    expect(lines.some((line) => line.includes("The comm SQS events AWS credentials file has no") && line.includes(".created date file"))).toBe(true);
    if (uid !== 10010) expect(lines.some((line) => line.includes("is owned by uid " + uid + "; expected 10010"))).toBe(true);
    // /dev/null is Compose's "not configured" default: no warning for the provisioner.
    expect(lines.some((line) => line.includes("provisioner"))).toBe(false);
    expect(result.stdout).not.toContain("AKIADUMMY");
    expectNoValues(result.stdout + result.stderr, values);
  });
});
