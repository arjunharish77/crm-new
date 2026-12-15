import { describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fakeVps, type FakeVps } from "./helpers/shell-stubs";

// Communications P0 group 5 (G5_CREDENTIAL_CONTRACT.md §3.3, §3.4): the keyring host helpers. They
// run as root on the VPS; here KEYRING_ALLOW_NON_ROOT=1 and KEYRING_DIR point them at a temp folder,
// and KEYRING_OWNER_UID is this user (a non-root test can't chown to 1001). python3 is the real one.
const INIT = "deploy/vps/scripts/keyring-init.sh";
const ADD = "deploy/vps/scripts/keyring-add-key.sh";
const TOOL = "deploy/vps/scripts/keyring_tool.py";
const VERIFY = "deploy/vps/scripts/keyring-verify.sh";
// Dummy values only: never a real key.
const LEGACY = "legacy-master-dummy-value-0123456789abcdef";
const ENV_FILE = `JWT_SECRET=${LEGACY}\nMARKETPLACE_SECRET_ENCRYPTION_KEY=${LEGACY}\nPOSTGRES_DB=crm\n`;
const uid = process.getuid ? process.getuid() : 0;
const asRoot = uid === 0;
const month = new Date().toISOString().slice(0, 7).replace("-", "");

function setup(envFile = ENV_FILE) {
  const vps = fakeVps([INIT, ADD, TOOL, VERIFY], { ".env": envFile });
  const dir = join(vps.root, "opt/unnatify-secrets/crm");
  const env = { KEYRING_ALLOW_NON_ROOT: "1", KEYRING_DIR: dir, KEYRING_OWNER_UID: String(uid) };
  return { vps, dir, file: join(dir, "secret_keyring"), env };
}

function runWithInput(vps: FakeVps, script: string, args: string[], env: Record<string, string>, input: string) {
  return spawnSync("/bin/bash", [join(vps.vps, "scripts", script), ...args], {
    env: { PATH: `${vps.bin}:/usr/bin:/bin`, HOME: vps.root, ...env } as unknown as NodeJS.ProcessEnv,
    encoding: "utf8",
    input,
  });
}

const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);
const output = (result: { stdout: string; stderr: string }) => result.stdout + result.stderr;

function expectNoKeyMaterial(text: string, file: string) {
  expect(text).not.toContain(LEGACY);
  if (existsSync(file)) {
    for (const entry of Object.values(read(file).keys) as Array<{ key: string }>) expect(text).not.toContain(entry.key);
  }
}

