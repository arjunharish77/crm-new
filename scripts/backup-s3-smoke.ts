/**
 * Phase B B1-1 (OPS-1): local-only check of the backup bucket CLI (scripts/ops/backup-s3.ts) against a
 * stand-in S3 server on 127.0.0.1. It uses the real AWS SDK (SigV4, headers, checksums, streaming,
 * pagination) and runs the real CLI as a child process, but no AWS account, bucket or network. No
 * database is used.
 * Run: tsx scripts/backup-s3-smoke.ts
 *
 * The stand-in server is copied from scripts/s3-storage-smoke.ts (aws-chunked decoding, in-memory
 * objects) and extended with If-None-Match, HEAD checksums and ListObjectsV2.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

type Stored = { body: Buffer; headers: IncomingMessage["headers"]; lastModified: Date };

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

const BUCKET = "crm-smoke-backups";
const KMS = "arn:aws:kms:ap-south-1:000000000000:key/backup-smoke";
const PAGE_SIZE = 3; // small pages so ListObjectsV2 pagination is exercised
const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const xmlEscape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
// The SDK may print a warning line (e.g. after a refused streaming PUT); the CLI's JSON is the last line.
const lastJson = (text: string) => JSON.parse(text.trim().split("\n").at(-1) ?? "");

function writeSet(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "backup-s3-smoke-set-"));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  const manifest = {
    format: 1,
    createdAt: new Date().toISOString(),
    files: Object.entries(files).map(([name, body]) => ({ name, bytes: Buffer.byteLength(body), sha256: sha256(body) })),
  };
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return dir;
}

function runCli(args: string[], env: Record<string, string>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const tsx = resolve("node_modules/.bin/tsx");
  return new Promise((done, fail) => {
    const child = spawn(tsx, ["scripts/ops/backup-s3.ts", ...args], { env: { PATH: process.env.PATH ?? "", HOME: tmpdir(), ...env } as unknown as NodeJS.ProcessEnv });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", fail);
    child.on("close", status => done({ status, stdout, stderr }));
  });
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
    if (!String(request.headers.authorization ?? "").startsWith("AWS4-HMAC-SHA256 Credential=backup-smoke-key/")) return xml(403, "AccessDenied");
    if (bucket !== BUCKET) return xml(404, "NoSuchBucket");
    if (request.method === "GET" && !key && url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const keys = [...objects.keys()].filter(name => name.startsWith(prefix)).sort();
      const start = Number(url.searchParams.get("continuation-token") ?? "0");
      const page = keys.slice(start, start + PAGE_SIZE);
      const truncated = start + PAGE_SIZE < keys.length;
      const contents = page.map(name => `<Contents><Key>${xmlEscape(name)}</Key><LastModified>${objects.get(name)!.lastModified.toISOString()}</LastModified><Size>${objects.get(name)!.body.length}</Size></Contents>`).join("");
      return void response.writeHead(200, { "content-type": "application/xml" }).end(
        `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${BUCKET}</Name><Prefix>${xmlEscape(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${PAGE_SIZE}</MaxKeys><IsTruncated>${truncated}</IsTruncated>${truncated ? `<NextContinuationToken>${start + PAGE_SIZE}</NextContinuationToken>` : ""}${contents}</ListBucketResult>`,
      );
    }
    if (request.method === "PUT") {
      if (request.headers["if-none-match"] === "*" && objects.has(key)) return xml(412, "PreconditionFailed");
      const expected = createHash("sha256").update(body).digest("base64");
      if (request.headers["x-amz-checksum-sha256"] && request.headers["x-amz-checksum-sha256"] !== expected) return xml(400, "BadDigest");
      objects.set(key, { body, headers: request.headers, lastModified: new Date() });
      return void response.writeHead(200, { etag: '"smoke"' }).end();
    }
    if (request.method === "HEAD" || request.method === "GET") {
      const object = objects.get(key);
      if (!object) return request.method === "HEAD" ? void response.writeHead(404).end() : xml(404, "NoSuchKey");
      const headers: Record<string, string | number> = {
        "content-type": String(object.headers["content-type"] ?? ""),
        "content-length": object.body.length,
        "last-modified": object.lastModified.toUTCString(),
        "x-amz-server-side-encryption": String(object.headers["x-amz-server-side-encryption"] ?? ""),
      };
      // Like S3: the stored checksum comes back only when checksum mode is requested.
      if (request.headers["x-amz-checksum-mode"] === "ENABLED" && object.headers["x-amz-checksum-sha256"]) headers["x-amz-checksum-sha256"] = String(object.headers["x-amz-checksum-sha256"]);
      response.writeHead(200, headers);
      return void response.end(request.method === "GET" ? object.body : undefined);
    }
    xml(405, "MethodNotAllowed");
  });
  await new Promise<void>(done => server.listen(0, "127.0.0.1", () => done()));
  const port = (server.address() as { port: number }).port;
  const env: Record<string, string> = {
    BACKUP_S3_BUCKET: BUCKET, BACKUP_S3_REGION: "ap-south-1", BACKUP_S3_KMS_KEY_ID: KMS,
    BACKUP_S3_ENDPOINT: `http://127.0.0.1:${port}`, BACKUP_S3_FORCE_PATH_STYLE: "true",
    AWS_ACCESS_KEY_ID: "backup-smoke-key", AWS_SECRET_ACCESS_KEY: "backup-smoke-secret",
    FILE_STORAGE_S3_BUCKET: "crm-smoke-files",
  };
  // In-process calls read credentials from process.env through the standard AWS chain.
  Object.assign(process.env, env);
  delete process.env.AWS_SESSION_TOKEN;
  delete process.env.AWS_PROFILE;
  const backup = await import("./ops/backup-s3");
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const temp: string[] = [];

  try {
    // 1. Upload a complete set through the CLI.
    const setA = writeSet({ "globals.sql.age": "age-roles", "crm.dump.age": "age-" + "d".repeat(80_000), "env.age": "age-env" });
    temp.push(setA);
    const put = await runCli(["put-set", setA, "daily/20261212T213000Z"], env);
    check(put.status === 0, `put-set exits 0 (${put.stderr})`);
    const putLine = lastJson(put.stdout);
    check(putLine.ok === true && putLine.files.length === 4 && !put.stdout.includes("age-env"), "put-set prints one JSON line without object bodies");
    const putKeys = requests.filter(r => r.method === "PUT").map(r => decodeURIComponent(new URL(r.url, "http://l").pathname));
    check(putKeys.at(-1) === `/${BUCKET}/daily/20261212T213000Z/manifest.json` && putKeys.length === 4, "data files first, manifest last");
    const puts = requests.filter(r => r.method === "PUT");
    check(puts.every(r => r.headers["if-none-match"] === "*"), "every PUT sends If-None-Match: *");
    check(puts.every(r => r.headers["x-amz-server-side-encryption"] === "aws:kms" && r.headers["x-amz-server-side-encryption-aws-kms-key-id"] === KMS), "every PUT asks for SSE-KMS with the backup key");
    check(puts.every(r => typeof r.headers["x-amz-checksum-sha256"] === "string"), "every PUT carries a SHA-256 checksum S3 verifies");
    check(requests.every(r => String(r.headers.authorization).includes("/ap-south-1/s3/aws4_request")), "requests are SigV4-signed for ap-south-1");
    check(requests.some(r => r.method === "HEAD" && r.headers["x-amz-checksum-mode"] === "ENABLED"), "uploads are verified with a HEAD in checksum mode");
    check(objects.get("daily/20261212T213000Z/crm.dump.age")?.body.toString().length === 80_004, "the streamed object arrived whole");

    // 2. An existing key is never overwritten: the CLI exits non-zero and the stored bytes stay.
    const before = objects.get("daily/20261212T213000Z/crm.dump.age")!.body;
    const setDup = writeSet({ "crm.dump.age": "age-DIFFERENT" });
    temp.push(setDup);
    const dup = await runCli(["put-set", setDup, "daily/20261212T213000Z"], env);
    check(dup.status === 1 && lastJson(dup.stderr).error === "BACKUP_OBJECT_EXISTS:daily/20261212T213000Z/crm.dump.age", "re-uploading a key fails with BACKUP_OBJECT_EXISTS");
    check(objects.get("daily/20261212T213000Z/crm.dump.age")!.body.equals(before), "the existing object was not overwritten");

    // 3. Refusals: the app-files bucket, plaintext, missing KMS key on real AWS.
    const same = await runCli(["latest", "daily"], { ...env, FILE_STORAGE_S3_BUCKET: BUCKET });
    check(same.status === 1 && same.stderr.includes("BACKUP_BUCKET_MUST_DIFFER_FROM_APP_BUCKET"), "the app-files bucket is refused");
    const plainDir = writeSet({ "crm.dump": "PLAINTEXT" });
    temp.push(plainDir);
    const requestCount = requests.length;
    const plain = await runCli(["put-set", plainDir, "daily/20261212T220000Z"], env);
    check(plain.status === 1 && plain.stderr.includes("BACKUP_PLAINTEXT_REFUSED:crm.dump") && requests.length === requestCount, "plaintext is refused before anything is sent");
    const noKms = await runCli(["latest", "daily"], { ...env, BACKUP_S3_KMS_KEY_ID: "", BACKUP_S3_ENDPOINT: "" });
    check(noKms.status === 1 && noKms.stderr.includes("BACKUP_S3_KMS_KEY_REQUIRED"), "real AWS without the KMS key is refused");

    // 4. latest skips an incomplete set (no manifest) and pages through the listing.
    const setB = writeSet({ "crm.dump.age": "age-b", "env.age": "age-env-b" });
    temp.push(setB);
    await backup.putBackupSet(setB, "daily/20261213T213000Z", env);
    objects.set("daily/20261214T213000Z/crm.dump.age", { body: Buffer.from("partial"), headers: {}, lastModified: new Date() }); // upload died before the manifest
    const latest = await runCli(["latest", "daily"], env);
    check(latest.status === 0 && latest.stdout.trim() === "daily/20261213T213000Z", "latest returns the newest set that has a manifest");
    check(requests.some(r => r.url.includes("continuation-token=")), "the listing was paginated");
    const none = await runCli(["latest", "predeploy"], env);
    check(none.status === 0 && none.stdout.trim() === "none", "latest prints none when there is no complete set");

    // 5. Download with matching checksums.
    const out = join(mkdtempSync(join(tmpdir(), "backup-s3-smoke-get-")), "set");
    temp.push(out);
    const get = await runCli(["get-set", "daily/20261212T213000Z", out], env);
    check(get.status === 0, `get-set exits 0 (${get.stderr})`);
    check(readdirSync(out).sort().join(",") === "crm.dump.age,env.age,globals.sql.age,manifest.json", "get-set writes every file and the manifest");
    check(readFileSync(join(out, "crm.dump.age")).equals(before), "downloaded bytes match");

    // 6. A tampered object fails with BACKUP_CHECKSUM_MISMATCH and leaves no file behind.
    const tampered = objects.get("daily/20261213T213000Z/env.age")!;
    tampered.body = Buffer.from("age-env-X");
    const outBad = join(mkdtempSync(join(tmpdir(), "backup-s3-smoke-get-")), "set");
    temp.push(outBad);
    const bad = await runCli(["get-set", "daily/20261213T213000Z", outBad], env);
    check(bad.status === 1 && lastJson(bad.stderr).error === "BACKUP_CHECKSUM_MISMATCH:env.age", "a tampered object fails the checksum");
    check(!existsSync(join(outBad, "env.age")) && !existsSync(join(outBad, "env.age.part")) && !existsSync(join(outBad, "manifest.json")), "no tampered, partial or manifest file is left");

    // 7. check-age: fresh, then stale.
    const fresh = await runCli(["check-age", "daily", "26"], env);
    check(fresh.status === 0 && lastJson(fresh.stdout).prefix === "daily/20261213T213000Z", "check-age passes for a fresh set");
    objects.get("daily/20261213T213000Z/manifest.json")!.lastModified = new Date(Date.now() - 30 * 3600_000);
    objects.get("daily/20261212T213000Z/manifest.json")!.lastModified = new Date(Date.now() - 54 * 3600_000);
    const stale = await runCli(["check-age", "daily", "26"], env);
    check(stale.status === 1 && lastJson(stale.stdout).ok === false, "check-age exits 1 when the newest set is older than the limit");
    const empty = await runCli(["check-age", "predeploy", "26"], env);
    check(empty.status === 1, "check-age exits 1 when there is no set at all");

    // 8. Nothing printed ever contains a credential.
    check(![put, dup, same, plain, latest, get, bad, fresh, stale].some(r => (r.stdout + r.stderr).includes("backup-smoke-secret")), "no output contains the secret key");
    console.log(`backup-s3-smoke: ${checks} checks passed`);
  } finally {
    backup.resetBackupS3ClientForTests();
    for (const dir of temp) rmSync(dir, { recursive: true, force: true });
    await new Promise<void>(done => server.close(() => done()));
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
