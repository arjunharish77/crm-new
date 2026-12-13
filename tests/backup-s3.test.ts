import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Phase B B1-1 (OPS-1): the backup bucket CLI. The S3 client is mocked; scripts/backup-s3-smoke.ts
// covers the real SDK against a stand-in S3 server.
const send = vi.fn();
vi.mock("@aws-sdk/client-s3", async (orig) => {
  const actual = await orig<typeof import("@aws-sdk/client-s3")>();
  return { ...actual, S3Client: vi.fn(function S3Client() { return { send }; }) };
});

const ENV = { BACKUP_S3_BUCKET: "crm-backups", BACKUP_S3_REGION: "ap-south-1", BACKUP_S3_KMS_KEY_ID: "arn:aws:kms:ap-south-1:1:key/k" };

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const b64 = (hex: string) => Buffer.from(hex, "hex").toString("base64");

function manifestFor(files: Record<string, string>) {
  return JSON.stringify({
    format: 1,
    files: Object.entries(files).map(([name, body]) => ({ name, bytes: Buffer.byteLength(body), sha256: sha256(body) })),
  });
}

// Write the given files into a fresh mkdtemp folder and return its path.
function makeSetDir(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "backup-s3-test-"));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return dir;
}

// A send() that behaves like S3 for PutObject/HeadObject: remembers what was put, and HEAD returns it.
function fakeBucket() {
  const stored = new Map<string, { bytes: number; checksum: string; sse?: string }>();
  send.mockImplementation(async (cmd: any) => {
    const name = cmd.constructor.name;
    const input = cmd.input;
    if (name === "PutObjectCommand") {
      stored.set(input.Key, { bytes: input.ContentLength, checksum: input.ChecksumSHA256, sse: input.ServerSideEncryption });
      if (typeof input.Body?.resume === "function") input.Body.resume();
      return {};
    }
    if (name === "HeadObjectCommand") {
      const object = stored.get(input.Key);
      if (!object) throw Object.assign(new Error("NotFound"), { name: "NotFound", $metadata: { httpStatusCode: 404 } });
      return { ContentLength: object.bytes, ChecksumSHA256: object.checksum, ServerSideEncryption: object.sse };
    }
    throw new Error(`unexpected ${name}`);
  });
  return stored;
}

