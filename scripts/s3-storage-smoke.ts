/**
 * Local-only check of the S3 private-file driver against a stand-in S3 server on 127.0.0.1. It uses
 * the real AWS SDK (request signing, headers, checksums, streaming) but no AWS account, bucket or
 * network. No database is used.
 * Run: tsx scripts/s3-storage-smoke.ts
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";

type Stored = { body: Buffer; headers: IncomingMessage["headers"] };

// aws-chunked bodies: "<hex size>[;chunk-signature=...]\r\n<data>\r\n" ... "0\r\n" [trailers] "\r\n"
function decodeAwsChunked(raw: Buffer) {
  const parts: Buffer[] = [];
  let offset = 0;
  while (offset < raw.length) {
    const lineEnd = raw.indexOf("\r\n", offset);
    if (lineEnd < 0) break;
    const size = parseInt(raw.subarray(offset, lineEnd).toString("latin1").split(";")[0], 16);
    offset = lineEnd + 2;
    if (!size) break;
    parts.push(raw.subarray(offset, offset + size));
    offset += size + 2;
  }
  return Buffer.concat(parts);
}

async function main() {
  const objects = new Map<string, Stored>();
  const requests: Array<{ method: string; url: string; headers: IncomingMessage["headers"] }> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    let body = Buffer.concat(chunks);
    if (String(request.headers["content-encoding"] ?? "").includes("aws-chunked") || String(request.headers["x-amz-content-sha256"] ?? "").startsWith("STREAMING")) body = decodeAwsChunked(body);
    requests.push({ method: request.method ?? "", url: request.url ?? "", headers: request.headers });
    const url = new URL(request.url ?? "/", "http://local");
    const [, bucket, ...rest] = url.pathname.split("/");
    const key = decodeURIComponent(rest.join("/"));
    const xml = (status: number, code: string) => response.writeHead(status, { "content-type": "application/xml" }).end(`<Error><Code>${code}</Code></Error>`);
    if (!String(request.headers.authorization ?? "").startsWith("AWS4-HMAC-SHA256 Credential=smoke-access-key/")) return xml(403, "AccessDenied");
    if (bucket !== "crm-smoke-files") return xml(404, "NoSuchBucket");
    if (request.method === "HEAD" && !key) return void response.writeHead(200).end();
    if (request.method === "PUT") {
      const expected = createHash("sha256").update(body).digest("base64");
      if (request.headers["x-amz-checksum-sha256"] && request.headers["x-amz-checksum-sha256"] !== expected) return xml(400, "BadDigest");
      objects.set(key, { body, headers: request.headers });
      return void response.writeHead(200, { etag: '"smoke"' }).end();
    }
    if (request.method === "GET") {
      const object = objects.get(key);
      if (!object) return xml(404, "NoSuchKey");
      return void response.writeHead(200, { "content-type": String(object.headers["content-type"] ?? ""), "content-length": object.body.length }).end(object.body);
    }
    if (request.method === "DELETE") { objects.delete(key); return void response.writeHead(204).end(); }
    xml(405, "MethodNotAllowed");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  Object.assign(process.env, {
    FILE_STORAGE_DRIVER: "s3", FILE_STORAGE_S3_BUCKET: "crm-smoke-files", FILE_STORAGE_S3_REGION: "ap-south-1", FILE_STORAGE_S3_PREFIX: "tenant-files",
    FILE_STORAGE_S3_ENDPOINT: `http://127.0.0.1:${port}`, FILE_STORAGE_S3_FORCE_PATH_STYLE: "true",
    AWS_ACCESS_KEY_ID: "smoke-access-key", AWS_SECRET_ACCESS_KEY: "smoke-secret-key",
  });
  delete process.env.FILE_STORAGE_S3_KMS_KEY_ID;
  delete process.env.AWS_SESSION_TOKEN;
  delete process.env.AWS_PROFILE;
  const storage = await import("../src/lib/storage/file-storage");
  const s3 = await import("../src/lib/storage/s3-storage");
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const tempFiles = () => readdirSync(tmpdir()).filter(name => name.startsWith("crm-upload-")).length;
  const tempBefore = tempFiles();

  try {
    // Buffer write, encrypted at rest, checksum verified by "S3", private key under the prefix.
    const data = Buffer.from("Generated S3 smoke invoice ₹2,50,000");
    const written = await storage.writePrivateFile("invoices/t1/a.pdf", data, { bucket: "private", contentType: "application/pdf" });
    const stored = objects.get("tenant-files/invoices/t1/a.pdf");
    check(written.driver === "s3" && written.byteSize === data.length && written.checksum === createHash("sha256").update(data).digest("hex"), "write returns the S3 driver, size and SHA-256");
    check(stored && stored.body.equals(data), "the object is stored under the prefix with the exact bytes");
    check(stored?.headers["x-amz-server-side-encryption"] === "AES256", "objects are encrypted at rest (SSE-S3)");
    check(stored?.headers["content-type"] === "application/pdf", "content type is kept");
    check(!stored?.headers["x-amz-acl"], "no public ACL is ever sent");
    check(requests.every(request => String(request.headers.authorization).includes("/ap-south-1/s3/aws4_request")), "requests are SigV4-signed for ap-south-1");
    check((await storage.readPrivateFile("invoices/t1/a.pdf")).equals(data), "read returns the same bytes");

    // Streamed write (call recordings): spooled with size/hash checks, uploaded, temp removed.
    const parts = [Buffer.from("ID3-recording-"), Buffer.from("x".repeat(70_000)), Buffer.from("-end")];
    const stream = new ReadableStream<Uint8Array>({ start(controller) { for (const part of parts) controller.enqueue(new Uint8Array(part)); controller.close(); } });
    const recording = await storage.writePrivateFileStream("recordings/t1/call.mp3", stream, { maxBytes: 1_000_000, contentType: "audio/mpeg" });
    const whole = Buffer.concat(parts);
    check(recording.byteSize === whole.length && recording.prefix.equals(whole.subarray(0, 16)), "streamed write keeps size and leading bytes");
    check(objects.get("tenant-files/recordings/t1/call.mp3")?.body.equals(whole), "streamed object matches byte for byte");
    check(tempFiles() === tempBefore, "the upload temp file is removed after success");
    const tooBig = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(Buffer.alloc(2048))); controller.close(); } });
    await assert.rejects(storage.writePrivateFileStream("recordings/t1/big.mp3", tooBig, { maxBytes: 1024 }), /PRIVATE_FILE_TOO_LARGE/);
    check(!objects.has("tenant-files/recordings/t1/big.mp3") && tempFiles() === tempBefore, "an oversized stream uploads nothing and leaves no temp file");

    // Delete is idempotent; a missing file reads like a missing local file.
    await storage.deletePrivateFile("invoices/t1/a.pdf");
    await storage.deletePrivateFile("invoices/t1/a.pdf");
    check(!objects.has("tenant-files/invoices/t1/a.pdf"), "delete removes the object, and repeating it succeeds");
    await assert.rejects(storage.readPrivateFile("invoices/t1/a.pdf"), (error: any) => error?.code === "ENOENT");
    checks++;

    // Keys can only mean their literal path.
    for (const bad of ["../escape.pdf", "a/../../b", "a//b", "./a"]) {
      await assert.rejects(storage.writePrivateFile(bad, data), /INVALID_STORAGE_PATH/);
    }
    checks++;

    // Health probe and wrong bucket.
    check((await s3.probeS3Bucket()).bucket === "crm-smoke-files", "health probe reaches the bucket (HeadBucket only)");
    process.env.FILE_STORAGE_S3_BUCKET = "crm-wrong-bucket";
    await assert.rejects(s3.probeS3Bucket());
    checks++;
    process.env.FILE_STORAGE_S3_BUCKET = "crm-smoke-files";

    // SSE-KMS when a key is configured.
    process.env.FILE_STORAGE_S3_KMS_KEY_ID = "arn:aws:kms:ap-south-1:000000000000:key/smoke";
    await storage.writePrivateFile("exports/t1/e.csv", Buffer.from("a,b\n"), { contentType: "text/csv" });
    const kms = objects.get("tenant-files/exports/t1/e.csv");
    check(kms?.headers["x-amz-server-side-encryption"] === "aws:kms" && kms?.headers["x-amz-server-side-encryption-aws-kms-key-id"] === process.env.FILE_STORAGE_S3_KMS_KEY_ID, "SSE-KMS is used with the configured key");
    delete process.env.FILE_STORAGE_S3_KMS_KEY_ID;

    // Missing configuration fails clearly instead of falling back to local disk.
    process.env.FILE_STORAGE_S3_BUCKET = "";
    await assert.rejects(storage.writePrivateFile("x/y.txt", data), /S3_STORAGE_NOT_CONFIGURED:FILE_STORAGE_S3_BUCKET/);
    checks++;
    console.log(`s3-storage-smoke: ${checks} checks passed`);
  } finally {
    s3.resetS3ClientForTests();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
