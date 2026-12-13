import { createHash } from "crypto";
import { promises as fs } from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { headS3Object, resetS3ClientForTests, type S3StorageConfig } from "@/lib/storage/s3-storage";
import {
  decideCopy,
  isTempFileName,
  planLocalCopy,
  runLocalToS3Copy,
  sha256File,
  storageKeyProblem,
  summaryLines,
  type CopyDeps,
  type RemoteObject,
} from "@/lib/storage/storage-copy";

// The SDK is mocked only for the headS3Object helper; the copy logic gets its S3 calls injected.
const sdk = vi.hoisted(() => ({ sent: [] as any[], reply: vi.fn(async (_command: any): Promise<any> => ({})) }));
vi.mock("@aws-sdk/client-s3", () => {
  class Command { input: any; constructor(input: any) { this.input = input; } }
  return {
    S3Client: class { async send(command: any) { sdk.sent.push(command); return sdk.reply(command); } },
    PutObjectCommand: class PutObjectCommand extends Command {},
    GetObjectCommand: class GetObjectCommand extends Command {},
    DeleteObjectCommand: class DeleteObjectCommand extends Command {},
    HeadBucketCommand: class HeadBucketCommand extends Command {},
    HeadObjectCommand: class HeadObjectCommand extends Command {},
  };
});

// Planning logic of scripts/storage-copy-local-to-s3.ts; scripts/storage-copy-local-to-s3-smoke.ts
// runs the real script and SDK against a local stand-in S3 server.
const config: S3StorageConfig = { bucket: "crm-app-files", region: "ap-south-1", prefix: "", endpoint: null, forcePathStyle: false, kmsKeyId: null };
const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

let root: string;
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), "crm-copy-test-")); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

async function put(relative: string, data: string | Buffer) {
  const absolute = path.join(root, relative);
  await fs.mkdir(path.dirname(absolute), { recursive: true });
  await fs.writeFile(absolute, data);
}

describe("temp files and key rules", () => {
  it.each(["a.tmp", "A.TMP", "recordings/t1/call.mp3.0b6c2a4e-1f1e-4c1b-9d7e-2f4b8f9d0a11.tmp", "crm-upload-1234.tmp"])("treats %j as a temp file", (name) => {
    expect(isTempFileName(name)).toBe(true);
  });
  it.each(["a.pdf", "tmp", "a.tmp.pdf", "a.tmpx"])("does not treat %j as a temp file", (name) => {
    expect(isTempFileName(name)).toBe(false);
  });
  it("accepts ordinary CRM keys, including non-ASCII names", () => {
    expect(storageKeyProblem(config, "invoices/t1/a.pdf")).toBeNull();
    expect(storageKeyProblem(config, "documents/t1/résumé ₹ final.pdf")).toBeNull();
  });
  it.each(["", "../a", "a/../b", "a//b", "./a", "a\0b"])("applies the existing key rules to %j", (key) => {
    expect(storageKeyProblem(config, key)).toMatch(/INVALID_STORAGE_PATH/);
  });
  it("refuses control characters, non-UTF-8 names and keys over 1024 bytes (counting the prefix)", () => {
    expect(storageKeyProblem(config, "a/bad\nname.txt")).toMatch(/control character/);
    expect(storageKeyProblem(config, "a/bad\u007fname.txt")).toMatch(/control character/);
    expect(storageKeyProblem(config, "a/�.txt")).toMatch(/UTF-8/);
    const key = `${"a".repeat(200)}/${"b".repeat(200)}/${"c".repeat(200)}/${"d".repeat(200)}/${"e".repeat(200)}.txt`;
    expect(storageKeyProblem(config, key)).toBeNull();
    expect(storageKeyProblem({ ...config, prefix: "x".repeat(30) }, key)).toMatch(/1024-byte/);
  });
});

