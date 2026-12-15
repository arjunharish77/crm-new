import { closeSync, fstatSync, openSync, readFileSync } from "fs";
import { parseCommSigningKeys, type CommSigningKeys } from "@comm/contracts/internal-api";

// Communications P1 WP-3 (p1-1 Task P1-1.6; G5_CREDENTIAL_CONTRACT.md §3.3 amends p1-5 Step 7):
// the CRM's copy of the communications service signing keys is a protected FILE, not an env value.
//
//   COMM_SIGNING_KEYS_FILE=/run/secrets/crm_comm_signing_keys   (set by docker-compose.yml for web
//   only, from CRM_COMM_SIGNING_KEYS_HOST_FILE; empty = not configured)
//   {"current":{"id":"k1","secret":"<64+ random chars>"},"previous"?:{"id":"k0","secret":"..."}}
//
// Same JSON shape as the service's `comm_signing_keys` (one parser, in the contracts package).
// Host file /opt/unnatify-secrets/crm/comm_signing_keys, owner uid 1001 (the image's `nextjs`),
// mode 0400. Production refuses a group/world-readable file. A good file is read once per path:
// rotating means recreating web (a bind-mounted secret keeps pointing at the old inode after the
// host file is replaced anyway; the runbook recreates web, then the sender). A failure is retried
// after FAILURE_RETRY_MS so a fixed file is picked up without a restart.
//
// Errors are codes. Nothing here ever logs or returns key material or file content.

export type CommInternalKeysResult =
  | Readonly<{ ok: true; keys: CommSigningKeys }>
  | Readonly<{ ok: false; code: "NOT_CONFIGURED" | "KEYS_FILE_UNREADABLE" | "KEYS_FILE_MODE_UNSAFE" | "KEYS_FILE_INVALID" }>;

const MAX_FILE_BYTES = 8 * 1024;
const FAILURE_RETRY_MS = 30_000;

/** Reads and checks one key file: a regular file, small, not group/world readable in production, valid JSON shape. */
export function loadCommInternalKeysFile(path: string, options: { production: boolean }): CommInternalKeysResult {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return { ok: false, code: "KEYS_FILE_UNREADABLE" };
  }
  try {
    const stat = fstatSync(fd);
    // The /dev/null placeholder (switch unset but variable forced) is a character device: refused.
    if (!stat.isFile()) return { ok: false, code: "KEYS_FILE_UNREADABLE" };
    if (options.production && (stat.mode & 0o077) !== 0) return { ok: false, code: "KEYS_FILE_MODE_UNSAFE" };
    if (stat.size === 0 || stat.size > MAX_FILE_BYTES) return { ok: false, code: "KEYS_FILE_INVALID" };
    const keys = parseCommSigningKeys(readFileSync(fd, "utf8"));
    return keys ? { ok: true, keys } : { ok: false, code: "KEYS_FILE_INVALID" };
  } catch {
    return { ok: false, code: "KEYS_FILE_UNREADABLE" };
  } finally {
    closeSync(fd);
  }
}

let cached: { path: string; result: CommInternalKeysResult; at: number } | null = null;

/** The process's signing keys for verifying service requests (current + previous during rotation). */
export function getCommInternalKeys(
  options: { path?: string; production?: boolean; now?: number } = {},
): CommInternalKeysResult {
  const path = (options.path ?? process.env.COMM_SIGNING_KEYS_FILE ?? "").trim();
  const now = options.now ?? Date.now();
  if (!path) return { ok: false, code: "NOT_CONFIGURED" };
  if (cached && cached.path === path && (cached.result.ok || now - cached.at < FAILURE_RETRY_MS)) return cached.result;
  const result = loadCommInternalKeysFile(path, { production: options.production ?? process.env.NODE_ENV === "production" });
  cached = { path, result, at: now };
  return result;
}

/** Tests only. */
export function resetCommInternalKeysCache() {
  cached = null;
}
