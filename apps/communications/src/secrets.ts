import * as nodeFs from "node:fs";
import { join } from "node:path";
import { isUsableCommSigningKey, type CommSigningKey } from "../../../packages/communication-contracts/src/index";
import type { CommSecretName } from "./role";

// Secret files (owner decision 2026-12-13; G5 contract §3.3/§3.6). Each role opens ONLY its own
// files under COMM_SECRETS_DIR (Compose mounts them read-only at /run/secrets/<name>). A problem
// never stops the process: it becomes a stable code that makes readiness fail closed. Codes and
// file names only; a secret's content never appears in an error, a log line or a readiness body.

export type SecretErrorCode =
  | "SECRET_FILE_MISSING" // no such file
  | "SECRET_FILE_NOT_CONFIGURED" // not a regular file (Compose mounts /dev/null when the host file is unset)
  | "SECRET_FILE_UNREADABLE" // permission denied for this uid
  | "SECRET_FILE_PERMISSIONS" // group/world bits set (refused when COMM_ENV=production)
  | "SECRET_FILE_EMPTY"
  | "SECRET_FILE_TOO_LARGE"
  | "SECRET_FILE_INVALID"; // content has the wrong shape for its kind

/** Identity of the file as it was read; compared later to detect rotation (`stale_credentials`). */
export type FileFingerprint = Readonly<{ dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }>;

export type SecretFile =
  | Readonly<{ name: CommSecretName; path: string; ok: true; text: string; fingerprint: FileFingerprint; mode: number; ownerUid: number }>
  | Readonly<{ name: CommSecretName; path: string; ok: false; code: SecretErrorCode }>;

/** The few fs calls used, injectable so tests can prove which paths a role opens. */
export type SecretFs = Pick<typeof nodeFs, "statSync" | "openSync" | "fstatSync" | "readFileSync" | "closeSync">;

export const SECRET_FILE_MAX_BYTES = 64 * 1024;

function errorCode(error: unknown): SecretErrorCode {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOENT" || code === "ENOTDIR") return "SECRET_FILE_MISSING";
  return "SECRET_FILE_UNREADABLE";
}

function fingerprintOf(stat: nodeFs.Stats): FileFingerprint {
  return Object.freeze({ dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs });
}

/** Reads one secret file with the G5 checks. Never throws. */
export function readSecretFile(
  dir: string,
  name: CommSecretName,
  options: { strictPermissions: boolean; fs?: SecretFs },
): SecretFile {
  const fs = options.fs ?? nodeFs;
  const path = join(dir, name);
  const fail = (code: SecretErrorCode): SecretFile => Object.freeze({ name, path, ok: false, code });
  // stat first so a FIFO or device is never opened (opening a FIFO would block).
  let stat: nodeFs.Stats;
  try {
    stat = fs.statSync(path);
  } catch (error) {
    return fail(errorCode(error));
  }
  if (!stat.isFile()) return fail("SECRET_FILE_NOT_CONFIGURED");
  let fd: number;
  try {
    fd = fs.openSync(path, "r");
  } catch (error) {
    return fail(errorCode(error));
  }
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile()) return fail("SECRET_FILE_NOT_CONFIGURED");
    if (options.strictPermissions && (opened.mode & 0o077) !== 0) return fail("SECRET_FILE_PERMISSIONS");
    if (opened.size === 0) return fail("SECRET_FILE_EMPTY");
    if (opened.size > SECRET_FILE_MAX_BYTES) return fail("SECRET_FILE_TOO_LARGE");
    const text = fs.readFileSync(fd, "utf8");
    if (!text.trim()) return fail("SECRET_FILE_EMPTY");
    return Object.freeze({
      name,
      path,
      ok: true,
      text,
      fingerprint: fingerprintOf(opened),
      mode: opened.mode & 0o7777,
      ownerUid: opened.uid,
    });
  } catch (error) {
    return fail(errorCode(error));
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // nothing useful to do
    }
  }
}

/**
 * Has the file changed since it was read? A bind-mounted file keeps pointing at the inode it was
 * mounted with, so replacing the host file (new inode) is invisible inside the container except
 * that the old inode's link count drops to 0; an in-place edit changes size/mtime/ctime. Either
 * means the running process holds credentials that no longer match the host file.
 */
export function secretFileChanged(path: string, fingerprint: FileFingerprint, fs: Pick<typeof nodeFs, "statSync"> = nodeFs): boolean {
  let stat: nodeFs.Stats;
  try {
    stat = fs.statSync(path);
  } catch {
    return true;
  }
  return (
    stat.nlink === 0 ||
    stat.dev !== fingerprint.dev ||
    stat.ino !== fingerprint.ino ||
    stat.size !== fingerprint.size ||
    stat.mtimeMs !== fingerprint.mtimeMs ||
    stat.ctimeMs !== fingerprint.ctimeMs
  );
}

/** postgres:// or postgresql:// URL with a host. */
export function parseDatabaseUrl(text: string): string | null {
  const value = text.trim();
  try {
    const url = new URL(value);
    return ["postgres:", "postgresql:"].includes(url.protocol) && url.hostname ? value : null;
  } catch {
    return null;
  }
}

/** redis:// or rediss:// URL with a host; a password is required in production. */
export function parseRedisUrl(text: string, requirePassword: boolean): string | null {
  const value = text.trim();
  try {
    const url = new URL(value);
    if (!["redis:", "rediss:"].includes(url.protocol) || !url.hostname) return null;
    if (requirePassword && !url.password) return null;
    return value;
  } catch {
    return null;
  }
}

export type SigningKeys = Readonly<{ current: CommSigningKey; previous: CommSigningKey | null }>;

/** `{"current":{"id","secret"},"previous"?:{"id","secret"}}` with the verifier's key rule. */
export function parseSigningKeys(text: string): SigningKeys | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (Object.keys(record).some(key => key !== "current" && key !== "previous")) return null;
  const shape = (value: unknown): CommSigningKey | null => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const entry = value as Record<string, unknown>;
    if (Object.keys(entry).length !== 2 || typeof entry.id !== "string" || typeof entry.secret !== "string") return null;
    const key = { id: entry.id, secret: entry.secret };
    return isUsableCommSigningKey(key) ? key : null;
  };
  const current = shape(record.current);
  if (!current) return null;
  const previous = record.previous === undefined || record.previous === null ? null : shape(record.previous);
  if (record.previous !== undefined && record.previous !== null && !previous) return null;
  if (previous && previous.id === current.id) return null;
  return Object.freeze({ current, previous });
}