describe("backup-s3 (OPS-1)", () => {
  beforeEach(() => { send.mockReset(); });

  it("refuses the app-files bucket", async () => {
    const { backupS3Config } = await import("../scripts/ops/backup-s3");
    expect(() => backupS3Config({ ...ENV, FILE_STORAGE_S3_BUCKET: "crm-backups" })).toThrow("BACKUP_BUCKET_MUST_DIFFER_FROM_APP_BUCKET");
    expect(() => backupS3Config({ ...ENV, FILE_STORAGE_S3_BUCKET: " crm-backups " })).toThrow("BACKUP_BUCKET_MUST_DIFFER_FROM_APP_BUCKET");
    expect(backupS3Config({ ...ENV, FILE_STORAGE_S3_BUCKET: "crm-app-files" }).bucket).toBe("crm-backups");
  });

  it("requires a KMS key for real AWS, but not for a test endpoint", async () => {
    const { backupS3Config } = await import("../scripts/ops/backup-s3");
    expect(() => backupS3Config({ BACKUP_S3_BUCKET: "crm-backups" })).toThrow("BACKUP_S3_KMS_KEY_REQUIRED");
    expect(backupS3Config({ BACKUP_S3_BUCKET: "crm-backups", BACKUP_S3_ENDPOINT: "http://127.0.0.1:9" }).kmsKeyId).toBeNull();
    expect(() => backupS3Config({})).toThrow("BACKUP_S3_NOT_CONFIGURED:BACKUP_S3_BUCKET");
    expect(backupS3Config(ENV).region).toBe("ap-south-1");
    expect(backupS3Config({ ...ENV, BACKUP_S3_REGION: "" }).region).toBe("ap-south-1");
  });

  it("uploads data files first and the manifest last, never overwriting, KMS-encrypted, checksummed", async () => {
    const { putBackupSet } = await import("../scripts/ops/backup-s3");
    const data = { "crm.dump.age": "x", "files.tar.gz.age": "yy", "env.age": "zzz" };
    const dir = makeSetDir({ ...data, "manifest.json": manifestFor(data) });
    const stored = fakeBucket();
    const result = await putBackupSet(dir, "daily/20261213T213000Z", ENV);
    const puts = send.mock.calls.map(([cmd]) => cmd).filter((cmd) => cmd.constructor.name === "PutObjectCommand").map((cmd) => cmd.input);
    expect(puts).toHaveLength(4);
    expect(puts.at(-1).Key).toBe("daily/20261213T213000Z/manifest.json");
    for (const input of puts) {
      expect(input.Bucket).toBe("crm-backups");
      expect(input.IfNoneMatch).toBe("*");
      expect(input.ServerSideEncryption).toBe("aws:kms");
      expect(input.SSEKMSKeyId).toBe(ENV.BACKUP_S3_KMS_KEY_ID);
      expect(input.ChecksumAlgorithm).toBe("SHA256");
      expect(typeof input.Body?.pipe).toBe("function"); // streamed from disk, not read whole
    }
    expect(puts.find((input) => input.Key.endsWith("/files.tar.gz.age")).ChecksumSHA256).toBe(b64(sha256("yy")));
    expect(stored.size).toBe(4);
    expect(result.prefix).toBe("daily/20261213T213000Z");
    expect(result.files.find((file) => file.name === "env.age")).toEqual({ name: "env.age", bytes: 3, sha256: sha256("zzz") });
  });

  it("refuses plaintext files, a missing manifest and a manifest that doesn't match the folder", async () => {
    const { putBackupSet } = await import("../scripts/ops/backup-s3");
    fakeBucket();
    await expect(putBackupSet(makeSetDir({ "crm.dump": "x", "manifest.json": manifestFor({ "crm.dump": "x" }) }), "daily/20261213T213000Z", ENV))
      .rejects.toThrow("BACKUP_PLAINTEXT_REFUSED:crm.dump");
    await expect(putBackupSet(makeSetDir({ "crm.dump.age": "x" }), "daily/20261213T213000Z", ENV)).rejects.toThrow("BACKUP_MANIFEST_MISSING");
    await expect(putBackupSet(makeSetDir({ "crm.dump.age": "x", "manifest.json": manifestFor({ "crm.dump.age": "other" }) }), "daily/20261213T213000Z", ENV))
      .rejects.toThrow("BACKUP_MANIFEST_MISMATCH:crm.dump.age");
    await expect(putBackupSet(makeSetDir({ "crm.dump.age": "x", "env.age": "e", "manifest.json": manifestFor({ "crm.dump.age": "x" }) }), "daily/20261213T213000Z", ENV))
      .rejects.toThrow("BACKUP_MANIFEST_MISMATCH:env.age");
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses prefixes outside daily/ and predeploy/", async () => {
    const { putBackupSet, getBackupSet } = await import("../scripts/ops/backup-s3");
    const dir = makeSetDir({ "crm.dump.age": "x", "manifest.json": manifestFor({ "crm.dump.age": "x" }) });
    for (const bad of ["daily", "daily/../x", "logs/20261213T213000Z", "daily/20261213T213000Z/", "daily/2026-12-13", "predeploy/20261213T213000Z-a/b"]) {
      await expect(putBackupSet(dir, bad, ENV)).rejects.toThrow("BACKUP_PREFIX_INVALID");
      await expect(getBackupSet(bad, dir, ENV)).rejects.toThrow("BACKUP_PREFIX_INVALID");
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("reports an existing key (If-None-Match refused) as BACKUP_OBJECT_EXISTS", async () => {
    const { putBackupSet } = await import("../scripts/ops/backup-s3");
    const dir = makeSetDir({ "crm.dump.age": "x", "manifest.json": manifestFor({ "crm.dump.age": "x" }) });
    send.mockRejectedValueOnce(Object.assign(new Error("At least one of the pre-conditions you specified did not hold"), { name: "PreconditionFailed", $metadata: { httpStatusCode: 412 } }));
    await expect(putBackupSet(dir, "predeploy/20261213T213000Z-sha-1a2b3c4", ENV)).rejects.toThrow("BACKUP_OBJECT_EXISTS:predeploy/20261213T213000Z-sha-1a2b3c4/crm.dump.age");
    expect(send).toHaveBeenCalledTimes(1); // the manifest is never written after a failed data file
  });

  it("fails verification when the stored object isn't KMS-encrypted or its checksum differs", async () => {
    const { putBackupSet } = await import("../scripts/ops/backup-s3");
    const dir = makeSetDir({ "crm.dump.age": "x", "manifest.json": manifestFor({ "crm.dump.age": "x" }) });
    send.mockImplementation(async (cmd: any) => {
      if (cmd.constructor.name === "HeadObjectCommand") return { ContentLength: 1, ChecksumSHA256: b64(sha256("x")), ServerSideEncryption: "AES256" };
      cmd.input.Body?.resume?.();
      return {};
    });
    await expect(putBackupSet(dir, "daily/20261213T213000Z", ENV)).rejects.toThrow("BACKUP_VERIFY_FAILED:crm.dump.age");
  });

  it("ignores sets without a manifest when finding the latest, across pages", async () => {
    const { latestBackupSet } = await import("../scripts/ops/backup-s3");
    send.mockResolvedValueOnce({
      IsTruncated: true, NextContinuationToken: "page-2",
      Contents: [{ Key: "daily/20261211T213000Z/crm.dump.age" }, { Key: "daily/20261211T213000Z/manifest.json", LastModified: new Date() }],
    });
    send.mockResolvedValueOnce({
      Contents: [
        { Key: "daily/20261212T213000Z/crm.dump.age" }, { Key: "daily/20261212T213000Z/manifest.json", LastModified: new Date() },
        { Key: "daily/20261213T213000Z/crm.dump.age" }, // incomplete: no manifest
        { Key: "daily/not-a-set/manifest.json", LastModified: new Date() }, // not a set name
      ],
    });
    expect(await latestBackupSet("daily", ENV)).toBe("daily/20261212T213000Z");
    const inputs = send.mock.calls.map(([cmd]) => cmd.input);
    expect(inputs[0]).toMatchObject({ Bucket: "crm-backups", Prefix: "daily/" });
    expect(inputs[1].ContinuationToken).toBe("page-2");
  });

  it("returns null and an infinite age when there is no complete set", async () => {
    const { latestBackupSet, backupAgeHours } = await import("../scripts/ops/backup-s3");
    send.mockResolvedValue({ Contents: [{ Key: "daily/20261213T213000Z/crm.dump.age" }] });
    expect(await latestBackupSet("daily", ENV)).toBeNull();
    expect(await backupAgeHours("daily", ENV)).toBe(Number.POSITIVE_INFINITY);
    await expect(latestBackupSet("logs" as any, ENV)).rejects.toThrow("BACKUP_ROOT_INVALID");
  });

  it("measures the age from when the newest manifest was uploaded", async () => {
    const { backupAgeHours } = await import("../scripts/ops/backup-s3");
    const threeHoursAgo = new Date(Date.now() - 3 * 3600_000);
    send.mockResolvedValue({ Contents: [{ Key: "daily/20261213T213000Z/manifest.json", LastModified: threeHoursAgo }] });
    const age = await backupAgeHours("daily", ENV);
    expect(age).toBeGreaterThan(2.99);
    expect(age).toBeLessThan(3.01);
  });

  it("downloads a set, checks every SHA-256 against the manifest, and writes the manifest last", async () => {
    const { getBackupSet } = await import("../scripts/ops/backup-s3");
    const data = { "crm.dump.age": "dump-bytes", "env.age": "env-bytes" };
    const objects: Record<string, string> = { "manifest.json": manifestFor(data), ...data };
    send.mockImplementation(async (cmd: any) => {
      const name = cmd.input.Key.split("/").pop();
      return { Body: Readable.from([Buffer.from(objects[name])]) };
    });
    const dir = join(mkdtempSync(join(tmpdir(), "backup-s3-get-")), "set");
    const result = await getBackupSet("daily/20261213T213000Z", dir, ENV);
    expect(readdirSync(dir).sort()).toEqual(["crm.dump.age", "env.age", "manifest.json"]);
    expect(readFileSync(join(dir, "crm.dump.age"), "utf8")).toBe("dump-bytes");
    expect(result.files.map((file) => file.name)).toEqual(["crm.dump.age", "env.age"]);
    expect(send.mock.calls[0][0].input).toMatchObject({ Bucket: "crm-backups", Key: "daily/20261213T213000Z/manifest.json" });
  });

  it("throws BACKUP_CHECKSUM_MISMATCH for a tampered object and leaves no partial file", async () => {
    const { getBackupSet } = await import("../scripts/ops/backup-s3");
    const data = { "crm.dump.age": "dump-bytes" };
    send.mockImplementation(async (cmd: any) => {
      const name = cmd.input.Key.split("/").pop();
      return { Body: Readable.from([Buffer.from(name === "manifest.json" ? manifestFor(data) : "dump-bytez")]) };
    });
    const dir = join(mkdtempSync(join(tmpdir(), "backup-s3-get-")), "set");
    await expect(getBackupSet("daily/20261213T213000Z", dir, ENV)).rejects.toThrow("BACKUP_CHECKSUM_MISMATCH:crm.dump.age");
    expect(readdirSync(dir)).toEqual([]);
  });

  it("refuses a manifest naming unsafe files", async () => {
    const { getBackupSet } = await import("../scripts/ops/backup-s3");
    send.mockResolvedValue({ Body: Readable.from([Buffer.from(JSON.stringify({ files: [{ name: "../evil.age", bytes: 1, sha256: sha256("x") }] }))]) });
    const dir = join(mkdtempSync(join(tmpdir(), "backup-s3-get-")), "set");
    mkdirSync(dir);
    await expect(getBackupSet("daily/20261213T213000Z", dir, ENV)).rejects.toThrow("BACKUP_MANIFEST_INVALID");
  });
});
