import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Unit coverage for the S3 private-file driver with the SDK mocked; scripts/s3-storage-smoke.ts
// runs the real SDK against a local stand-in S3 server.
const sdk = vi.hoisted(() => ({ sent: [] as any[], reply: vi.fn(async (_command: any): Promise<any> => ({})), clients: [] as any[] }));
vi.mock("@aws-sdk/client-s3", () => {
  class Command { input: any; constructor(input: any) { this.input = input; } }
  return {
    S3Client: class { config: any; constructor(config: any) { this.config = config; sdk.clients.push(config); } async send(command: any) { sdk.sent.push(command); return sdk.reply(command); } },
    PutObjectCommand: class PutObjectCommand extends Command {},
    GetObjectCommand: class GetObjectCommand extends Command {},
    DeleteObjectCommand: class DeleteObjectCommand extends Command {},
    HeadBucketCommand: class HeadBucketCommand extends Command {},
  };
});

import { deleteS3Object, getS3Object, probeS3Bucket, putS3Object, resetS3ClientForTests, s3ObjectKey, s3StorageConfig } from "@/lib/storage/s3-storage";

const ENV = ["FILE_STORAGE_S3_BUCKET", "FILE_STORAGE_S3_REGION", "FILE_STORAGE_S3_PREFIX", "FILE_STORAGE_S3_ENDPOINT", "FILE_STORAGE_S3_FORCE_PATH_STYLE", "FILE_STORAGE_S3_KMS_KEY_ID"];
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const key of ENV) { saved[key] = process.env[key]; delete process.env[key]; }
  process.env.FILE_STORAGE_S3_BUCKET = "crm-app-files";
  sdk.sent = []; sdk.clients = []; sdk.reply.mockReset().mockResolvedValue({});
  resetS3ClientForTests();
});
afterEach(() => { for (const key of ENV) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; } });

describe("S3 storage configuration", () => {
  it("defaults to Mumbai, virtual-hosted style, SSE-S3 and no prefix", () => {
    expect(s3StorageConfig()).toEqual({ bucket: "crm-app-files", region: "ap-south-1", prefix: "", endpoint: null, forcePathStyle: false, kmsKeyId: null });
  });
  it.each(["", "UPPER", "a", "bad_bucket!", "-starts-with-dash"])("refuses an invalid bucket name %j", (bucket) => {
    process.env.FILE_STORAGE_S3_BUCKET = bucket;
    expect(() => s3StorageConfig()).toThrow("S3_STORAGE_NOT_CONFIGURED:FILE_STORAGE_S3_BUCKET");
  });
  it("trims slashes from the prefix and refuses a traversing prefix", () => {
    process.env.FILE_STORAGE_S3_PREFIX = "/crm/files/";
    expect(s3StorageConfig().prefix).toBe("crm/files");
    process.env.FILE_STORAGE_S3_PREFIX = "crm/../other";
    expect(() => s3StorageConfig()).toThrow("FILE_STORAGE_S3_PREFIX");
  });
});

describe("S3 object keys", () => {
  it("puts keys under the prefix", () => {
    expect(s3ObjectKey({ ...s3StorageConfig(), prefix: "crm" }, "exports/t1/a.csv")).toBe("crm/exports/t1/a.csv");
  });
  it.each(["", "../a", "a/../b", "a//b", "./a", "a/.", "a\0b"])("refuses %j", (key) => {
    expect(() => s3ObjectKey(s3StorageConfig(), key)).toThrow("INVALID_STORAGE_PATH");
  });
});

describe("S3 operations", () => {
  it("uploads privately with SSE-S3, the SHA-256 for S3 to verify and the content type", async () => {
    await putS3Object("exports/a.csv", Buffer.from("a,b"), "ab".repeat(32), "text/csv");
    const put = sdk.sent[0];
    expect(put.constructor.name).toBe("PutObjectCommand");
    expect(put.input).toMatchObject({ Bucket: "crm-app-files", Key: "exports/a.csv", ContentLength: 3, ContentType: "text/csv", ServerSideEncryption: "AES256", ChecksumSHA256: Buffer.from("ab".repeat(32), "hex").toString("base64") });
    expect(put.input.ACL).toBeUndefined();
  });
  it("uses SSE-KMS when a key is configured", async () => {
    process.env.FILE_STORAGE_S3_KMS_KEY_ID = "kms-key-1";
    await putS3Object("a.txt", Buffer.from("x"), "00".repeat(32), null);
    expect(sdk.sent[0].input).toMatchObject({ ServerSideEncryption: "aws:kms", SSEKMSKeyId: "kms-key-1", ContentType: "application/octet-stream" });
  });
  it("passes the endpoint and path style only when set (test servers)", async () => {
    process.env.FILE_STORAGE_S3_ENDPOINT = "http://127.0.0.1:9000";
    process.env.FILE_STORAGE_S3_FORCE_PATH_STYLE = "true";
    await deleteS3Object("a.txt");
    expect(sdk.clients.at(-1)).toEqual({ region: "ap-south-1", forcePathStyle: true, endpoint: "http://127.0.0.1:9000" });
  });
  it("reads bytes and maps a missing object to ENOENT", async () => {
    sdk.reply.mockResolvedValueOnce({ Body: { transformToByteArray: async () => new Uint8Array([104, 105]) } });
    expect((await getS3Object("a.txt")).toString()).toBe("hi");
    sdk.reply.mockRejectedValueOnce(Object.assign(new Error("missing"), { name: "NoSuchKey" }));
    await expect(getS3Object("gone.txt")).rejects.toMatchObject({ code: "ENOENT" });
    sdk.reply.mockRejectedValueOnce(Object.assign(new Error("denied"), { name: "AccessDenied", $metadata: { httpStatusCode: 403 } }));
    await expect(getS3Object("a.txt")).rejects.toThrow("denied");
  });
  it("treats deleting a missing object as success but surfaces other errors", async () => {
    sdk.reply.mockRejectedValueOnce(Object.assign(new Error("nf"), { $metadata: { httpStatusCode: 404 } }));
    await expect(deleteS3Object("gone.txt")).resolves.toBeUndefined();
    sdk.reply.mockRejectedValueOnce(Object.assign(new Error("denied"), { name: "AccessDenied" }));
    await expect(deleteS3Object("a.txt")).rejects.toThrow("denied");
  });
  it("probes the bucket with HeadBucket only", async () => {
    expect(await probeS3Bucket()).toEqual({ bucket: "crm-app-files", region: "ap-south-1" });
    expect(sdk.sent.map(command => command.constructor.name)).toEqual(["HeadBucketCommand"]);
  });
});