describe("keyring-init.sh", () => {
  it.skipIf(asRoot)("refuses to run as a normal user without the test switch", () => {
    const { vps, file } = setup();
    const result = vps.run("keyring-init.sh", []);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("run as root");
    expect(existsSync(file)).toBe(false);
  });

  it("creates the folder 0700 and the keyring 0400 in the contract's exact shape", () => {
    const { vps, dir, file, env } = setup();
    const result = vps.run("keyring-init.sh", [], env);
    expect(result.status, result.stderr).toBe(0);
    expect(mode(dir)).toBe("700");
    expect(mode(file)).toBe("400");
    expect(statSync(file).uid).toBe(uid);
    const raw = readFileSync(file, "utf8");
    const ring = JSON.parse(raw);
    expect(Object.keys(ring)).toEqual(["current", "keys", "legacyV1"]);
    expect(ring.current).toBe(`k${month}`);
    expect(Object.keys(ring.keys)).toEqual([`k${month}`]);
    expect(Object.keys(ring.keys[ring.current])).toEqual(["key", "created"]);
    expect(Buffer.from(ring.keys[ring.current].key, "base64")).toHaveLength(32);
    expect(ring.keys[ring.current].created).toBe(new Date().toISOString().slice(0, 10));
    expect(ring.legacyV1).toBe(LEGACY);
    expect(raw).toBe(`${JSON.stringify(ring)}\n`); // one compact line
    expect(result.stdout).toContain(`current=k${month}`);
    expect(result.stdout).toContain("legacyV1: present (value not shown)");
    expectNoKeyMaterial(output(result), file);
  });

  it("generates a different random key every time", () => {
    const a = setup();
    const b = setup();
    expect(a.vps.run("keyring-init.sh", [], a.env).status).toBe(0);
    expect(b.vps.run("keyring-init.sh", [], b.env).status).toBe(0);
    expect(read(a.file).keys[`k${month}`].key).not.toBe(read(b.file).keys[`k${month}`].key);
  });

  it("never overwrites an existing keyring", () => {
    const { vps, file, env } = setup();
    expect(vps.run("keyring-init.sh", [], env).status).toBe(0);
    const before = readFileSync(file, "utf8");
    const again = vps.run("keyring-init.sh", ["--key-id", "k209901"], env);
    expect(again.status).toBe(3);
    expect(again.stderr).toContain("already exists");
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("refuses an install whose .env has no master key, or a placeholder, unless --no-legacy", () => {
    const missing = setup("POSTGRES_DB=crm\n");
    const result = missing.vps.run("keyring-init.sh", [], missing.env);
    expect(result.status).toBe(3);
    expect(result.stderr).toContain("MUST carry it as legacyV1");
    expect(existsSync(missing.file)).toBe(false);

    const placeholder = setup("MARKETPLACE_SECRET_ENCRYPTION_KEY=replace-with-a-long-random-secret-0123456789\n");
    expect(placeholder.vps.run("keyring-init.sh", [], placeholder.env).status).toBe(3);
    expect(existsSync(placeholder.file)).toBe(false);

    const short = setup("MARKETPLACE_SECRET_ENCRYPTION_KEY=short\n");
    expect(short.vps.run("keyring-init.sh", [], short.env).status).toBe(3);

    const fresh = missing.vps.run("keyring-init.sh", ["--no-legacy", "--key-id", "k1"], missing.env);
    expect(fresh.status, fresh.stderr).toBe(0);
    expect(read(missing.file)).toMatchObject({ current: "k1" });
    expect(read(missing.file).legacyV1).toBeUndefined();
  });

  it("reads quoted values the way Compose does and refuses ambiguous ones", () => {
    const single = setup(`MARKETPLACE_SECRET_ENCRYPTION_KEY='${LEGACY}'\n`);
    expect(single.vps.run("keyring-init.sh", [], single.env).status).toBe(0);
    expect(read(single.file).legacyV1).toBe(LEGACY);

    const double = setup(`export MARKETPLACE_SECRET_ENCRYPTION_KEY="${LEGACY}"\n`);
    expect(double.vps.run("keyring-init.sh", [], double.env).status).toBe(0);
    expect(read(double.file).legacyV1).toBe(LEGACY);

    const comment = setup(`MARKETPLACE_SECRET_ENCRYPTION_KEY=${LEGACY} # set at install\n`);
    expect(comment.vps.run("keyring-init.sh", [], comment.env).status).toBe(0);
    expect(read(comment.file).legacyV1).toBe(LEGACY);

    const dollar = setup(`MARKETPLACE_SECRET_ENCRYPTION_KEY="${LEGACY}$HOME"\n`);
    const refused = dollar.vps.run("keyring-init.sh", [], dollar.env);
    expect(refused.status).toBe(3);
    expect(refused.stderr).toContain("--legacy-from-stdin");
    expect(output(refused)).not.toContain(LEGACY);
    expect(existsSync(dollar.file)).toBe(false);
  });

  it("takes the legacy value from stdin (piped from the running container)", () => {
    const { vps, file, env } = setup("POSTGRES_DB=crm\n");
    const result = runWithInput(vps, "keyring-init.sh", ["--legacy-from-stdin"], env, `${LEGACY}\n`);
    expect(result.status, result.stderr).toBe(0);
    expect(read(file).legacyV1).toBe(LEGACY);
    expectNoKeyMaterial(output(result), file);
    const two = setup("POSTGRES_DB=crm\n");
    expect(runWithInput(two.vps, "keyring-init.sh", ["--legacy-from-stdin"], two.env, `${LEGACY}\nmore\n`).status).toBe(3);
    expect(existsSync(two.file)).toBe(false);
  });

  it("refuses a keyring folder that is open to others, and bad key ids", () => {
    const { vps, dir, file, env } = setup();
    mkdirSync(dir, { recursive: true });
    chmodSync(dir, 0o755);
    const open = vps.run("keyring-init.sh", [], env);
    expect(open.status).toBe(3);
    expect(open.stderr).toContain("chmod 700");
    expect(existsSync(file)).toBe(false);
    chmodSync(dir, 0o700);
    expect(vps.run("keyring-init.sh", ["--key-id", "K-BAD"], env).status).toBe(2);
    expect(existsSync(file)).toBe(false);
    // "legacyv1" is the key-check canary's reserved id for the legacy key (G5 review M7).
    const reserved = vps.run("keyring-init.sh", ["--key-id", "legacyv1"], env);
    expect(reserved.status).toBe(2);
    expect(reserved.stderr).toContain("reserved id legacyv1");
    expect(existsSync(file)).toBe(false);
  });
});

describe("keyring-add-key.sh", () => {
  function initialised() {
    const ctx = setup();
    const result = ctx.vps.run("keyring-init.sh", ["--key-id", "k202612"], ctx.env);
    expect(result.status, result.stderr).toBe(0);
    return ctx;
  }

  it("rotation step 1 adds a new key that is NOT current and keeps every existing entry", () => {
    const { vps, file, env } = initialised();
    const before = read(file);
    const result = vps.run("keyring-add-key.sh", ["--key-id", "k202703"], env);
    expect(result.status, result.stderr).toBe(0);
    const after = read(file);
    expect(after.current).toBe("k202612");
    expect(after.keys.k202612).toEqual(before.keys.k202612);
    expect(after.legacyV1).toBe(LEGACY);
    expect(Buffer.from(after.keys.k202703.key, "base64")).toHaveLength(32);
    expect(after.keys.k202703.key).not.toBe(before.keys.k202612.key);
    expect(Object.keys(after)).toEqual(["current", "keys", "legacyV1"]);
    expect(mode(file)).toBe("400");
    expect(result.stdout).toContain("--make-current k202703");
    expect(result.stdout).toContain("--force-recreate");
    expectNoKeyMaterial(output(result), file);
    // the same id twice is refused, the file unchanged
    const raw = readFileSync(file, "utf8");
    expect(vps.run("keyring-add-key.sh", ["--key-id", "k202703"], env).status).toBe(3);
    expect(readFileSync(file, "utf8")).toBe(raw);
  });

  it("defaults the new id to k<yyyymm> and asks for another id when that is taken", () => {
    const ctx = setup();
    expect(ctx.vps.run("keyring-init.sh", [], ctx.env).status).toBe(0);
    const taken = ctx.vps.run("keyring-add-key.sh", [], ctx.env);
    expect(taken.status).toBe(3);
    expect(taken.stderr).toContain(`k${month}b`);
  });

  it("step 2 makes a key current; rollback is making the old one current again", () => {
    const { vps, file, env } = initialised();
    expect(vps.run("keyring-add-key.sh", ["--key-id", "k202703"], env).status).toBe(0);
    expect(vps.run("keyring-add-key.sh", ["--make-current", "k299901"], env).status).toBe(3);
    const made = vps.run("keyring-add-key.sh", ["--make-current", "k202703"], env);
    expect(made.status, made.stderr).toBe(0);
    expect(read(file).current).toBe("k202703");
    expect(made.stdout).toContain("--make-current k202612");
    expect(vps.run("keyring-add-key.sh", ["--make-current", "k202612"], env).status).toBe(0);
    expect(read(file).current).toBe("k202612");
  });

  it("removes a retired key only with --yes and never the current one", () => {
    const { vps, file, env } = initialised();
    expect(vps.run("keyring-add-key.sh", ["--key-id", "k202703"], env).status).toBe(0);
    expect(vps.run("keyring-add-key.sh", ["--make-current", "k202703"], env).status).toBe(0);
    expect(vps.run("keyring-add-key.sh", ["--remove-key", "k202612"], env).status).toBe(2);
    expect(Object.keys(read(file).keys)).toContain("k202612");
    expect(vps.run("keyring-add-key.sh", ["--remove-key", "k202703", "--yes"], env).status).toBe(3);
    const removed = vps.run("keyring-add-key.sh", ["--remove-key", "k202612", "--yes"], env);
    expect(removed.status, removed.stderr).toBe(0);
    expect(Object.keys(read(file).keys)).toEqual(["k202703"]);
    expect(mode(file)).toBe("400");
  });

  it("G5 step 6 removes legacyV1 only with --yes", () => {
    const { vps, file, env } = initialised();
    expect(vps.run("keyring-add-key.sh", ["--remove-legacy"], env).status).toBe(2);
    expect(read(file).legacyV1).toBe(LEGACY);
    const result = vps.run("keyring-add-key.sh", ["--remove-legacy", "--yes"], env);
    expect(result.status, result.stderr).toBe(0);
    expect(read(file).legacyV1).toBeUndefined();
    expect(Object.keys(read(file))).toEqual(["current", "keys"]);
  });

  it("refuses an invalid keyring without printing its content, and leaves it untouched", () => {
    const { vps, file, env } = initialised();
    const ring = read(file);
    ring.keys.k202612.key = Buffer.alloc(31, 7).toString("base64");
    chmodSync(file, 0o600);
    writeFileSync(file, JSON.stringify(ring));
    chmodSync(file, 0o400);
    const before = readFileSync(file, "utf8");
    const result = vps.run("keyring-add-key.sh", ["--key-id", "k202703"], env);
    expect(result.status).toBe(3);
    expect(result.stderr).toContain("k202612: key is not base64 of exactly 32 bytes");
    expect(output(result)).not.toContain(ring.keys.k202612.key);
    expect(output(result)).not.toContain(LEGACY);
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("--status prints ids, dates, owner and mode only, and flags a loose mode", () => {
    const { vps, file, env } = initialised();
    const ok = vps.run("keyring-add-key.sh", ["--status"], env);
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout).toContain("mode 400");
    expect(ok.stdout).toContain("current=k202612");
    expectNoKeyMaterial(output(ok), file);
    chmodSync(file, 0o440);
    const loose = vps.run("keyring-add-key.sh", ["--status"], env);
    expect(loose.status).toBe(3);
    expect(loose.stdout).toContain("WARN: mode is 440, expected 400");
  });

  it("refuses bad usage and a missing keyring", () => {
    const { vps, env } = setup();
    expect(vps.run("keyring-add-key.sh", ["--nope"], env).status).toBe(2);
    expect(vps.run("keyring-add-key.sh", ["--key-id", "Bad_Id"], env).status).toBe(2);
    expect(vps.run("keyring-add-key.sh", ["--key-id", "legacyv1"], env).stderr).toContain("reserved key id");
    expect(vps.run("keyring-add-key.sh", ["--make-current"], env).status).toBe(2);
    expect(vps.run("keyring-add-key.sh", ["--key-id", "k1", "--make-current", "k1"], env).status).toBe(2);
    expect(vps.run("keyring-add-key.sh", ["--yes"], env).status).toBe(2);
    const none = vps.run("keyring-add-key.sh", [], env);
    expect(none.status).toBe(2);
    expect(none.stderr).toContain("run keyring-init.sh first");
  });
});

describe("keyring-verify.sh", () => {
  // `docker` is a stub that runs the in-container check with this machine's node, against the files.
  function verify(extraEnv: Record<string, string>, envFile = ENV_FILE) {
    const ctx = setup(envFile);
    expect(ctx.vps.run("keyring-init.sh", ["--key-id", "k202612"], ctx.env).status).toBe(0);
    ctx.vps.stub("docker", `for last in "$@"; do :; done\nexec '${process.execPath}' -e "$last"`);
    const result = ctx.vps.run("keyring-verify.sh", [], {
      SECRET_KEYRING_FILE: ctx.file, MARKETPLACE_SECRET_ENCRYPTION_KEY: LEGACY, ...extraEnv,
    });
    return { ...ctx, result, report: JSON.parse(result.stdout.trim().split("\n").at(-1)!) };
  }

  it("runs one throwaway web container with the deployed compose file and env", () => {
    const { vps, result } = verify({});
    expect(result.status).not.toBe(2);
    const call = vps.calls()[0];
    expect(call.startsWith(`docker compose -f ${vps.vps}/docker-compose.yml --env-file ${vps.vps}/.env run --rm --no-deps -T web node -e `)).toBe(true);
  });

  it("reports ids, owner, mode and the legacy match, never a value", () => {
    const { result, report, file } = verify({});
    expect(report.keyring).toMatchObject({ current: "k202612", keys: ["k202612"], mode: "400", legacyV1: "matches-env" });
    expect(report.aws).toBe("not-configured");
    expect(report.s3).toBe("skipped");
    // a non-root test can't own the file as 1001, so the owner check fails here (as it should)
    if (uid !== 1001) {
      expect(result.status).toBe(1);
      expect(report.failed).toEqual(["keyring owner/mode"]);
    }
    expectNoKeyMaterial(output(result), file);
  });

  it("flags a keyring whose legacyV1 differs from the app's master key", () => {
    const { report } = verify({ MARKETPLACE_SECRET_ENCRYPTION_KEY: `${LEGACY}-other` });
    expect(report.keyring.legacyV1).toBe("DIFFERS-FROM-ENV");
    expect(report.failed).toContain("keyring legacyV1");
  });

  it("checks the AWS credentials file's profile without printing the key", () => {
    const awsFile = join(mkdtempSync(join(tmpdir(), "g5-aws-")), "aws_app_files");
    writeFileSync(awsFile, "[default]\naws_access_key_id = AKIAOTHER\n[crm-files]\naws_access_key_id = AKIADUMMYDUMMY\naws_secret_access_key = dummySecretDummy\n", { mode: 0o400 });
    const { result, report } = verify({ AWS_SHARED_CREDENTIALS_FILE: awsFile, AWS_PROFILE: "crm-files", AWS_ACCESS_KEY_ID: "AKIASTILLINENV" });
    expect(report.aws).toMatchObject({ profile: "crm-files", profileFound: true, hasKeyId: true, hasSecret: true, envKeysAlsoSet: true, mode: "400" });
    expect(output(result)).not.toContain("AKIADUMMYDUMMY");
    expect(output(result)).not.toContain("dummySecretDummy");
    expect(output(result)).not.toContain("AKIASTILLINENV");
  });
});

// B1 backup scripts (G5 restore-test switch): which env lines hold keyring material. Names only.
describe("keyring_tool.py env-holders", { timeout: 30_000 }, () => {
  function holders(envBody: string, extra: string[] = []) {
    const { vps, file, env } = setup();
    expect(vps.run("keyring-init.sh", [], env).status).toBe(0);
    const envFile = join(vps.root, "env-copy");
    writeFileSync(envFile, envBody.replaceAll("__KEY__", (Object.values(read(file).keys)[0] as { key: string }).key));
    const result = spawnSync("python3", [join(vps.vps, "scripts/keyring_tool.py"), "env-holders", "--keyring", file, "--env", envFile, ...extra], {
      env: { PATH: "/usr/bin:/bin" } as unknown as NodeJS.ProcessEnv, encoding: "utf8",
    });
    expectNoKeyMaterial(output(result), file);
    return result;
  }

  it("--equal names lines whose parsed value is legacyV1 or a key, the way backup-offsite.sh parses them", () => {
    const result = holders(`A=${LEGACY}\nB="${LEGACY}"\nC='__KEY__'\r\nD=x${LEGACY}\nexport E=${LEGACY}\n# F=${LEGACY}\nG=fine\n`, ["--equal"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("A\nB\nC\n");
  });

  it("without --equal names every line containing material, and line:N for lines that are not NAME=", () => {
    const result = holders(`A=fine\nD=x${LEGACY}\nexport E=${LEGACY}\n# note __KEY__\n`);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("D\nline:3\nline:4\n");
  });

  it("refuses an invalid keyring (exit 3) and an unreadable env file (exit 2) without printing content", () => {
    const { vps, file } = setup();
    mkdirSync(join(vps.root, "opt/unnatify-secrets/crm"), { recursive: true });
    writeFileSync(file, `{"current":"x","keys":{},"legacyV1":"${LEGACY}"}`);
    const bad = spawnSync("python3", [join(vps.vps, "scripts/keyring_tool.py"), "env-holders", "--keyring", file, "--env", join(vps.vps, ".env")], { encoding: "utf8" });
    expect(bad.status).toBe(3);
    expect(output(bad)).not.toContain(LEGACY);
    const { vps: vps2, file: file2, env: env2 } = setup();
    expect(vps2.run("keyring-init.sh", [], env2).status).toBe(0);
    const noEnv = spawnSync("python3", [join(vps2.vps, "scripts/keyring_tool.py"), "env-holders", "--keyring", file2, "--env", join(vps2.root, "nope")], { encoding: "utf8" });
    expect(noEnv.status).toBe(2);
  });
});
