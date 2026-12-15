import * as fs from "fs";
import { join } from "path";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseDatabaseUrl,
  parseRedisUrl,
  parseSigningKeys,
  readSecretFile,
  secretFileChanged,
  type SecretFs,
} from "../../apps/communications/src/secrets";
import { COMM_ROLE_SPECS, COMM_ROLES } from "../../apps/communications/src/role";
import { eventsFiles, makeSecretsDir, provisionerFiles, senderFiles, SIGNING_SECRET } from "./helpers";

// Communications P1 Task P1-1.2 + owner decision 2026-12-13: per-role secret files.
const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).forEach(fn => fn()));
function dir(files: Record<string, string>, mode = 0o400) {
  const made = makeSecretsDir(files, mode);
  cleanups.push(made.cleanup);
  return made.dir;
}

function recordingFs(): { fs: SecretFs; paths: string[] } {
  const paths: string[] = [];
  const wrap = <K extends keyof SecretFs>(name: K) =>
    ((...args: unknown[]) => {
      if (typeof args[0] === "string") paths.push(args[0]);
      return (fs[name] as (...a: unknown[]) => unknown)(...args);
    }) as SecretFs[K];
  return { paths, fs: { statSync: wrap("statSync"), openSync: wrap("openSync"), fstatSync: wrap("fstatSync"), readFileSync: wrap("readFileSync"), closeSync: wrap("closeSync") } };
}

describe("secret files: reading", () => {
  it("reads a 0400 file and records its identity", () => {
    const d = dir({ comm_database_url: "postgresql://u:p@db/crm\n" });
    const file = readSecretFile(d, "comm_database_url", { strictPermissions: true });
    expect(file.ok).toBe(true);
    if (file.ok) {
      expect(file.mode).toBe(0o400);
      expect(file.fingerprint.ino).toBeGreaterThan(0);
    }
  });

  it("missing, empty, /dev/null-style and unreadable files become codes, never throws", () => {
    const d = dir({ comm_database_url: "" });
    expect(readSecretFile(d, "comm_redis_url", { strictPermissions: true })).toMatchObject({ ok: false, code: "SECRET_FILE_MISSING" });
    expect(readSecretFile(d, "comm_database_url", { strictPermissions: true })).toMatchObject({ ok: false, code: "SECRET_FILE_EMPTY" });
    expect(readSecretFile("/dev", "null" as never, { strictPermissions: true })).toMatchObject({ ok: false, code: "SECRET_FILE_NOT_CONFIGURED" });
    if (process.getuid?.() !== 0) {
      const locked = dir({ comm_signing_keys: "{}" }, 0o000);
      expect(readSecretFile(locked, "comm_signing_keys", { strictPermissions: true })).toMatchObject({ ok: false, code: "SECRET_FILE_UNREADABLE" });
    }
  });

  it("refuses a group/world-readable file only when strict (production)", () => {
    const d = dir({ comm_redis_url: "redis://:p@r:6379" }, 0o644);
    expect(readSecretFile(d, "comm_redis_url", { strictPermissions: true })).toMatchObject({ ok: false, code: "SECRET_FILE_PERMISSIONS" });
    expect(readSecretFile(d, "comm_redis_url", { strictPermissions: false }).ok).toBe(true);
  });

  it("each role opens only its own files", () => {
    const d = dir({ ...senderFiles(), ...eventsFiles(), ...provisionerFiles() });
    for (const role of COMM_ROLES) {
      const spec = COMM_ROLE_SPECS[role];
      const { fs: recorder, paths } = recordingFs();
      for (const name of spec.secrets) readSecretFile(d, name, { strictPermissions: true, fs: recorder });
      const opened = new Set(paths.map(path => path.slice(d.length + 1)));
      for (const other of COMM_ROLES.filter(r => r !== role)) expect(opened.has(COMM_ROLE_SPECS[other].awsSecret), `${role} -> ${other}`).toBe(false);
      expect([...opened].sort()).toEqual([...spec.secrets].sort());
      if (role === "events") expect(opened.has("comm_signing_keys")).toBe(false);
      // P2: the provisioner never opens a database or Redis file.
      if (role === "provisioner") expect([...opened].sort()).toEqual(["comm_aws_provisioner", "comm_signing_keys"]);
    }
  });
});

describe("secret files: rotation detection", () => {
  it("unchanged -> false; in-place edit, replacement (new inode), chmod or removal -> true", async () => {
    const d = dir({ comm_aws_ses_sender: "[comm-send]\n" }, 0o600);
    const path = join(d, "comm_aws_ses_sender");
    const first = readSecretFile(d, "comm_aws_ses_sender", { strictPermissions: true });
    if (!first.ok) throw new Error("setup");
    expect(secretFileChanged(path, first.fingerprint)).toBe(false);

    fs.appendFileSync(path, "# edited\n");
    expect(secretFileChanged(path, first.fingerprint)).toBe(true);

    const second = readSecretFile(d, "comm_aws_ses_sender", { strictPermissions: true });
    if (!second.ok) throw new Error("setup");
    fs.writeFileSync(`${path}.new`, "[comm-send]\n# edited\n", { mode: 0o600 });
    fs.renameSync(`${path}.new`, path);
    expect(secretFileChanged(path, second.fingerprint)).toBe(true);

    const third = readSecretFile(d, "comm_aws_ses_sender", { strictPermissions: true });
    if (!third.ok) throw new Error("setup");
    fs.chmodSync(path, 0o400);
    expect(secretFileChanged(path, third.fingerprint)).toBe(true);

    fs.rmSync(path);
    expect(secretFileChanged(path, third.fingerprint)).toBe(true);
  });
});

describe("secret files: content shapes", () => {
  it("database and redis URLs", () => {
    expect(parseDatabaseUrl("postgresql://comm_service:x@postgres:5432/crm\n")).toBe("postgresql://comm_service:x@postgres:5432/crm");
    expect(parseDatabaseUrl("mysql://x@y/z")).toBeNull();
    expect(parseDatabaseUrl("not a url")).toBeNull();
    expect(parseRedisUrl("redis://:pw@comm-redis:6379/0", true)).toBe("redis://:pw@comm-redis:6379/0");
    expect(parseRedisUrl("redis://comm-redis:6379/0", true)).toBeNull();
    expect(parseRedisUrl("redis://localhost:6379", false)).toBe("redis://localhost:6379");
    expect(parseRedisUrl("http://comm-redis", false)).toBeNull();
  });

  it("signing keys: current required, previous optional and distinct, verifier rules", () => {
    expect(parseSigningKeys(JSON.stringify({ current: { id: "k2", secret: SIGNING_SECRET }, previous: { id: "k1", secret: SIGNING_SECRET } }))).toMatchObject({ current: { id: "k2" }, previous: { id: "k1" } });
    expect(parseSigningKeys(JSON.stringify({ current: { id: "k1", secret: SIGNING_SECRET } }))?.previous).toBeNull();
    expect(parseSigningKeys(JSON.stringify({ current: { id: "k1", secret: "short" } }))).toBeNull();
    expect(parseSigningKeys(JSON.stringify({ current: { id: "k1", secret: SIGNING_SECRET }, previous: { id: "k1", secret: SIGNING_SECRET } }))).toBeNull();
    expect(parseSigningKeys(JSON.stringify({ current: { id: "k1", secret: SIGNING_SECRET }, extra: 1 }))).toBeNull();
    expect(parseSigningKeys("k1:secret")).toBeNull();
  });
});