describe("planning the copy", () => {
  it("walks nested files in a stable order with sizes and keys relative to the root", async () => {
    await put("invoices/t1/b.pdf", "bb");
    await put("invoices/t1/a.pdf", "a");
    await put("recordings/t2/2026/call.mp3", "x".repeat(10));
    await put("top.txt", "");
    const plan = await planLocalCopy(root, { ...config, prefix: "tenant-files" });
    expect(plan.files.map(file => [file.key, file.byteSize])).toEqual([
      ["invoices/t1/a.pdf", 1], ["invoices/t1/b.pdf", 2], ["recordings/t2/2026/call.mp3", 10], ["top.txt", 0],
    ]);
    expect(plan.files[0].absolute).toBe(path.join(root, "invoices", "t1", "a.pdf"));
    expect(plan.temp).toEqual([]);
    expect(plan.invalid).toEqual([]);
  });
  it("skips temp files, reports invalid names and symlinks, and never follows links", async () => {
    await put("recordings/t1/call.mp3", "audio");
    await put("recordings/t1/call.mp3.0b6c2a4e-1f1e-4c1b-9d7e-2f4b8f9d0a11.tmp", "partial");
    await put("exports/stale.tmp", "x");
    await put("exports/bad\nname.csv", "a,b");
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "crm-copy-outside-"));
    try {
      await fs.writeFile(path.join(outside, "secret.txt"), "outside");
      await fs.symlink(path.join(outside, "secret.txt"), path.join(root, "link.txt"));
      await fs.symlink(outside, path.join(root, "linked-dir"));
      const plan = await planLocalCopy(root, config);
      expect(plan.files.map(file => file.key)).toEqual(["recordings/t1/call.mp3"]);
      expect(plan.temp).toEqual(["exports/stale.tmp", "recordings/t1/call.mp3.0b6c2a4e-1f1e-4c1b-9d7e-2f4b8f9d0a11.tmp"]);
      expect(plan.invalid).toEqual([{ relative: "exports/bad\nname.csv", reason: "name contains a control character" }]);
      expect(plan.unsupported.map(item => item.relative).sort()).toEqual(["link.txt", "linked-dir"]);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });
  it("records an unreadable root instead of throwing", async () => {
    const plan = await planLocalCopy(path.join(root, "missing"), config);
    expect(plan.files).toEqual([]);
    expect(plan.unreadable[0]).toMatchObject({ relative: "." });
    expect(plan.unreadable[0].reason).toMatch(/ENOENT/);
  });
  it("hashes files by streaming them", async () => {
    await put("big.bin", Buffer.alloc(300_000, 7));
    expect(await sha256File(path.join(root, "big.bin"))).toEqual({ checksum: sha(Buffer.alloc(300_000, 7)), byteSize: 300_000 });
  });
});

describe("existing objects", () => {
  it("uploads when missing and skips the same size", () => {
    expect(decideCopy({ byteSize: 5 }, null, false)).toEqual({ action: "upload" });
    expect(decideCopy({ byteSize: 5 }, { byteSize: 5, checksumSha256: null }, false)).toEqual({ action: "skip", verified: false });
  });
  it("never overwrites an object with a different size", () => {
    expect(decideCopy({ byteSize: 5 }, { byteSize: 6, checksumSha256: null }, false)).toMatchObject({ action: "conflict" });
  });
  it("with verify, requires the same stored SHA-256", () => {
    const local = { byteSize: 5, checksum: sha("hello") };
    expect(decideCopy(local, { byteSize: 5, checksumSha256: sha("hello") }, true)).toEqual({ action: "skip", verified: true });
    expect(decideCopy(local, { byteSize: 5, checksumSha256: sha("world") }, true)).toMatchObject({ action: "conflict", reason: expect.stringMatching(/different SHA-256/) });
    expect(decideCopy(local, { byteSize: 5, checksumSha256: null }, true)).toMatchObject({ action: "conflict", reason: expect.stringMatching(/cannot be verified/) });
  });
});

