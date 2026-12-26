import { createReadStream, promises as fs } from "fs";
import crypto from "crypto";
import os from "os";
import path from "path";
import { Readable } from "stream";
import { deleteS3Object, getS3Object, getS3ObjectStream, headS3Object, putS3Object } from "@/lib/storage/s3-storage";

const DEFAULT_STORAGE_ROOT = path.join(process.cwd(), "storage");
export type FileStorageDriver = "local" | "s3";

export type PrivateFileWrite = {
  storageKey: string;
  bucket: string;
  driver: FileStorageDriver;
  byteSize: number;
  checksum: string;
  contentType?: string | null;
};

export function storageRoot() {
  return path.resolve(process.env.FILE_STORAGE_ROOT || DEFAULT_STORAGE_ROOT);
}

export function getFileStorageDriver(): FileStorageDriver {
  const driver = (process.env.FILE_STORAGE_DRIVER || "local").toLowerCase();
  if (driver === "s3") return "s3";
  return "local";
}

export function normalizeStorageKey(relativePath: string) {
  const normalized = relativePath.replace(/^\/+/, "");
  if (!normalized || normalized.includes("\0")) throw new Error("INVALID_STORAGE_PATH");
  return normalized;
}

export function resolveLocalStoragePath(relativePath: string) {
  const normalized = normalizeStorageKey(relativePath);
  const absolute = path.resolve(storageRoot(), normalized);
  if (!absolute.startsWith(`${storageRoot()}${path.sep}`) && absolute !== storageRoot()) {
    throw new Error("INVALID_STORAGE_PATH");
  }
  return absolute;
}

function checksum(data: Buffer) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export type ScanResult = { clean: boolean; engine: string; scannedAt: string };

// Central scan hook used by generated files and user uploads. No antivirus engine is
// configured: this placeholder does not inspect file content. Upload surfaces must not
// represent its result as a real malware scan. Replace it with an actual engine integration.
export async function scanFileForThreats(_data: Buffer, _filename?: string | null): Promise<ScanResult> {
  return { clean: true, engine: "none-configured", scannedAt: new Date().toISOString() };
}

export async function writePrivateFile(
  relativePath: string,
  data: Buffer,
  options: { bucket?: string; contentType?: string | null } = {},
): Promise<PrivateFileWrite> {
  const driver = getFileStorageDriver();
  const scan = await scanFileForThreats(data, relativePath);
  if (!scan.clean) throw new Error("FILE_FAILED_VIRUS_SCAN");

  const storageKey = normalizeStorageKey(relativePath);
  if (driver === "s3") {
    const digest = checksum(data);
    await putS3Object(storageKey, data, digest, options.contentType);
    return { storageKey, bucket: options.bucket || "private", driver, byteSize: data.length, checksum: digest, contentType: options.contentType ?? null };
  }
  const absolute = resolveLocalStoragePath(storageKey);
  await fs.mkdir(path.dirname(absolute), { recursive: true });
  await fs.writeFile(absolute, data);
  return {
    storageKey,
    bucket: options.bucket || "private",
    driver,
    byteSize: data.length,
    checksum: checksum(data),
    contentType: options.contentType ?? null,
  };
}

// Stream large private files to a temporary file, checking size and hashing as it goes, so long call
// recordings are never held in memory. Local: the temp file sits beside the target and is renamed
// into place atomically. S3: the temp file is uploaded (S3 verifies the SHA-256), then removed.
export async function writePrivateFileStream(
  relativePath: string,
  source: ReadableStream<Uint8Array>,
  options: { maxBytes: number; bucket?: string; contentType?: string | null },
): Promise<PrivateFileWrite & { prefix: Buffer }> {
  const driver = getFileStorageDriver();
  const storageKey = normalizeStorageKey(relativePath);
  let temp: string;
  let absolute: string | null = null;
  if (driver === "s3") {
    temp = path.join(os.tmpdir(), `crm-upload-${crypto.randomUUID()}.tmp`);
  } else {
    absolute = resolveLocalStoragePath(storageKey);
    await fs.mkdir(path.dirname(absolute), { recursive: true });
    temp = `${absolute}.${crypto.randomUUID()}.tmp`;
  }
  const file = await fs.open(temp, "wx", 0o600);
  const hash = crypto.createHash("sha256");
  let byteSize = 0;
  let prefix = Buffer.alloc(0);
  let closed = false;
  const reader = source.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      byteSize += chunk.length;
      if (byteSize > options.maxBytes) throw new Error("PRIVATE_FILE_TOO_LARGE");
      if (prefix.length < 16) prefix = Buffer.concat([prefix, chunk.subarray(0, 16 - prefix.length)]);
      hash.update(chunk);
      let offset = 0;
      while (offset < chunk.length) {
        const result = await file.write(chunk, offset, chunk.length - offset);
        if (!result.bytesWritten) throw new Error("PRIVATE_FILE_WRITE_FAILED");
        offset += result.bytesWritten;
      }
    }
    if (!byteSize) throw new Error("PRIVATE_FILE_EMPTY");
    await file.sync();
    await file.close();
    closed = true;
    const digest = hash.digest("hex");
    if (absolute) await fs.rename(temp, absolute);
    else await putS3Object(storageKey, { filePath: temp, byteSize }, digest, options.contentType);
    return { storageKey, bucket: options.bucket || "private", driver, byteSize, checksum: digest, contentType: options.contentType ?? null, prefix };
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    if (!closed) await file.close().catch(() => undefined);
    // Local success renamed the temp file away; every other path removes it.
    await fs.unlink(temp).catch(() => undefined);
    reader.releaseLock();
  }
}

export async function readPrivateFile(relativePath: string) {
  const driver = getFileStorageDriver();
  if (driver === "s3") return getS3Object(normalizeStorageKey(relativePath));
  return fs.readFile(resolveLocalStoragePath(relativePath));
}

/**
 * A large file for a download, piece by piece instead of whole in memory: its size, and `open` for all
 * of it or for bytes `start` to `end` (inclusive). A missing file fails here, before anything is sent.
 */
export async function openPrivateFile(relativePath: string): Promise<{ size: number; open: (range?: { start: number; end: number }) => Promise<ReadableStream<Uint8Array>> }> {
  if (getFileStorageDriver() === "s3") {
    const key = normalizeStorageKey(relativePath);
    const head = await headS3Object(key);
    if (!head) throw Object.assign(new Error("PRIVATE_FILE_NOT_FOUND"), { code: "ENOENT" });
    return { size: head.byteSize, open: (range) => getS3ObjectStream(key, range) };
  }
  const absolute = resolveLocalStoragePath(relativePath);
  const { size } = await fs.stat(absolute);
  return { size, open: async (range) => Readable.toWeb(createReadStream(absolute, range)) as ReadableStream<Uint8Array> };
}

export async function deletePrivateFile(relativePath: string) {
  const driver = getFileStorageDriver();
  if (driver === "s3") return deleteS3Object(normalizeStorageKey(relativePath));
  try {
    await fs.unlink(resolveLocalStoragePath(relativePath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
