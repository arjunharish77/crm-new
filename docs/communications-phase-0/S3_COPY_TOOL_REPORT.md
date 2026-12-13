# S3 copy tool: local disk to S3 (one-time)

13 December 2026. This builds on P0-36 (the S3 private-file driver). Status: implemented and tested locally against a stand-in S3 server. It has not been run against real AWS or any deployment.

## What was built

| File | What it is |
|---|---|
| `scripts/storage-copy-local-to-s3.ts` | The CLI. Usage notes are in the comment block at the top. |
| `src/lib/storage/storage-copy.ts` (new) | The testable logic: `planLocalCopy` (walks the tree), `storageKeyProblem`, `isTempFileName`, `decideCopy`, `sha256File`, `runLocalToS3Copy` (S3 head/put are passed in) and `summaryLines`. |
| `src/lib/storage/s3-storage.ts` (one addition) | `headS3Object(key, { checksum? })` returns `{ byteSize, checksumSha256 (hex) }`, or `null` when the object is missing. It uses the same cached client, config and `s3ObjectKey` rules. The checksum is requested (`ChecksumMode: ENABLED`) only for `--verify`. A composite (multipart) checksum counts as no checksum. |
| `tests/storage-copy-local-to-s3.test.ts` (new) | 31 unit tests. |
| `scripts/storage-copy-local-to-s3-smoke.ts` (new) | Runs the real script with the real SDK against a stand-in S3 server, using a temporary storage root. |

No new dependency and no new setting, so `deploy/vps/.env.example` is unchanged. `file-storage.ts` is unchanged; the tool only imports `storageRoot()` and `getFileStorageDriver()` from it.

### Behaviour
- **Dry run by default.** It lists each file it would copy (`[i/n] would copy key (bytes)`), then counts and total bytes. Only `--apply` uploads. A dry run still sends read-only HEAD requests, so its plan reflects what is already in S3.
- **Refuses to start (exit 2) when:**
  - `s3StorageConfig()` throws (no or invalid `FILE_STORAGE_S3_BUCKET` or prefix). This applies whatever `FILE_STORAGE_DRIVER` says.
  - The storage root is not a directory.
  - The bucket cannot be reached. It sends one `HeadBucket` first (`probeS3Bucket`) rather than failing once per file.
  - An argument is unknown.
- **Keys are the path relative to `storageRoot()`, with `/` separators.** Nothing is ever renamed. A file is reported as an invalid name and skipped when:
  - it fails the existing `s3ObjectKey` rules;
  - it contains a control character;
  - its name is not valid UTF-8;
  - the full object key, prefix included, is over 1024 bytes;
  - the key does not resolve back to the same file the way the local driver resolves it.
- **Other skips:**
  - `*.tmp` files (any case). This covers `writePrivateFileStream`'s leftover `<target>.<uuid>.tmp` spools.
  - Symlinks and other non-regular entries. They are reported and never followed.
- **Existing objects:**
  - Same size: skipped.
  - With `--verify`: the stored SHA-256 must also equal the local file's SHA-256.
  - Different size, different SHA-256, or no stored SHA-256 under `--verify`: reported as a **failure** and **not overwritten**, because the S3 copy may be newer.
- **Uploads:**
  - The SHA-256 is computed by streaming the file. If the size read differs from the listed size, that file fails as "file changed while copying".
  - `putS3Object(key, { filePath, byteSize }, sha256, null)` streams the file. S3 checks the SHA-256, and encryption is SSE-S3, or SSE-KMS when a key is set.
  - Copied objects get content type `application/octet-stream`, because the CRM serves downloads with the type from its own records.
- **Output:** one progress line per file, then a summary. The summary shows found, copied (or would copy), skipped-existing (with the verified count), skipped temp, skipped invalid, skipped not-regular and failed, then lists every invalid name and every failure. Unreadable directories and files count as failures. A HEAD 403 gets a hint about `s3:ListBucket`.
- **Exit codes:** 0 when nothing failed, 1 when any file failed (invalid names alone do not fail the run), 2 for usage or configuration errors.
- **Safety:** local files are only read, never changed or deleted. No database access. It prints the bucket, region, prefix and endpoint, never credentials.

## How to run

The tool reads only the process environment; it does not load `.env` files. Run it in the worker container, which has the compose `.env` and the `app-storage` volume:

```sh
docker compose exec worker node_modules/.bin/tsx scripts/storage-copy-local-to-s3.ts            # dry run
docker compose exec worker node_modules/.bin/tsx scripts/storage-copy-local-to-s3.ts --apply    # copy
docker compose exec worker node_modules/.bin/tsx scripts/storage-copy-local-to-s3.ts --verify   # also compare stored SHA-256
```

