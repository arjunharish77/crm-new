import type { LookupFunction } from "node:net";
import { Agent } from "undici";
import { resolveSafeOutboundDestination, type SafeDestination } from "@/lib/server/outbound-request-guard";

// The one way server code calls an address that a workspace configured (app webhooks,
// external-integration pushes, click-to-call providers...).
//  - The address goes through the SSRF guard immediately before the call (a hostname can start
//    resolving to an internal address after it was saved).
//  - The connection goes only to an address the guard checked (DNS rebinding): an undici Agent
//    whose connect.lookup answers from the checked list and never asks DNS again. The URL is
//    unchanged, so the Host header and TLS SNI/certificate check use the real host name.
//  - Redirects are never followed: a 3xx comes back as a non-ok answer. Following one would
//    re-send the body and credential headers to a host nobody approved.
//  - One timeout covers connecting, the headers and reading the body.
//  - At most maxResponseBytes of the answer are read; the rest is cancelled (truncated: true).
// Fixed vendor hosts (api.plivo.com...) and env-configured internal services (ML service, voice
// bot service) may still call fetch directly -- see the allow-list in tests/no-bare-fetch.test.ts.
// undici is pinned to the major Node 24 bundles (7.x), so its Agent is a valid dispatcher for the
// built-in fetch.

export const DEFAULT_OUTBOUND_TIMEOUT_MS = 10_000;
export const DEFAULT_OUTBOUND_MAX_RESPONSE_BYTES = 64 * 1024;

export class OutboundTimeoutError extends Error {
  /** `beforeSending`: the time ran out while the name was looked up, so nothing was sent. */
  constructor(readonly timeoutMs: number, readonly beforeSending = false) {
    super(`The request timed out after ${Math.ceil(timeoutMs / 1000)} s`);
    this.name = "OutboundTimeoutError";
  }
}

export type SafeOutboundInit = Omit<RequestInit, "redirect" | "signal" | "window">;
export type SafeOutboundOptions = { timeoutMs?: number; maxResponseBytes?: number };
export type SafeOutboundResponse = { status: number; ok: boolean; headers: Headers; text: string; truncated: boolean };

// A net/tls lookup that only ever answers with the checked addresses, and only for the checked
// host name. Handles both call shapes Node uses: { all: true } (autoSelectFamily, the default)
// wants an array; otherwise one address and its family.
export function pinnedLookup(destination: SafeDestination): LookupFunction {
  return ((hostname: string, options: unknown, callback: (...args: any[]) => void) => {
    const opts = typeof options === "number" ? { family: options } : ((options ?? {}) as { family?: number | string; all?: boolean });
    const wanted = opts.family === "IPv4" ? 4 : opts.family === "IPv6" ? 6 : Number(opts.family ?? 0);
    const candidates = destination.addresses.filter((entry) => !wanted || entry.family === wanted);
    if (String(hostname).toLowerCase() !== destination.hostname || candidates.length === 0) {
      const error = Object.assign(new Error(`Refusing to connect to ${hostname}: not the checked destination`), { code: "ENOTFOUND", hostname });
      callback(error, opts.all ? [] : "", 0);
      return;
    }
    if (opts.all) {
      callback(null, candidates.map(({ address, family }) => ({ address, family })));
      return;
    }
    callback(null, candidates[0].address, candidates[0].family);
  }) as LookupFunction;
}

export function createPinnedAgent(destination: SafeDestination): Agent {
  return new Agent({ connect: { lookup: pinnedLookup(destination) } as any });
}

function isAbort(error: unknown) {
  const name = (error as { name?: string } | null)?.name;
  return name === "TimeoutError" || name === "AbortError";
}

async function readCapped(response: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) return { text: "", truncated: false };
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { text: Buffer.concat(chunks).toString("utf8"), truncated: false };
    const room = maxBytes - size;
    if (value.byteLength > room) {
      if (room > 0) chunks.push(Buffer.from(value.subarray(0, room)));
      await reader.cancel().catch(() => undefined);
      return { text: Buffer.concat(chunks).toString("utf8"), truncated: true };
    }
    chunks.push(Buffer.from(value));
    size += value.byteLength;
  }
}