describe("running the copy", () => {
  function fakeS3(initial: Record<string, { body: Buffer }> = {}) {
    const objects = new Map(Object.entries(initial));
    const puts: Array<{ key: string; byteSize: number; checksum: string; filePath: string }> = [];
    const lines: string[] = [];
    const deps: CopyDeps = {
      head: vi.fn(async (key: string): Promise<RemoteObject> => {
        const object = objects.get(key);
        return object ? { byteSize: object.body.length, checksumSha256: sha(object.body) } : null;
      }),
      put: vi.fn(async (key, body, checksum) => {
        puts.push({ key, byteSize: body.byteSize, checksum, filePath: body.filePath });
        objects.set(key, { body: await fs.readFile(body.filePath) });
      }),
      log: line => { lines.push(line); },
    };
    return { objects, puts, lines, deps };
  }

  it("dry run lists files and copies nothing", async () => {
    await put("a/one.txt", "one");
    await put("b/two.txt", "two!");
    const s3 = fakeS3();
    const plan = await planLocalCopy(root, config);
    const summary = await runLocalToS3Copy(plan, { apply: false, verify: false }, s3.deps);
    expect(s3.deps.put).not.toHaveBeenCalled();
    expect(summary).toMatchObject({ copied: 0, wouldCopy: 2, wouldCopyBytes: 7, skipped: 0, failures: [] });
    expect(s3.lines).toEqual(["[1/2] would copy a/one.txt (3 bytes)", "[2/2] would copy b/two.txt (4 bytes)"]);
    expect(summaryLines(plan, summary).join("\n")).toMatch(/would copy: +2 \(7 bytes\)/);
  });
  it("apply uploads with the SHA-256 and size, and a second run skips everything", async () => {
    await put("a/one.txt", "one");
    await put("b/two.txt", "two!");
    const s3 = fakeS3();
    const plan = await planLocalCopy(root, config);
    const first = await runLocalToS3Copy(plan, { apply: true, verify: false }, s3.deps);
    expect(first).toMatchObject({ copied: 2, copiedBytes: 7, failures: [] });
    expect(s3.puts).toEqual([
      { key: "a/one.txt", byteSize: 3, checksum: sha("one"), filePath: path.join(root, "a", "one.txt") },
      { key: "b/two.txt", byteSize: 4, checksum: sha("two!"), filePath: path.join(root, "b", "two.txt") },
    ]);
    const second = await runLocalToS3Copy(plan, { apply: true, verify: true }, s3.deps);
    expect(second).toMatchObject({ copied: 0, skipped: 2, verified: 2, failures: [] });
    expect(s3.deps.head).toHaveBeenLastCalledWith("b/two.txt", { checksum: true });
    expect(s3.puts).toHaveLength(2);
  });
  it("skips objects already in S3 and reports conflicts without overwriting", async () => {
    await put("same.txt", "same");
    await put("changed.txt", "local version");
    await put("new.txt", "new");
    const s3 = fakeS3({ "same.txt": { body: Buffer.from("same") }, "changed.txt": { body: Buffer.from("remote") } });
    const plan = await planLocalCopy(root, config);
    const summary = await runLocalToS3Copy(plan, { apply: true, verify: false }, s3.deps);
    expect(summary).toMatchObject({ copied: 1, skipped: 1 });
    expect(summary.failures).toEqual([{ key: "changed.txt", error: expect.stringMatching(/different size/) }]);
    expect(s3.objects.get("changed.txt")?.body.toString()).toBe("remote");
    expect(s3.puts.map(item => item.key)).toEqual(["new.txt"]);
  });
  it("counts HEAD and upload errors as failures and keeps going", async () => {
    await put("a.txt", "a");
    await put("b.txt", "b");
    await put("c.txt", "c");
    const s3 = fakeS3();
    vi.mocked(s3.deps.head).mockRejectedValueOnce(Object.assign(new Error("Forbidden"), { name: "Forbidden", $metadata: { httpStatusCode: 403 } }));
    vi.mocked(s3.deps.put).mockRejectedValueOnce(Object.assign(new Error("checksum mismatch"), { name: "BadDigest" }));
    const plan = await planLocalCopy(root, config);
    const summary = await runLocalToS3Copy(plan, { apply: true, verify: false }, s3.deps);
    expect(summary.copied).toBe(1);
    expect(summary.failures).toEqual([
      { key: "a.txt", error: expect.stringMatching(/Forbidden.*s3:ListBucket/) },
      { key: "b.txt", error: "BadDigest: checksum mismatch" },
    ]);
    expect(summaryLines(plan, summary).join("\n")).toMatch(/Failures:\n {2}"a\.txt": Forbidden/);
  });
  it("counts unreadable entries as failures", async () => {
    const plan = await planLocalCopy(path.join(root, "missing"), config);
    const summary = await runLocalToS3Copy(plan, { apply: true, verify: false }, fakeS3().deps);
    expect(summary.failures).toHaveLength(1);
  });
});

