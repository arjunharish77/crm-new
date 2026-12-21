import type { z } from "zod";
import {
  COMM_INTERNAL_ERROR_CODES,
  COMM_INTERNAL_MAX_BODY_BYTES,
  COMM_INTERNAL_PATH_PREFIX,
  COMM_SIGNATURE_HEADER,
  signCommRequest,
  type CommInternalErrorCode,
  type CommSigningKeys,
  isCommErrorCode,
  type CommErrorCode,
} from "../../../../packages/communication-contracts/src/index";

// Communications P1 WP-3 (p1-1 Task P1-1.6; G2 §5): the sender's signed client for the CRM's private
// operations under /api/internal/communications/*. Base URL from CRM_INTERNAL_BASE_URL (Compose:
// http://web:3000 over the internal comm-net network). Each call:
//   - serialises the body once, refuses it above the CRM's 256 KiB limit before sending;
//   - signs METHOD + path + sha256(body) with the CURRENT key (the CRM also accepts the previous
//     key during rotation), a fresh timestamp and a random nonce (contracts signCommRequest);
//   - never follows a redirect (a signed body is never re-sent elsewhere), times out, and
//     validates the 200 reply with the operation's strict response schema.
// Results are codes; nothing returned or thrown contains the signature, the key, the body or the
// reply text, so callers can log results as they are.

export type CrmClientErrorCode =
  | "CRM_KEYS_UNAVAILABLE"
  | "CRM_REQUEST_INVALID"
  | "CRM_REQUEST_TOO_LARGE"
  | "CRM_UNREACHABLE"
  | "CRM_TIMEOUT"
  /** 404: the internal API is off (COMM_INTERNAL_API_ENABLED), the CRM refused the signature, or the route is missing. */
  | "CRM_NOT_FOUND"
  | "CRM_REJECTED"
  | "CRM_UNAVAILABLE"
  | "CRM_BAD_RESPONSE";

export type CrmCallResult<T> =
  | Readonly<{ ok: true; status: number; data: T }>
  | Readonly<{ ok: false; code: CrmClientErrorCode; status?: number; crmError?: CommInternalErrorCode | CommErrorCode }>;

export type CrmClientOptions = Readonly<{
  baseUrl: string;
  /** The sender's signing keys (from its comm_signing_keys file), or null when unusable. */
  keys: () => CommSigningKeys | null;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Unix seconds (tests). */
  now?: () => number;
  /** Request id generator (sent as x-request-id; the CRM logs it). */
  requestId?: () => string;
}>;

export type CrmClient = Readonly<{
  call<T>(operation: string, body: unknown, responseSchema: z.ZodType<T>, options?: { requestId?: string; timeoutMs?: number }): Promise<CrmCallResult<T>>;
}>;

const OPERATION = /^[a-z0-9-]{1,64}(\/[a-z0-9-]{1,64}){0,3}$/;
// Review fix (22 Dec 2026, finding 6): 4 MiB. A designed email near the template limits (512 KB HTML, 256 KB text)
// plus filled variables, tracked links and JSON escaping can pass 1 MiB; the CRM also refuses an over-large
// rendered email when the message is created (comm-send-intent), so this is only the transport ceiling.
const MAX_REPLY_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 2_500;

// The wrapper's codes (NOT_FOUND, INVALID_REQUEST, ...) and the operations' own refusals
// (CLAIM_SUPERSEDED, OUTCOME_CONFLICT, ...), both from the contracts package.
function isInternalErrorCode(value: unknown): value is CommInternalErrorCode | CommErrorCode {
  return typeof value === "string" && ((COMM_INTERNAL_ERROR_CODES as readonly string[]).includes(value) || isCommErrorCode(value));
}

export function createCrmClient(options: CrmClientOptions): CrmClient {
  const doFetch = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const base = new URL(options.baseUrl);
  const newRequestId = options.requestId ?? (() => `comm-${crypto.randomUUID()}`);

  return Object.freeze({
    async call<T>(operation: string, body: unknown, responseSchema: z.ZodType<T>, callOptions: { requestId?: string; timeoutMs?: number } = {}): Promise<CrmCallResult<T>> {
      if (!OPERATION.test(operation)) return { ok: false, code: "CRM_REQUEST_INVALID" };
      const keys = options.keys();
      if (!keys) return { ok: false, code: "CRM_KEYS_UNAVAILABLE" };
      let text: string;
      try {
        text = JSON.stringify(body);
      } catch {
        return { ok: false, code: "CRM_REQUEST_INVALID" };
      }
      if (typeof text !== "string") return { ok: false, code: "CRM_REQUEST_INVALID" };
      if (Buffer.byteLength(text, "utf8") > COMM_INTERNAL_MAX_BODY_BYTES) return { ok: false, code: "CRM_REQUEST_TOO_LARGE" };

      const url = new URL(`${COMM_INTERNAL_PATH_PREFIX}${operation}`, base.origin);
      let header: string;
      try {
        header = signCommRequest(keys.current, { method: "POST", path: url.pathname, body: text }, options.now ? { timestamp: options.now() } : {});
      } catch {
        return { ok: false, code: "CRM_KEYS_UNAVAILABLE" };
      }

      let response: Response;
      try {
        response = await doFetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            [COMM_SIGNATURE_HEADER]: header,
            "x-request-id": callOptions.requestId ?? newRequestId(),
          },
          body: text,
          redirect: "error",
          signal: AbortSignal.timeout(callOptions.timeoutMs ?? timeoutMs),
        });
      } catch (error) {
        const name = (error as { name?: string })?.name;
        return { ok: false, code: name === "TimeoutError" || name === "AbortError" ? "CRM_TIMEOUT" : "CRM_UNREACHABLE" };
      }

      let reply: unknown = null;
      try {
        const raw = await response.text();
        if (raw.length > MAX_REPLY_BYTES) return { ok: false, code: "CRM_BAD_RESPONSE", status: response.status };
        reply = raw ? JSON.parse(raw) : null;
      } catch {
        reply = null;
      }
      const crmError = reply && typeof reply === "object" && isInternalErrorCode((reply as { error?: unknown }).error) ? (reply as { error: CommInternalErrorCode | CommErrorCode }).error : undefined;

      if (response.status === 200) {
        const parsed = responseSchema.safeParse(reply);
        return parsed.success ? { ok: true, status: 200, data: parsed.data } : { ok: false, code: "CRM_BAD_RESPONSE", status: 200 };
      }
      const failure = (code: CrmClientErrorCode): CrmCallResult<T> => (crmError ? { ok: false, code, status: response.status, crmError } : { ok: false, code, status: response.status });
      if (response.status === 404) return failure("CRM_NOT_FOUND");
      if (response.status >= 500) return failure("CRM_UNAVAILABLE");
      if (response.status >= 400) return failure("CRM_REJECTED");
      return failure("CRM_BAD_RESPONSE");
    },
  });
}