export async function safeOutboundFetch(url: string, init: SafeOutboundInit = {}, options: SafeOutboundOptions = {}): Promise<SafeOutboundResponse> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_OUTBOUND_TIMEOUT_MS;
  const maxBytes = Math.max(0, options.maxResponseBytes ?? DEFAULT_OUTBOUND_MAX_RESPONSE_BYTES);
  // The timeout starts before DNS: a resolver that never answers must not hang the caller.
  const signal = AbortSignal.timeout(timeoutMs);
  const destination = await new Promise<SafeDestination>((resolve, reject) => {
    const onAbort = () => reject(new OutboundTimeoutError(timeoutMs, true));
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    resolveSafeOutboundDestination(url).then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
  const dispatcher = createPinnedAgent(destination);
  try {
    // Spread first, then force: a caller can't switch redirects back on, drop the timeout or
    // bring its own (unpinned) dispatcher.
    const response = await fetch(url, { ...init, redirect: "manual", signal, dispatcher } as RequestInit);
    const { text, truncated } = await readCapped(response, maxBytes);
    return { status: response.status, ok: response.ok, headers: response.headers, text, truncated };
  } catch (error) {
    if (isAbort(error) || signal.aborted) throw new OutboundTimeoutError(timeoutMs);
    throw error;
  } finally {
    // One agent per call; the body has been read (or the call failed), so close its socket now.
    dispatcher.destroy().catch(() => undefined);
  }
}

// A large download passed on as it arrives (WhatsApp files, up to 100 MB): the same guarded, pinned
// connection, no redirects, one timeout for all of it. `consume` limits the size.
export async function safeOutboundStream<T>(url: string, init: SafeOutboundInit, options: { timeoutMs: number }, consume: (response: { status: number; ok: boolean; body: ReadableStream<Uint8Array> | null }) => Promise<T>): Promise<T> {
  const destination = await resolveSafeOutboundDestination(url);
  const dispatcher = createPinnedAgent(destination);
  try {
    const response = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(options.timeoutMs), dispatcher } as RequestInit);
    try {
      return await consume({ status: response.status, ok: response.ok, body: response.body });
    } finally {
      if (!response.bodyUsed) await response.body?.cancel().catch(() => undefined);
    }
  } finally {
    dispatcher.destroy().catch(() => undefined);
  }
}

export type SafeOutboundBytesResponse = { status: number; ok: boolean; headers: Headers; bytes: Buffer; finalUrl: string };

// A binary download (call recordings from the dialler, 16 Dec 2026): the same pinned, guarded
// connection as safeOutboundFetch, a size cap (refused when exceeded, never truncated) and up to
// `maxRedirects` redirects, each hop checked by the same guard (recording links often redirect to
// cloud storage).
export async function safeOutboundFetchBytes(
  url: string,
  options: { timeoutMs?: number; maxResponseBytes: number; maxRedirects?: number },
): Promise<SafeOutboundBytesResponse> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_OUTBOUND_TIMEOUT_MS;
  const signal = AbortSignal.timeout(timeoutMs);
  let current = url;
  for (let hop = 0; hop <= (options.maxRedirects ?? 3); hop++) {
    const destination = await new Promise<SafeDestination>((resolve, reject) => {
      const onAbort = () => reject(new OutboundTimeoutError(timeoutMs));
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
      resolveSafeOutboundDestination(current).then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
    const dispatcher = createPinnedAgent(destination);
    try {
      const response = await fetch(current, { redirect: "manual", signal, dispatcher } as RequestInit);
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) {
        await response.body?.cancel().catch(() => undefined);
        current = new URL(location, current).toString();
        continue;
      }
      const declared = Number(response.headers.get("content-length") ?? "0");
      if (declared > options.maxResponseBytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error("OUTBOUND_RESPONSE_TOO_LARGE");
      }
      const chunks: Buffer[] = [];
      let size = 0;
      if (response.body) {
        const reader = response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > options.maxResponseBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error("OUTBOUND_RESPONSE_TOO_LARGE");
          }
          chunks.push(Buffer.from(value));
        }
      }
      return { status: response.status, ok: response.ok, headers: response.headers, bytes: Buffer.concat(chunks), finalUrl: current };
    } catch (error) {
      if (isAbort(error) || signal.aborted) throw new OutboundTimeoutError(timeoutMs);
      throw error;
    } finally {
      dispatcher.destroy().catch(() => undefined);
    }
  }
  throw new Error("OUTBOUND_TOO_MANY_REDIRECTS");
}
