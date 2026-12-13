/**
 * Phase B B1-1 (OPS-1, Communications P0 group 6): move encrypted backup sets to and from the
 * off-server backup bucket (AWS S3 Mumbai, ap-south-1).
 *
 * This is the BACKUP bucket only. It has its own settings (BACKUP_S3_*) and its own IAM user (the
 * standard AWS credential chain, fed from deploy/vps/.env.backup), and it refuses to run against
 * the app-files bucket (FILE_STORAGE_S3_BUCKET). The app-files driver is src/lib/storage/s3-storage.ts.
 *
 * Rules:
 * - a set lives under `daily/<stamp>/` or `predeploy/<stamp>[-<tag>]/`;
 * - only age-encrypted files (`*.age`), `manifest.json` and `files-in-s3.txt` may be uploaded;
 * - data files go first and `manifest.json` last, so a set is complete only once its manifest exists;
 * - every PUT sends If-None-Match: * (never overwrite), a SHA-256 checksum S3 verifies, and SSE-KMS;
 * - after upload each object is HEAD-checked for size, checksum and encryption;
 * - downloads check every SHA-256 against the manifest and write `<name>.part` before renaming.
 *
 * CLI (run in the `backup` compose service; output is one JSON line, never a secret or object body):
 *   tsx scripts/ops/backup-s3.ts put-set <dir> <prefix>
 *   tsx scripts/ops/backup-s3.ts latest <daily|predeploy>     prints the bare prefix, or "none"
 *   tsx scripts/ops/backup-s3.ts get-set <prefix> <dir>
 *   tsx scripts/ops/backup-s3.ts check-age <daily|predeploy> <maxHours>   exits 1 when stale
 */
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, promises as fs } from "node:fs";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";

type Env = Record<string, string | undefined>;

export type BackupS3Config = {
  bucket: string;
  region: string;
  kmsKeyId: string | null;
  endpoint: string | null;
  forcePathStyle: boolean;
};

export type BackupRoot = "daily" | "predeploy";
export type BackupFile = { name: string; bytes: number; sha256: string };

const DEFAULT_REGION = "ap-south-1";
const BUCKET_NAME = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const SET_NAME = /^\d{8}T\d{6}Z(-[A-Za-z0-9._-]{1,40})?$/;
const PREFIX = /^(daily|predeploy)\/(\d{8}T\d{6}Z(-[A-Za-z0-9._-]{1,40})?)$/;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const MANIFEST = "manifest.json";
const PLAIN_ALLOWED = new Set([MANIFEST, "files-in-s3.txt"]);
// A single S3 PUT is limited to 5 GiB. Larger files would need multipart upload (not built yet).
const MAX_SINGLE_PUT_BYTES = 5 * 1024 ** 3;
const MAX_MANIFEST_BYTES = 1024 * 1024;

export function backupS3Config(env: Env = process.env): BackupS3Config {
  const bucket = (env.BACKUP_S3_BUCKET ?? "").trim();
  if (!BUCKET_NAME.test(bucket)) throw new Error("BACKUP_S3_NOT_CONFIGURED:BACKUP_S3_BUCKET");
  const appBucket = (env.FILE_STORAGE_S3_BUCKET ?? "").trim();
  if (appBucket && appBucket === bucket) throw new Error("BACKUP_BUCKET_MUST_DIFFER_FROM_APP_BUCKET");
  const endpoint = (env.BACKUP_S3_ENDPOINT ?? "").trim() || null;
  const kmsKeyId = (env.BACKUP_S3_KMS_KEY_ID ?? "").trim() || null;
  // Real AWS always uses the dedicated backup KMS key; only a local stand-in server may go without.
  if (!kmsKeyId && !endpoint) throw new Error("BACKUP_S3_KMS_KEY_REQUIRED");
  return {
    bucket,
    region: (env.BACKUP_S3_REGION ?? "").trim() || DEFAULT_REGION,
    kmsKeyId,
    endpoint,
    forcePathStyle: env.BACKUP_S3_FORCE_PATH_STYLE === "true",
  };
}

let cached: { key: string; client: S3Client } | null = null;

