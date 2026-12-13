#!/usr/bin/env tsx
/**
 * One-time copy of private files from local disk to S3, for a workspace switching
 * FILE_STORAGE_DRIVER from local to s3. Every file under the local storage root (FILE_STORAGE_ROOT,
 * default ./storage) is uploaded to the app-files bucket under the same storage key, so reads keep
 * working after the switch.
 *
 * Usage (in the deployment, where the compose .env is loaded; the tool reads only the process env):
 *   docker compose exec worker node_modules/.bin/tsx scripts/storage-copy-local-to-s3.ts            # dry run
 *   docker compose exec worker node_modules/.bin/tsx scripts/storage-copy-local-to-s3.ts --apply    # copy
 *   docker compose exec worker node_modules/.bin/tsx scripts/storage-copy-local-to-s3.ts --verify   # also compare SHA-256 of objects already in S3
 * Locally: npx tsx scripts/storage-copy-local-to-s3.ts [--apply] [--verify]
 *
 * - Dry run by default: lists what it would copy, with counts and bytes. Only --apply uploads.
 * - Needs the S3 settings (FILE_STORAGE_S3_BUCKET, optional _REGION/_PREFIX/_KMS_KEY_ID) and AWS
 *   credentials, whatever FILE_STORAGE_DRIVER says. The credentials need s3:PutObject and
 *   s3:GetObject on the objects and s3:ListBucket on the bucket (without it S3 answers HEAD on a
 *   missing object with 403, not 404); with SSE-KMS also kms:GenerateDataKey and kms:Decrypt.
 * - Resumable and idempotent: an object already in S3 with the same size is skipped (with --verify
 *   its stored SHA-256 must match too). An object that differs is reported as a failure and never
 *   overwritten. Uploads carry the SHA-256 so S3 rejects corrupted bytes. Files are streamed.
 * - Skips *.tmp files (including leftover writePrivateFileStream spools), symlinks, and names that
 *   cannot become valid keys (reported, never renamed).
 * - Never deletes or changes local files, never uses the database, never prints credentials.
 * - Checks the bucket first (HeadBucket) and stops if it cannot be reached.
 * - Exit code: 0 when nothing failed, 1 when any file failed, 2 for usage or configuration errors
 *   (including an unreachable bucket).
 * Order: copy with --apply while still on local, switch FILE_STORAGE_DRIVER=s3 and restart, then run
 * --apply again to pick up files written in between (already-copied ones are skipped).
 */
import { promises as fs } from "fs";
import { getFileStorageDriver, storageRoot } from "@/lib/storage/file-storage";
import { headS3Object, probeS3Bucket, putS3Object, s3StorageConfig, type S3StorageConfig } from "@/lib/storage/s3-storage";
import { planLocalCopy, runLocalToS3Copy, summaryLines } from "@/lib/storage/storage-copy";

const USAGE = "Usage: tsx scripts/storage-copy-local-to-s3.ts [--apply] [--verify]";

async function main(argv: string[]) {
  const flags = new Set(argv);
  if (flags.has("--help") || flags.has("-h")) {
    console.log(USAGE);
    return 0;
  }
  const unknown = argv.filter(arg => arg !== "--apply" && arg !== "--verify");
  if (unknown.length) {
    console.error(`Unknown argument(s): ${unknown.join(" ")}\n${USAGE}`);
    return 2;
  }
  const apply = flags.has("--apply");
  const verify = flags.has("--verify");

  let config: S3StorageConfig;
  try {
    config = s3StorageConfig();
  } catch (error) {
    console.error(`Refusing to run: S3 is not configured (${(error as Error).message}). Set FILE_STORAGE_S3_BUCKET and the other FILE_STORAGE_S3_* settings.`);
    return 2;
  }
  const root = storageRoot();
  const stat = await fs.stat(root).catch(() => null);
  if (!stat?.isDirectory()) {
    console.error(`Refusing to run: the local storage root ${root} is not a directory (FILE_STORAGE_ROOT).`);
    return 2;
  }

  console.log(`${apply ? "APPLY" : "DRY RUN (nothing is copied; pass --apply to copy)"}${verify ? ", verifying SHA-256 of existing objects" : ""}`);
  console.log(`  from: ${root}`);
  console.log(`  to:   s3://${config.bucket}/${config.prefix ? `${config.prefix}/` : ""} (${config.region}, ${config.kmsKeyId ? "SSE-KMS" : "SSE-S3"})`);
  if (config.endpoint) console.log(`  endpoint: ${config.endpoint}`);
  console.log(`  FILE_STORAGE_DRIVER is currently ${getFileStorageDriver()}`);

  // Fail once, up front, when the bucket cannot be reached, instead of once per file.
  try {
    await probeS3Bucket(10_000);
  } catch (error) {
    const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
    console.error(`Refusing to run: the bucket cannot be reached (${(error as Error).name}${status ? ` ${status}` : ""}: ${(error as Error).message}). Check the bucket, region, credentials and s3:ListBucket.`);
    return 2;
  }

  const plan = await planLocalCopy(root, config);
  for (const name of plan.temp) console.log(`skip temp file ${JSON.stringify(name)}`);
  for (const item of plan.invalid) console.log(`skip invalid name ${JSON.stringify(item.relative)}: ${item.reason}`);
  for (const item of plan.unsupported) console.log(`skip ${JSON.stringify(item.relative)}: ${item.reason}`);

  const summary = await runLocalToS3Copy(plan, { apply, verify }, {
    head: (key, options) => headS3Object(key, options),
    // The CRM serves downloads with the content type from its own records, not from S3.
    put: (key, body, checksum) => putS3Object(key, body, checksum, null),
    log: line => console.log(line),
  });
  for (const line of summaryLines(plan, summary)) console.log(line);
  return summary.failures.length ? 1 : 0;
}

main(process.argv.slice(2)).then(
  code => { process.exitCode = code; },
  error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; },
);
