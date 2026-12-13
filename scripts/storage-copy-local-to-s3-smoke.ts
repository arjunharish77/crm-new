/**
 * Local-only check of scripts/storage-copy-local-to-s3.ts. It runs the real script (real AWS SDK:
 * signing, HEAD, checksums, streaming) against a stand-in S3 server on 127.0.0.1, with a temporary
 * FILE_STORAGE_ROOT in the OS temp dir. No database, AWS account or network.
 * Run: tsx scripts/storage-copy-local-to-s3-smoke.ts
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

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

const repo = path.resolve(__dirname, "..");
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");

async function snapshot(root: string) {
  const result: Record<string, string> = {};
  async function walk(directory: string) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) { await walk(absolute); continue; }
      const stat = await fs.lstat(absolute);
      result[path.relative(root, absolute)] = `${stat.size}:${stat.mtimeMs}:${sha(await fs.readFile(absolute))}`;
    }
  }
  await walk(root);
  return result;
}

async function main() {
  const objects = new Map<string, Stored>();
  const requests: Array<{ method: string; key: string; headers: IncomingMessage["headers"] }> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    let body = Buffer.concat(chunks);
    if (String(request.headers["content-encoding"] ?? "").includes("aws-chunked") || String(request.headers["x-amz-content-sha256"] ?? "").startsWith("STREAMING")) body = decodeAwsChunked(body);
    const url = new URL(request.url ?? "/", "http://local");
    const [, bucket, ...rest] = url.pathname.split("/");
    const key = decodeURIComponent(rest.join("/"));
    requests.push({ method: request.method ?? "", key, headers: request.headers });
    const xml = (status: number, code: string) => response.writeHead(status, { "content-type": "application/xml" }).end(request.method === "HEAD" ? undefined : `<Error><Code>${code}</Code></Error>`);
    if (!String(request.headers.authorization ?? "").startsWith("AWS4-HMAC-SHA256 Credential=smoke-access-key/")) return xml(403, "AccessDenied");
    if (bucket !== "crm-smoke-files") return xml(404, "NoSuchBucket");
    if (request.method === "HEAD" && !key) return void response.writeHead(200).end();
    if (request.method === "HEAD") {
      const object = objects.get(key);
      if (!object) return xml(404, "NotFound");
      const headers: Record<string, string | number> = { "content-length": object.body.length, etag: '"smoke"' };
      if (request.headers["x-amz-checksum-mode"] === "ENABLED" && object.headers["x-amz-checksum-sha256"]) {
        headers["x-amz-checksum-sha256"] = String(object.headers["x-amz-checksum-sha256"]);
        headers["x-amz-checksum-type"] = "FULL_OBJECT";
      }
      return void response.writeHead(200, headers).end();
    }
    if (request.method === "PUT") {
      const expected = createHash("sha256").update(body).digest("base64");
      if (request.headers["x-amz-checksum-sha256"] && request.headers["x-amz-checksum-sha256"] !== expected) return xml(400, "BadDigest");
      objects.set(key, { body, headers: request.headers });
      return void response.writeHead(200, { etag: '"smoke"' }).end();
    }
    xml(405, "MethodNotAllowed");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;

  const root = await fs.mkdtemp(path.join(tmpdir(), "crm-copy-smoke-"));
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith("AWS_") || name.startsWith("FILE_STORAGE_")) delete env[name];
  Object.assign(env, {
    FILE_STORAGE_DRIVER: "local", FILE_STORAGE_ROOT: root,
    FILE_STORAGE_S3_BUCKET: "crm-smoke-files", FILE_STORAGE_S3_REGION: "ap-south-1", FILE_STORAGE_S3_PREFIX: "tenant-files",
    FILE_STORAGE_S3_ENDPOINT: `http://127.0.0.1:${port}`, FILE_STORAGE_S3_FORCE_PATH_STYLE: "true",
    AWS_ACCESS_KEY_ID: "smoke-access-key", AWS_SECRET_ACCESS_KEY: "smoke-secret-key", AWS_EC2_METADATA_DISABLED: "true",
  });
  const run = (args: string[], extraEnv: Record<string, string> = {}) => new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    const child = spawn(path.join(repo, "node_modules", ".bin", "tsx"), ["scripts/storage-copy-local-to-s3.ts", ...args], { cwd: repo, env: { ...env, ...extraEnv } });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    child.on("error", reject);
    child.on("close", code => resolve({ code, output }));
  });
  let checks = 0;
  const check = (value: unknown, label: string, output?: string) => { assert.ok(value, output ? `${label}\n--- output ---\n${output}` : label); checks++; };
  const puts = () => requests.filter(request => request.method === "PUT").length;

  const files: Record<string, Buffer> = {
    "invoices/t1/a.pdf": Buffer.from("Invoice ₹2,50,000"),
    "documents/t1/résumé final.pdf": Buffer.from("%PDF-1.7 unicode name"),
    "recordings/t2/2026/12/call.mp3": randomBytes(3 * 1024 * 1024 + 17),
    "exports/t1/empty.csv": Buffer.alloc(0),
  };
  const skippedFiles: Record<string, Buffer> = {
    [`recordings/t2/2026/12/call.mp3.${randomUUID()}.tmp`]: Buffer.from("leftover spool"),
    "exports/stale.tmp": Buffer.from("tmp"),
    "exports/t1/bad\nname.csv": Buffer.from("a,b"),
  };
  for (const [relative, data] of Object.entries({ ...files, ...skippedFiles })) {
    await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await fs.writeFile(path.join(root, relative), data);
  }
  const before = await snapshot(root);
  const allOutput: string[] = [];

  try {
    // No S3 configuration: refuses before touching anything, whatever FILE_STORAGE_DRIVER says.
    let result = await run(["--apply"], { FILE_STORAGE_S3_BUCKET: "", FILE_STORAGE_DRIVER: "s3" });
    allOutput.push(result.output);
    check(result.code === 2 && /Refusing to run: S3 is not configured/.test(result.output) && requests.length === 0, "refuses to run without the S3 bucket setting", result.output);
    result = await run([], { FILE_STORAGE_S3_BUCKET: "crm-wrong-bucket" });
    check(result.code === 2 && /Refusing to run: the bucket cannot be reached/.test(result.output) && puts() === 0 && !requests.some(request => request.key), "an unreachable bucket stops the run before any file", result.output);
    result = await run(["--bogus"]);
    check(result.code === 2 && !requests.some(request => request.key), "an unknown argument is a usage error", result.output);

    // Dry run: lists everything with counts and bytes, uploads nothing.
    result = await run([]);
    allOutput.push(result.output);
    const total = Object.values(files).reduce((sum, data) => sum + data.length, 0);
    check(result.code === 0 && puts() === 0 && objects.size === 0, "dry run copies nothing", result.output);
    check(/DRY RUN/.test(result.output) && (result.output.match(/would copy /g) ?? []).length === 4 && new RegExp(`would copy: +4 \\(${total.toLocaleString("en-US")} bytes`).test(result.output), "dry run lists 4 files with the total bytes", result.output);
    check(/skip temp file "recordings\/t2\/2026\/12\/call\.mp3\.[0-9a-f-]+\.tmp"/.test(result.output) && /skip temp file "exports\/stale\.tmp"/.test(result.output), "temp files are skipped", result.output);
    check(/skip invalid name "exports\/t1\/bad\\nname\.csv": name contains a control character/.test(result.output) && /skipped, invalid names: 1/.test(result.output), "the invalid name is reported and skipped", result.output);

    // Apply: every file copied byte for byte under the prefix, encrypted, checksum verified by "S3".
    result = await run(["--apply"]);
    allOutput.push(result.output);
    check(result.code === 0 && /copied: +4 /.test(result.output) && /failed: +0/.test(result.output), "apply copies all 4 files", result.output);
    for (const [relative, data] of Object.entries(files)) {
      const stored = objects.get(`tenant-files/${relative}`);
      check(stored?.body.equals(data), `${JSON.stringify(relative)} is stored with the exact bytes`);
      check(stored?.headers["x-amz-checksum-sha256"] === Buffer.from(sha(data), "hex").toString("base64") && stored?.headers["x-amz-server-side-encryption"] === "AES256" && !stored?.headers["x-amz-acl"], `${JSON.stringify(relative)} was uploaded with its SHA-256, SSE-S3 and no ACL`);
    }
    check(objects.size === 4 && ![...objects.keys()].some(key => key.endsWith(".tmp") || key.includes("\n")), "no temp file or invalid name reached S3");

    // Second run: everything already there, nothing uploaded.
    const putsAfterApply = puts();
    result = await run(["--apply"]);
    allOutput.push(result.output);
    check(result.code === 0 && puts() === putsAfterApply && /copied: +0 /.test(result.output) && /skipped, already in S3: 4/.test(result.output), "a second run skips everything", result.output);

    // Verify: HEAD with checksum mode, stored SHA-256 compared with the local file.
    result = await run(["--verify"]);
    allOutput.push(result.output);
    check(result.code === 0 && /skipped, already in S3: 4 \(4 SHA-256 verified\)/.test(result.output) && requests.some(request => request.method === "HEAD" && request.headers["x-amz-checksum-mode"] === "ENABLED"), "--verify passes for every object", result.output);

    // Resume: a missing object is copied again, the rest skipped.
    objects.delete("tenant-files/invoices/t1/a.pdf");
    result = await run(["--apply", "--verify"]);
    allOutput.push(result.output);
    check(result.code === 0 && /copied: +1 /.test(result.output) && /skipped, already in S3: 3/.test(result.output) && objects.get("tenant-files/invoices/t1/a.pdf")?.body.equals(files["invoices/t1/a.pdf"]), "a later run copies only what is missing", result.output);

    // A differing object (same size, other bytes) fails verification and is never overwritten.
    const original = objects.get("tenant-files/documents/t1/résumé final.pdf")!;
    const tampered = Buffer.from(original.body.toString("latin1").replace("unicode", "UNICODE"), "latin1");
    objects.set("tenant-files/documents/t1/résumé final.pdf", { body: tampered, headers: { ...original.headers, "x-amz-checksum-sha256": Buffer.from(sha(tampered), "hex").toString("base64") } });
    const putsBeforeConflict = puts();
    result = await run(["--apply", "--verify"]);
    allOutput.push(result.output);
    check(result.code === 1 && /failed: +1/.test(result.output) && /Failures:\n {2}"documents\/t1\/résumé final\.pdf": already in S3 with the same size but a different SHA-256/.test(result.output), "a checksum mismatch is a failure with a non-zero exit", result.output);
    check(puts() === putsBeforeConflict && objects.get("tenant-files/documents/t1/résumé final.pdf")?.body.equals(tampered), "the differing object is not overwritten");
    objects.set("tenant-files/documents/t1/résumé final.pdf", original);

    // The source is untouched and no secret was printed.
    check(JSON.stringify(await snapshot(root)) === JSON.stringify(before), "local files are unchanged (names, sizes, mtimes, bytes)");
    check(!allOutput.join("\n").includes("smoke-secret-key"), "the secret key is never printed");
    console.log(`storage-copy-local-to-s3-smoke: ${checks} checks passed`);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(root, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