function clientFor(config: BackupS3Config) {
  const key = JSON.stringify([config.region, config.endpoint, config.forcePathStyle]);
  if (cached?.key === key) return cached.client;
  const options: S3ClientConfig = { region: config.region, forcePathStyle: config.forcePathStyle };
  if (config.endpoint) options.endpoint = config.endpoint;
  cached = { key, client: new S3Client(options) };
  return cached.client;
}

/** Tests only: drop the cached client. */
export function resetBackupS3ClientForTests() {
  cached = null;
}

function parsePrefix(prefix: string) {
  const match = PREFIX.exec(prefix);
  if (!match) throw new Error("BACKUP_PREFIX_INVALID");
  return { root: match[1] as BackupRoot, set: match[2] };
}

function assertRoot(root: string): asserts root is BackupRoot {
  if (root !== "daily" && root !== "predeploy") throw new Error("BACKUP_ROOT_INVALID");
}

function statusOf(error: unknown) {
  return (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
}

async function hashFile(path: string) {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
    bytes += (chunk as Buffer).length;
  }
  return { bytes, sha256: hash.digest("hex") };
}

function parseManifest(text: string): BackupFile[] {
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("BACKUP_MANIFEST_INVALID");
  }
  if (!parsed || !Array.isArray(parsed.files)) throw new Error("BACKUP_MANIFEST_INVALID");
  const seen = new Set<string>();
  return parsed.files.map((file: any) => {
    const ok = file && typeof file.name === "string" && FILE_NAME.test(file.name) && file.name !== MANIFEST
      && Number.isSafeInteger(file.bytes) && file.bytes >= 0 && typeof file.sha256 === "string" && SHA256_HEX.test(file.sha256)
      && !seen.has(file.name);
    if (!ok) throw new Error("BACKUP_MANIFEST_INVALID");
    seen.add(file.name);
    return { name: file.name, bytes: file.bytes, sha256: file.sha256 };
  });
}

function encryption(config: BackupS3Config) {
  return config.kmsKeyId
    ? { ServerSideEncryption: "aws:kms" as const, SSEKMSKeyId: config.kmsKeyId }
    : { ServerSideEncryption: "AES256" as const }; // stand-in test servers only (see backupS3Config)
}

/**
 * Upload every file in `dir` under `prefix`: data files first, `manifest.json` last. Refuses
 * plaintext, a missing manifest or one that doesn't match the folder exactly, before sending anything.
 */
export async function putBackupSet(dir: string, prefix: string, env: Env = process.env) {
  parsePrefix(prefix);
  const config = backupS3Config(env);
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const names: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !FILE_NAME.test(entry.name)) throw new Error(`BACKUP_UNEXPECTED_ENTRY:${entry.name}`);
    if (!entry.name.endsWith(".age") && !PLAIN_ALLOWED.has(entry.name)) throw new Error(`BACKUP_PLAINTEXT_REFUSED:${entry.name}`);
    names.push(entry.name);
  }
  if (!names.includes(MANIFEST)) throw new Error("BACKUP_MANIFEST_MISSING");
  const dataNames = names.filter(name => name !== MANIFEST).sort();
  if (!dataNames.some(name => name.endsWith(".age"))) throw new Error("BACKUP_SET_EMPTY");

  const manifestText = await fs.readFile(join(dir, MANIFEST), "utf8");
  const listed = new Map(parseManifest(manifestText).map(file => [file.name, file]));
  const files: BackupFile[] = [];
  for (const name of dataNames) {
    const actual = await hashFile(join(dir, name));
    const expected = listed.get(name);
    if (!expected || expected.bytes !== actual.bytes || expected.sha256 !== actual.sha256) throw new Error(`BACKUP_MANIFEST_MISMATCH:${name}`);
    if (actual.bytes > MAX_SINGLE_PUT_BYTES) throw new Error(`BACKUP_FILE_TOO_LARGE:${name}`);
    files.push({ name, ...actual });
    listed.delete(name);
  }
  const missing = [...listed.keys()][0];
  if (missing) throw new Error(`BACKUP_MANIFEST_MISMATCH:${missing}`);
  files.push({ name: MANIFEST, ...(await hashFile(join(dir, MANIFEST))) });

  const client = clientFor(config);
  for (const file of files) {
    const key = `${prefix}/${file.name}`;
    try {
      await client.send(new PutObjectCommand({
        Bucket: config.bucket,
        Key: key,
        Body: createReadStream(join(dir, file.name)),
        ContentLength: file.bytes,
        ContentType: file.name === MANIFEST ? "application/json" : "application/octet-stream",
        ChecksumAlgorithm: "SHA256",
        ChecksumSHA256: Buffer.from(file.sha256, "hex").toString("base64"),
        IfNoneMatch: "*",
        ...encryption(config),
      }));
    } catch (error) {
      const status = statusOf(error);
      const name = (error as { name?: string })?.name;
      if (status === 412 || status === 409 || name === "PreconditionFailed") throw new Error(`BACKUP_OBJECT_EXISTS:${key}`);
      throw error;
    }
  }
  // Confirm what S3 now holds: size, full-object SHA-256 and server-side encryption.
  for (const file of files) {
    const head = await client.send(new HeadObjectCommand({ Bucket: config.bucket, Key: `${prefix}/${file.name}`, ChecksumMode: "ENABLED" }));
    const wantSse = config.kmsKeyId ? "aws:kms" : "AES256";
    if (head.ContentLength !== file.bytes || head.ChecksumSHA256 !== Buffer.from(file.sha256, "hex").toString("base64") || head.ServerSideEncryption !== wantSse) {
      throw new Error(`BACKUP_VERIFY_FAILED:${file.name}`);
    }
  }
  return { prefix, files };
}