describe("headS3Object", () => {
  const saved = { bucket: process.env.FILE_STORAGE_S3_BUCKET, prefix: process.env.FILE_STORAGE_S3_PREFIX };
  beforeEach(() => {
    process.env.FILE_STORAGE_S3_BUCKET = "crm-app-files";
    process.env.FILE_STORAGE_S3_PREFIX = "tenant-files";
    sdk.sent = []; sdk.reply.mockReset().mockResolvedValue({});
    resetS3ClientForTests();
  });
  afterEach(() => {
    if (saved.bucket === undefined) delete process.env.FILE_STORAGE_S3_BUCKET; else process.env.FILE_STORAGE_S3_BUCKET = saved.bucket;
    if (saved.prefix === undefined) delete process.env.FILE_STORAGE_S3_PREFIX; else process.env.FILE_STORAGE_S3_PREFIX = saved.prefix;
  });
  it("returns the size, and the stored SHA-256 as hex only when asked", async () => {
    sdk.reply.mockResolvedValueOnce({ ContentLength: 5 });
    expect(await headS3Object("a/b.txt")).toEqual({ byteSize: 5, checksumSha256: null });
    expect(sdk.sent[0].constructor.name).toBe("HeadObjectCommand");
    expect(sdk.sent[0].input).toEqual({ Bucket: "crm-app-files", Key: "tenant-files/a/b.txt" });
    sdk.reply.mockResolvedValueOnce({ ContentLength: 5, ChecksumSHA256: Buffer.from(sha("hello"), "hex").toString("base64"), ChecksumType: "FULL_OBJECT" });
    expect(await headS3Object("a/b.txt", { checksum: true })).toEqual({ byteSize: 5, checksumSha256: sha("hello") });
    expect(sdk.sent[1].input).toMatchObject({ ChecksumMode: "ENABLED" });
  });
  it("ignores composite (multipart) checksums", async () => {
    sdk.reply.mockResolvedValueOnce({ ContentLength: 5, ChecksumSHA256: "abc=-2", ChecksumType: "COMPOSITE" });
    expect(await headS3Object("a.txt", { checksum: true })).toEqual({ byteSize: 5, checksumSha256: null });
  });
  it("returns null for a missing object and throws on other errors", async () => {
    sdk.reply.mockRejectedValueOnce(Object.assign(new Error("nf"), { name: "NotFound", $metadata: { httpStatusCode: 404 } }));
    expect(await headS3Object("gone.txt")).toBeNull();
    sdk.reply.mockRejectedValueOnce(Object.assign(new Error("Forbidden"), { $metadata: { httpStatusCode: 403 } }));
    await expect(headS3Object("a.txt")).rejects.toThrow("Forbidden");
    await expect(headS3Object("a//b")).rejects.toThrow("INVALID_STORAGE_PATH");
  });
});