Suggested order:
1. Set the `FILE_STORAGE_S3_*` settings and AWS credentials while `FILE_STORAGE_DRIVER=local`.
2. Run a dry run, then `--apply`.
3. Switch to `FILE_STORAGE_DRIVER=s3` and restart web and worker.
4. Run `--apply --verify` again. This copies anything written in between and checks the rest.

**IAM needs:**
- `s3:PutObject` and `s3:GetObject` on the objects.
- `s3:ListBucket` on the bucket. Without it, S3 answers HEAD on a missing object with 403, and the up-front `HeadBucket` also needs it.
- With SSE-KMS, also `kms:GenerateDataKey` and `kms:Decrypt`.

## Verification (Node 24.24.0)

- `npx vitest run tests/storage-copy-local-to-s3.test.ts tests/s3-storage.test.ts`: **2 files, 52 tests passed** (31 new, 21 existing).
  - The new tests cover temp-name detection, the key rules (existing rules, control characters, non-UTF-8 names, the 1024-byte limit with the prefix counted) and walking a real temp tree (order, sizes, nested keys).
  - They also cover skipping `.tmp` spools, reporting invalid names, never following symlinks to files or directories, an unreadable root, and streamed hashing.
  - `decideCopy` cases: missing, same size, different size, verify match, verify mismatch, no stored checksum.
  - The copy loop: dry run never calls put; apply passes the right size and SHA-256; a second run skips everything; conflicts are not overwritten; HEAD 403 and upload errors are counted and the run continues.
  - `headS3Object` with the SDK mocked: size, hex checksum only when asked, composite ignored, 404 returns null, 403 throws, invalid key refused.
- `npx tsx scripts/storage-copy-local-to-s3-smoke.ts`: **24 checks passed.** The tree has 4 real files (one about 3 MB, one with a non-ASCII name, one empty), a leftover spool, a stale `.tmp` and a name containing a newline, under prefix `tenant-files`. The smoke checks:
  - no bucket setting means exit 2 with no requests, even with `FILE_STORAGE_DRIVER=s3`;
  - a wrong bucket means exit 2 before any object request;
  - an unknown argument means exit 2;
  - the dry run copies nothing and lists 4 files with the exact total bytes;
  - the temp files are skipped;
  - the invalid name is reported and skipped;
  - `--apply` copies all 4 with exact bytes, the SHA-256 header, SSE-S3 and no ACL, and no temp or invalid file reaches S3;
  - a second run skips all 4 with no PUTs;
  - `--verify` verifies all 4 using HEAD with checksum mode;
  - after one object is deleted, a rerun copies just that one;
  - a same-size, different-bytes object gives exit 1 and a listed failure, and is not overwritten;
  - local files are unchanged (names, sizes, mtimes, bytes);
  - the secret key never appears in the output.
- `npx tsx scripts/s3-storage-smoke.ts`: **18 checks passed** (no change after the helper was added).
- `npx tsc --noEmit -p . --incremental false`: clean. ESLint on all five touched files: clean.
- Not run: the full unit suite, the build and DB smokes (out of scope for this task).

## Limits and open points

- **Not established:** no real AWS bucket, IAM policy, KMS key or network run; nothing run in the Docker image or on the VPS. Real S3 behaviour assumed here: HEAD returns `ChecksumSHA256` / `ChecksumType` with `ChecksumMode: ENABLED`, and missing objects return 404 only with ListBucket. The stand-in server mimics this; it was not observed on AWS.
- **ml-service uses the same local volume directly** (`ml-service/app/storage.py` mirrors the local driver and mounts `app-storage`). After the CRM switches to S3, files that ml-service writes stay on local disk, and its reads of files the CRM writes to S3 will miss. This needs a decision before production switches the driver; the copy tool does not address it.
- `--verify` compares S3's **stored** SHA-256 with the local file; it does not download objects. Objects not uploaded through `putS3Object` (no stored SHA-256, or multipart) fail `--verify` instead of being re-hashed.
- A differing object is never overwritten. To replace one, delete it in S3 and rerun.
- Uploads run one at a time with a single PUT each, which caps a file at 5 GB. That is fine for current invoices, exports and recordings, but slow for very large trees (each file needs a HEAD and a PUT).
- Files written to local disk after the last `--apply` and before the driver switch are only picked up by running again after the switch, as in the order above.
- Content type on copied objects is `application/octet-stream`; the CRM doesn't use it.
- PROGRESS.md and AGENT_HANDOFF.md were not updated, because this task was limited to this report. The next progress entry (P0-37) should record this slice.