/** Complete sets (those with a manifest) under a root, oldest first. */
export async function listCompleteSets(root: BackupRoot, env: Env = process.env) {
  assertRoot(root);
  const config = backupS3Config(env);
  const client = clientFor(config);
  const sets: Array<{ prefix: string; completedAt: Date | null }> = [];
  let token: string | undefined;
  do {
    const page = await client.send(new ListObjectsV2Command({ Bucket: config.bucket, Prefix: `${root}/`, ContinuationToken: token }));
    for (const object of page.Contents ?? []) {
      const parts = (object.Key ?? "").split("/");
      if (parts.length === 3 && parts[0] === root && SET_NAME.test(parts[1]) && parts[2] === MANIFEST) {
        sets.push({ prefix: `${root}/${parts[1]}`, completedAt: object.LastModified ?? null });
      }
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  // Set names start with a UTC stamp, so string order is time order.
  return sets.sort((a, b) => (a.prefix < b.prefix ? -1 : a.prefix > b.prefix ? 1 : 0));
}

/** The newest prefix that has a manifest.json; sets without one are incomplete and ignored. */
export async function latestBackupSet(root: BackupRoot, env: Env = process.env) {
  const sets = await listCompleteSets(root, env);
  return sets.at(-1)?.prefix ?? null;
}

/** Hours since the newest complete set's manifest was uploaded; Infinity when there is none. */
export async function backupAgeHours(root: BackupRoot, env: Env = process.env) {
  const newest = (await listCompleteSets(root, env)).at(-1);
  if (!newest) return Number.POSITIVE_INFINITY;
  const completed = newest.completedAt ?? stampDate(newest.prefix);
  return (Date.now() - completed.getTime()) / 3600_000;
}

function stampDate(prefix: string) {
  const stamp = parsePrefix(prefix).set.slice(0, 16);
  return new Date(`${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}Z`);
}

async function bodyStream(body: unknown): Promise<Readable> {
  if (body instanceof Readable) return body;
  if (body && typeof (body as any).transformToWebStream === "function") return Readable.fromWeb((body as any).transformToWebStream());
  throw new Error("BACKUP_OBJECT_EMPTY_BODY");
}

/**
 * Download a set into `dir` (created 0700). Every file is checked against the manifest's SHA-256
 * and size; the manifest is written last, so a folder with a manifest is a verified copy.
 */
export async function getBackupSet(prefix: string, dir: string, env: Env = process.env) {
  parsePrefix(prefix);
  const config = backupS3Config(env);
  const client = clientFor(config);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });

  const manifestObject = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: `${prefix}/${MANIFEST}` }));
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of await bodyStream(manifestObject.Body)) {
    size += (chunk as Buffer).length;
    if (size > MAX_MANIFEST_BYTES) throw new Error("BACKUP_MANIFEST_INVALID");
    chunks.push(Buffer.from(chunk as Buffer));
  }
  const manifestBytes = Buffer.concat(chunks);
  const files = parseManifest(manifestBytes.toString("utf8"));

  for (const file of files) {
    const target = join(dir, file.name);
    const part = `${target}.part`;
    if (await exists(target)) throw new Error(`BACKUP_TARGET_EXISTS:${file.name}`);
    const object = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: `${prefix}/${file.name}` }));
    const hash = createHash("sha256");
    let bytes = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hash.update(chunk);
        bytes += chunk.length;
        callback(null, chunk);
      },
    });
    try {
      await pipeline(await bodyStream(object.Body), meter, createWriteStream(part, { flags: "wx", mode: 0o600 }));
    } catch (error) {
      await fs.rm(part, { force: true });
      // The SDK also validates S3's stored checksum while streaming (checksum mode); same outcome.
      if (/checksum/i.test(error instanceof Error ? error.message : "")) throw new Error(`BACKUP_CHECKSUM_MISMATCH:${file.name}`);
      throw error;
    }
    if (bytes !== file.bytes || hash.digest("hex") !== file.sha256) {
      await fs.rm(part, { force: true });
      throw new Error(`BACKUP_CHECKSUM_MISMATCH:${file.name}`);
    }
    await fs.rename(part, target);
  }
  await fs.writeFile(join(dir, MANIFEST), manifestBytes, { flag: "wx", mode: 0o600 });
  return { prefix, files };
}

