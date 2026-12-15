import { randomUUID } from "crypto";
import { NextResponse } from "next/server";
import type { z } from "zod";
import {
  COMM_INTERNAL_MAX_BODY_BYTES,
  COMM_INTERNAL_PATH_PREFIX,
  type CommInternalErrorCode,
} from "@comm/contracts/internal-api";
import { verifyCommRequest, COMM_SIGNATURE_HEADER, type CommSignatureFailure } from "@comm/contracts/signature";
import { COMM_CONTRACT_VERSION } from "@comm/contracts/version";
import { getCommInternalKeys, type CommInternalKeysResult } from "@/lib/server/comm-internal-keys";
import { rememberCommNonce } from "@/lib/server/comm-internal-nonce";
import { errorDetail, logEvent } from "@/lib/server/logger";

// Communications P1 WP-3 (p1-1 Task P1-1.6; G2 §5): the one wrapper every signed service -> CRM
// operation under /api/internal/communications/* goes through. Order of checks:
//
//   1. COMM_INTERNAL_API_ENABLED must be "true", else 404 (even with a valid signature).
//   2. Audience: the path is under COMM_INTERNAL_PATH_PREFIX, method POST, no query string.
//   3. The CRM's copy of the signing keys (comm-internal-keys.ts) must be usable.
//   4. Body at most COMM_INTERNAL_MAX_BODY_BYTES (Content-Length first, then while streaming), UTF-8.
//   5. verifyCommRequest (contracts package): key id current or previous, 60 s timestamp skew,
//      HMAC over audience.t.n.METHOD.path.sha256(body) compared in constant time, then the nonce is
//      inserted into CommServiceNonce (unique key: a replay is refused).
//   6. JSON + contractVersion + the operation's strict zod schema (400 on failure).
//   7. The handler. Its result is returned as JSON (or its Response as is).
//
// Every refusal in 1-5 is the SAME reply: 404 {"error":"NOT_FOUND","requestId"}. The reason goes to
// the CRM log only (redacted logger; never the header, body, key or nonce). After the signature is
// proven, replies carry stable codes (contracts COMM_INTERNAL_ERROR_CODES). Every reply has
// Cache-Control: no-store and x-request-id. A valid signature proves "the communications
// service" only, never a user or tenant: handlers take tenant/actor from the claimed CRM row.
//
// Adding an operation (WP-5):
//   // src/app/api/internal/communications/<operation>/route.ts
//   import { ClaimRequest } from "@comm/contracts/envelopes";
//   import { commInternalRoute } from "@/lib/server/comm-internal-route";
//   export async function POST(request: Request) {
//     return commInternalRoute(request, ClaimRequest, async (body, context) => ({ contractVersion: 1, ... }));
//   }
// The service calls it with createCrmClient(...).call("<operation>", body, ResponseSchema).

export type CommInternalContext = Readonly<{ requestId: string; keyId: string; path: string }>;

export type CommInternalRouteOptions = {
  /** Overrides COMM_INTERNAL_API_ENABLED (tests). */
  enabled?: boolean;
  keys?: () => CommInternalKeysResult;
  rememberNonce?: (keyId: string, nonce: string, expiresAt: Date) => Promise<boolean>;
  /** Unix seconds. */
  now?: () => number;
};

type RefusalReason =
  | CommSignatureFailure
  | Exclude<CommInternalKeysResult, { ok: true }>["code"]
  | "WRONG_PATH"
  | "QUERY_NOT_ALLOWED"
  | "METHOD_NOT_ALLOWED"
  | "BODY_TOO_LARGE"
  | "BODY_NOT_UTF8";

const REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;

export function isCommInternalApiEnabled(value: string | undefined = process.env.COMM_INTERNAL_API_ENABLED) {
  return value?.trim().toLowerCase() === "true";
}

/**
 * P2 provisioning routes (/api/internal/communications/provisioning/*) need their own switch on top
 * of COMM_INTERNAL_API_ENABLED, so turning the P1 API on does not also open domain provisioning to
 * whoever holds the signing key (release runbook gap G-14). Off unless exactly "true".
 */
export function isCommProvisioningApiEnabled(value: string | undefined = process.env.COMM_PROVISIONING_API_ENABLED) {
  return isCommInternalApiEnabled() && value?.trim().toLowerCase() === "true";
}

function reply(status: number, body: unknown, requestId: string) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store", "x-request-id": requestId } });
}

function errorReply(status: number, code: CommInternalErrorCode, requestId: string, extra: Record<string, unknown> = {}) {
  return reply(status, { error: code, requestId, ...extra }, requestId);
}

