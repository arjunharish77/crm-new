import { createReadStream, promises as fs, type Dirent } from "fs";
import crypto from "crypto";
import path from "path";
import { s3ObjectKey, type S3StorageConfig } from "@/lib/storage/s3-storage";

// Planning and copy logic for the one-time local-disk-to-S3 copy (scripts/storage-copy-local-to-s3.ts).
// It only reads local files and talks to S3 through the injected head/put functions, so it can be
// tested without AWS. It never deletes or changes a local file, never renames anything and never
// overwrites an S3 object that differs from the local copy.

export type LocalFile = { key: string; absolute: string; byteSize: number };
export type SkippedFile = { relative: string; reason: string };
export type CopyPlan = {
  root: string;
  files: LocalFile[];
  /** *.tmp files, including writePrivateFileStream's leftover `<target>.<uuid>.tmp` spools. */
  temp: string[];
  /** Names that cannot become a valid storage key; reported and never renamed. */
  invalid: SkippedFile[];
  /** Symbolic links and other non-regular entries (never followed). */
  unsupported: SkippedFile[];
  /** Directories or files that could not be read; counted as failures. */
  unreadable: SkippedFile[];
};

const S3_MAX_KEY_BYTES = 1024;

export function isTempFileName(name: string) {
  return /\.tmp$/i.test(name);
}

/** Why a storage key cannot be copied to S3 unchanged, or null when it can. */
export function storageKeyProblem(config: S3StorageConfig, key: string): string | null {
  let objectKey: string;
  try {
    objectKey = s3ObjectKey(config, key);
  } catch {
    return "fails the storage key rules (INVALID_STORAGE_PATH)";
  }
  // readdir replaces bytes that are not UTF-8 with U+FFFD, so such a name cannot be read back or keyed.
  if (key.includes("�")) return "name is not valid UTF-8";
  if (/[\u0000-\u001f\u007f]/.test(key)) return "name contains a control character";
  if (Buffer.byteLength(objectKey, "utf8") > S3_MAX_KEY_BYTES) return `object key is longer than S3's ${S3_MAX_KEY_BYTES}-byte limit`;
  return null;
}

function errorText(error: unknown) {
  const name = (error as { name?: string })?.name;
  const code = (error as { code?: string })?.code;
  const message = error instanceof Error ? error.message : String(error);
  return [code || (name && name !== "Error" ? name : ""), message].filter(Boolean).join(": ");
}

/** Walk the storage root (never following symlinks) and sort every entry into the plan. */
export async function planLocalCopy(root: string, config: S3StorageConfig): Promise<CopyPlan> {
  const plan: CopyPlan = { root, files: [], temp: [], invalid: [], unsupported: [], unreadable: [] };

  async function walk(directory: string, segments: string[]) {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      plan.unreadable.push({ relative: segments.join("/") || ".", reason: `directory could not be read (${errorText(error)})` });
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      const relativeSegments = [...segments, entry.name];
      const relative = relativeSegments.join("/");
      if (entry.isDirectory()) {
        await walk(absolute, relativeSegments);
      } else if (entry.isSymbolicLink()) {
        plan.unsupported.push({ relative, reason: "symbolic link (not followed)" });
      } else if (!entry.isFile()) {
        plan.unsupported.push({ relative, reason: "not a regular file" });
      } else if (isTempFileName(entry.name)) {
        plan.temp.push(relative);
      } else {
        const problem = storageKeyProblem(config, relative)
          // The key must lead back to this exact file the way the local driver resolves it.
          ?? (path.resolve(root, relative) === absolute ? null : "key does not map back to this file");
        if (problem) {
          plan.invalid.push({ relative, reason: problem });
          continue;
        }
        try {
          const stat = await fs.lstat(absolute);
          plan.files.push({ key: relative, absolute, byteSize: stat.size });
        } catch (error) {
          plan.unreadable.push({ relative, reason: `file could not be read (${errorText(error)})` });
        }
      }
    }
  }

  await walk(root, []);
  return plan;
}

/** Stream a file through SHA-256, counting the bytes actually read. */
export async function sha256File(filePath: string) {
  const hash = crypto.createHash("sha256");
  let byteSize = 0;
  for await (const chunk of createReadStream(filePath)) {
    byteSize += (chunk as Buffer).length;
    hash.update(chunk as Buffer);
  }
  return { checksum: hash.digest("hex"), byteSize };
}

export type RemoteObject = { byteSize: number; checksumSha256: string | null } | null;
export type CopyDecision =
  | { action: "upload" }
  | { action: "skip"; verified: boolean }
  | { action: "conflict"; reason: string };

/**
 * What to do with one file given what S3 already holds. An object of the same size is skipped (and,
 * with verify, must also have the same SHA-256). A differing object is a conflict: it is reported
 * and never overwritten, because it may be newer than the local copy.
 */
export function decideCopy(local: { byteSize: number; checksum?: string }, remote: RemoteObject, verify: boolean): CopyDecision {
  if (!remote) return { action: "upload" };
  if (remote.byteSize !== local.byteSize) {
    return { action: "conflict", reason: `already in S3 with a different size (S3 ${remote.byteSize} bytes, local ${local.byteSize}); not overwritten` };
  }
  if (!verify) return { action: "skip", verified: false };
  if (!local.checksum) throw new Error("LOCAL_CHECKSUM_REQUIRED");
  if (!remote.checksumSha256) return { action: "conflict", reason: "already in S3 without a stored SHA-256, so it cannot be verified" };
  if (remote.checksumSha256 !== local.checksum) return { action: "conflict", reason: "already in S3 with the same size but a different SHA-256; not overwritten" };
  return { action: "skip", verified: true };
}