async function exists(path: string) {
  try {
    await fs.access(path);
    return true;
  } catch {
    return false;
  }
}

const USAGE = "usage: backup-s3.ts put-set <dir> <prefix> | latest <root> | get-set <prefix> <dir> | check-age <root> <maxHours>";

/** Returns the exit code. Prints one JSON line on stdout (or the bare prefix for `latest`). */
export async function main(argv: string[], out: (line: string) => void = line => console.log(line), err: (line: string) => void = line => console.error(line)) {
  const [command, a, b] = argv;
  try {
    if (command === "put-set" && a && b && argv.length === 3) {
      const result = await putBackupSet(a, b);
      out(JSON.stringify({ ok: true, command, prefix: result.prefix, files: result.files }));
      return 0;
    }
    if (command === "latest" && a && argv.length === 2) {
      assertRoot(a);
      out((await latestBackupSet(a)) ?? "none");
      return 0;
    }
    if (command === "get-set" && a && b && argv.length === 3) {
      const result = await getBackupSet(a, b);
      out(JSON.stringify({ ok: true, command, prefix: result.prefix, files: result.files }));
      return 0;
    }
    if (command === "check-age" && a && b && argv.length === 3) {
      assertRoot(a);
      const maxHours = Number(b);
      if (!Number.isFinite(maxHours) || maxHours <= 0) throw new Error("BACKUP_MAX_HOURS_INVALID");
      const sets = await listCompleteSets(a);
      const age = await backupAgeHours(a);
      const fresh = age <= maxHours;
      out(JSON.stringify({ ok: fresh, command, root: a, prefix: sets.at(-1)?.prefix ?? null, ageHours: Number.isFinite(age) ? Math.round(age * 100) / 100 : null, maxHours }));
      return fresh ? 0 : 1;
    }
    err(JSON.stringify({ ok: false, error: "USAGE", usage: USAGE }));
    return 2;
  } catch (error) {
    // Only our own error codes and the SDK's error name are printed: never a secret or a body.
    const message = error instanceof Error ? error.message : String(error);
    const code = /^[A-Z][A-Z0-9_]+(:[A-Za-z0-9._/-]+)?$/.test(message) ? message : (error as { name?: string })?.name || "BACKUP_S3_ERROR";
    const rawSystem = (error as { code?: unknown })?.code;
    const system = typeof rawSystem === "string" && /^[A-Z0-9_]{2,40}$/.test(rawSystem) ? rawSystem : null; // e.g. ECONNREFUSED
    err(JSON.stringify({ ok: false, command: command ?? null, error: code, status: statusOf(error) ?? null, system }));
    return 1;
  }
}

if (process.argv[1] && /backup-s3\.ts$/.test(process.argv[1])) {
  main(process.argv.slice(2)).then(
    code => { process.exitCode = code; },
    () => { process.exitCode = 1; },
  );
}