/** Reads at most `max` bytes; null when larger. Never buffers more than max + one chunk. */
async function readCappedBody(request: Request, max: number): Promise<Uint8Array | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^[0-9]{1,12}$/.test(declared) || Number(declared) > max)) return null;
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export async function commInternalRoute<T>(
  request: Request,
  schema: z.ZodType<T>,
  handler: (body: T, context: CommInternalContext) => Promise<Response | Record<string, unknown>>,
  options: CommInternalRouteOptions = {},
): Promise<Response> {
  const supplied = request.headers.get("x-request-id");
  const requestId = supplied && REQUEST_ID.test(supplied) ? supplied : randomUUID();
  const url = new URL(request.url);
  const path = url.pathname;
  const refuse = (reason: RefusalReason) => {
    logEvent("warn", "comm_internal.refused", { requestId, route: path.slice(0, 200), reason });
    return errorReply(404, "NOT_FOUND", requestId);
  };

  // 1. Dark by default. No log line: a disabled API is the normal state.
  if (!(options.enabled ?? isCommInternalApiEnabled())) return errorReply(404, "NOT_FOUND", requestId);

  // 2. Audience (the signed string also carries the fixed audience constant).
  if (!path.startsWith(COMM_INTERNAL_PATH_PREFIX) || path.length > 200) return refuse("WRONG_PATH");
  if (url.search) return refuse("QUERY_NOT_ALLOWED");
  if (request.method !== "POST") return refuse("METHOD_NOT_ALLOWED");

  // 3. Keys.
  const keys = (options.keys ?? (() => getCommInternalKeys()))();
  if (!keys.ok) return refuse(keys.code);

  // 4. Body.
  const bytes = await readCappedBody(request, COMM_INTERNAL_MAX_BODY_BYTES).catch(() => null);
  if (!bytes) return refuse("BODY_TOO_LARGE");
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return refuse("BODY_NOT_UTF8");
  }

  // 5. Signature, freshness, replay.
  let nonceStoreFailed = false;
  const remember = options.rememberNonce ?? rememberCommNonce;
  let verified: Awaited<ReturnType<typeof verifyCommRequest>>;
  try {
    verified = await verifyCommRequest(
      request.headers.get(COMM_SIGNATURE_HEADER),
      { method: request.method, path, body: raw },
      { current: keys.keys.current, previous: keys.keys.previous },
      async (keyId, nonce, expiresAt) => {
        try {
          return await remember(keyId, nonce, expiresAt);
        } catch (error) {
          nonceStoreFailed = true;
          throw error;
        }
      },
      options.now?.(),
    );
  } catch (error) {
    if (nonceStoreFailed) {
      // Only reachable with a valid signature: say so to the caller, fail closed.
      logEvent("error", "comm_internal.nonce_store_failed", { requestId, route: path, error: errorDetail(error) });
      return errorReply(503, "NONCE_STORE_UNAVAILABLE", requestId);
    }
    logEvent("error", "comm_internal.verify_failed", { requestId, route: path, error: errorDetail(error) });
    return errorReply(500, "INTERNAL_ERROR", requestId);
  }
  if (!verified.ok) return refuse(verified.reason);
  if (keys.keys.previous && verified.keyId === keys.keys.previous.id) {
    logEvent("info", "comm_internal.previous_key_used", { requestId, route: path, keyId: verified.keyId });
  }

  // 6. Envelope.
  let parsed: unknown;
  try {
    parsed = raw ? JSON.parse(raw) : undefined;
  } catch {
    logEvent("warn", "comm_internal.invalid_request", { requestId, route: path, problem: "json" });
    return errorReply(400, "INVALID_REQUEST", requestId);
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && "contractVersion" in parsed && (parsed as { contractVersion: unknown }).contractVersion !== COMM_CONTRACT_VERSION) {
    logEvent("warn", "comm_internal.invalid_request", { requestId, route: path, problem: "contract_version" });
    return errorReply(400, "CONTRACT_VERSION_UNSUPPORTED", requestId, { supported: COMM_CONTRACT_VERSION });
  }
  const checked = schema.safeParse(parsed);
  if (!checked.success) {
    // Paths and issue codes only: never the received values.
    const issues = checked.error.issues.slice(0, 5).map(issue => ({ path: issue.path.map(String).join(".").slice(0, 100), code: issue.code }));
    logEvent("warn", "comm_internal.invalid_request", { requestId, route: path, problem: "schema", issues });
    return errorReply(400, "INVALID_REQUEST", requestId, { issues });
  }

  // 7. The operation.
  try {
    const result = await handler(checked.data, { requestId, keyId: verified.keyId, path });
    if (result instanceof Response) {
      result.headers.set("Cache-Control", "no-store");
      result.headers.set("x-request-id", requestId);
      return result;
    }
    return reply(200, result, requestId);
  } catch (error) {
    logEvent("error", "comm_internal.handler_failed", { requestId, route: path, error: errorDetail(error) });
    return errorReply(500, "INTERNAL_ERROR", requestId);
  }
}