export type CopyDeps = {
  head(key: string, options: { checksum: boolean }): Promise<RemoteObject>;
  put(key: string, body: { filePath: string; byteSize: number }, checksumHex: string): Promise<void>;
  log(line: string): void;
};

export type CopySummary = {
  apply: boolean;
  verify: boolean;
  total: number;
  copied: number;
  copiedBytes: number;
  wouldCopy: number;
  wouldCopyBytes: number;
  skipped: number;
  verified: number;
  failures: Array<{ key: string; error: string }>;
};

function headError(error: unknown) {
  const status = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
  const text = errorText(error);
  // S3 answers 403 instead of 404 for a missing object when the credentials cannot list the bucket.
  return status === 403 ? `${text} (S3 returned 403 on HEAD: check the bucket policy, and grant s3:ListBucket so missing objects return 404)` : text;
}

/** Copy (or, without apply, list) every planned file. Never touches the local files. */
export async function runLocalToS3Copy(plan: CopyPlan, options: { apply: boolean; verify: boolean }, deps: CopyDeps): Promise<CopySummary> {
  const summary: CopySummary = {
    apply: options.apply, verify: options.verify, total: plan.files.length,
    copied: 0, copiedBytes: 0, wouldCopy: 0, wouldCopyBytes: 0, skipped: 0, verified: 0,
    failures: plan.unreadable.map(item => ({ key: item.relative, error: item.reason })),
  };
  const width = String(plan.files.length).length;
  for (const [index, file] of plan.files.entries()) {
    const step = `[${String(index + 1).padStart(width)}/${plan.files.length}]`;
    const fail = (error: string) => {
      summary.failures.push({ key: file.key, error });
      deps.log(`${step} FAILED ${file.key}: ${error}`);
    };
    let remote: RemoteObject;
    try {
      remote = await deps.head(file.key, { checksum: options.verify });
    } catch (error) {
      fail(headError(error));
      continue;
    }
    let local: { checksum: string; byteSize: number } | null = null;
    try {
      if (remote && remote.byteSize === file.byteSize && options.verify) local = await sha256File(file.absolute);
      const decision = decideCopy(local ?? { byteSize: file.byteSize }, remote, options.verify);
      if (decision.action === "conflict") {
        fail(decision.reason);
        continue;
      }
      if (decision.action === "skip") {
        summary.skipped++;
        if (decision.verified) summary.verified++;
        deps.log(`${step} skip ${file.key} (already in S3${decision.verified ? ", SHA-256 verified" : ", same size"})`);
        continue;
      }
      if (!options.apply) {
        summary.wouldCopy++;
        summary.wouldCopyBytes += file.byteSize;
        deps.log(`${step} would copy ${file.key} (${formatBytes(file.byteSize)})`);
        continue;
      }
      local = await sha256File(file.absolute);
      if (local.byteSize !== file.byteSize) {
        fail(`file changed while copying (listed ${file.byteSize} bytes, read ${local.byteSize}); run again`);
        continue;
      }
      // S3 checks the SHA-256 against the bytes it receives and rejects the upload on a mismatch.
      await deps.put(file.key, { filePath: file.absolute, byteSize: local.byteSize }, local.checksum);
      summary.copied++;
      summary.copiedBytes += local.byteSize;
      deps.log(`${step} copied ${file.key} (${formatBytes(local.byteSize)})`);
    } catch (error) {
      fail(errorText(error));
    }
  }
  return summary;
}

export function formatBytes(bytes: number) {
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = "";
  for (const next of units) {
    if (value < 1024) break;
    value /= 1024;
    unit = next;
  }
  return unit ? `${bytes.toLocaleString("en-US")} bytes, ${value.toFixed(1)} ${unit}` : `${bytes.toLocaleString("en-US")} bytes`;
}

/** The final report lines: counts, skipped names and every failure. */
export function summaryLines(plan: CopyPlan, summary: CopySummary) {
  const lines = ["", `Summary (${summary.apply ? "apply" : "dry run, nothing copied"}${summary.verify ? ", verify" : ""}):`];
  lines.push(`  files found:            ${plan.files.length} (${formatBytes(plan.files.reduce((total, file) => total + file.byteSize, 0))})`);
  if (summary.apply) lines.push(`  copied:                 ${summary.copied} (${formatBytes(summary.copiedBytes)})`);
  else lines.push(`  would copy:             ${summary.wouldCopy} (${formatBytes(summary.wouldCopyBytes)})`);
  lines.push(`  skipped, already in S3: ${summary.skipped}${summary.verify ? ` (${summary.verified} SHA-256 verified)` : ""}`);
  lines.push(`  skipped, temp files:    ${plan.temp.length}`);
  lines.push(`  skipped, invalid names: ${plan.invalid.length}`);
  lines.push(`  skipped, not regular:   ${plan.unsupported.length}`);
  lines.push(`  failed:                 ${summary.failures.length}`);
  if (plan.invalid.length) {
    lines.push("", "Invalid names (not copied, not renamed; reads of these keys will fail once FILE_STORAGE_DRIVER=s3):");
    for (const item of plan.invalid) lines.push(`  ${JSON.stringify(item.relative)}: ${item.reason}`);
  }
  if (plan.unsupported.length) {
    lines.push("", "Not regular files (not copied):");
    for (const item of plan.unsupported) lines.push(`  ${JSON.stringify(item.relative)}: ${item.reason}`);
  }
  if (summary.failures.length) {
    lines.push("", "Failures:");
    for (const failure of summary.failures) lines.push(`  ${JSON.stringify(failure.key)}: ${failure.error}`);
  }
  return lines;
}
