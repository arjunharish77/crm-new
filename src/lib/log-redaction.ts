// G5 credential contract §3.6 rule 2: the one redactor every log line and Sentry event passes
// through before it is written. Pure (no imports, no I/O), so the server logger, both server
// Sentry inits (web and worker) and the browser Sentry init all share it.
//
// - A value whose KEY matches the denylist is replaced with "[redacted]" (any depth, inside
//   objects and arrays).
// - A string VALUE that is, or contains, a `v1:`/`v2:` ciphertext, an AWS access key id or a
//   `Bearer`/`Basic` credential has that part replaced with "[redacted]".
// - Cycles become "[circular]"; input is bounded (depth, node count, array length, string
//   length) so a huge or hostile object can't stall the logger.
//
// The output is JSON-equivalent to the input apart from the redactions: plain objects and arrays
// are copied, `toJSON` is honoured like JSON.stringify does, and Error instances stay Errors (same
// prototype, masked message/stack) so console printing is unchanged.

export const REDACTED = "[redacted]";
export const CIRCULAR = "[circular]";
export const TRUNCATED = "[truncated]";

export const REDACTED_KEY_PATTERN = /secret|token|password|passwd|authorization|api[-_]?key|credential|signature|cookie|__enc|private[-_]?key/i;

export const REDACTION_LIMITS = {
  maxDepth: 20,
  maxNodes: 20_000,
  maxArrayLength: 1_000,
  maxStringLength: 100_000,
} as const;

const B64 = "A-Za-z0-9+/=";
// No lookbehind (older Safari can't parse it): a leading non-alphanumeric (or start) is captured
// as `lead` and put back. `keep` lets a pattern spare a match that is plainly prose.
type ValuePattern = { pattern: RegExp; keep?: (token: string) => boolean };
const VALUE_PATTERNS: ValuePattern[] = [
  // v2:<keyId>:<edk>:<iv>:<tag>:<data> (6 parts)
  { pattern: new RegExp(`(^|[^A-Za-z0-9])v2:[A-Za-z0-9._-]+:[${B64}]+:[${B64}]+:[${B64}]+:[${B64}]*`, "g") },
  // v1:<iv>:<tag>:<data> (4 parts)
  { pattern: new RegExp(`(^|[^A-Za-z0-9])v1:[${B64}]+:[${B64}]+:[${B64}]*`, "g") },
  // AWS access key id
  { pattern: /(^|[^A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/g },
  // Bearer credential (scheme case-insensitive as in HTTP; at least 8 token characters, so
  // "the bearer of" survives)
  { pattern: /(^|[^A-Za-z0-9])(?:[Bb]earer|BEARER)\s+([A-Za-z0-9\-._~+/]{8,}=*)/g },
  // Basic credential (base64 of user:password). The scheme is matched as written in a header,
  // and a token that is just a capitalised or lower-case word ("Basic validation", "Basic
  // Authentication") is left alone: base64 almost always has a digit, + / =, or an inner capital.
  {
    pattern: /(^|[^A-Za-z0-9])(?:Basic|BASIC)\s+([A-Za-z0-9+/]{8,}={0,2})(?![A-Za-z0-9+/=])/g,
    keep: (token) => !/[0-9+/=]/.test(token) && !/[A-Z]/.test(token.slice(1)),
  },
];

export function isRedactedKey(key: string): boolean {
  return REDACTED_KEY_PATTERN.test(key);
}

function isCiphertextShape(value: string) {
  const parts = value.split(":");
  return (value.startsWith("v1:") && parts.length === 4) || (value.startsWith("v2:") && parts.length === 6);
}

/** Masks credential-shaped parts of a string; everything else is returned unchanged. */
export function redactText(value: string): string {
  if (isCiphertextShape(value)) return REDACTED;
  let text = value;
  for (const { pattern, keep } of VALUE_PATTERNS) {
    pattern.lastIndex = 0;
    text = text.replace(pattern, (match: string, lead: string, token: string) => (keep?.(token) ? match : `${lead}${REDACTED}`));
  }
  // Masked first, then bounded, so a cut can never leave half a credential behind.
  return text.length > REDACTION_LIMITS.maxStringLength ? `${text.slice(0, REDACTION_LIMITS.maxStringLength)}…${TRUNCATED}` : text;
}

type State = { nodes: number; ancestors: Set<object> };

function redactError(error: Error, depth: number, state: State): Error {
  const source = error as unknown as Record<string, unknown>;
  const copy = new Error(redactText(String(error.message ?? "")));
  Object.setPrototypeOf(copy, Object.getPrototypeOf(error));
  const target = copy as unknown as Record<string, unknown>;
  const hidden = (key: string, value: unknown) => Object.defineProperty(copy, key, { value, writable: true, configurable: true, enumerable: false });
  hidden("stack", typeof error.stack === "string" ? redactText(error.stack) : error.stack);
  // Non-enumerable own properties that console printing shows (`name` set via defineProperty,
  // `cause`, AggregateError's `errors`) stay non-enumerable, so JSON output is unchanged.
  for (const key of ["name", "cause", "errors"]) {
    if (Object.prototype.hasOwnProperty.call(error, key) && !Object.prototype.propertyIsEnumerable.call(error, key)) {
      hidden(key, isRedactedKey(key) ? REDACTED : walk(source[key], depth + 1, state));
    }
  }
  for (const key of Object.keys(error)) {
    if (key === "stack") continue;
    target[key] = isRedactedKey(key) ? REDACTED : walk(source[key], depth + 1, state);
  }
  return copy;
}

function walk(value: unknown, depth: number, state: State): unknown {
  if (typeof value === "string") return redactText(value);
  if (value === null || typeof value !== "object") return value;
  if (state.ancestors.has(value)) return CIRCULAR;
  if (depth >= REDACTION_LIMITS.maxDepth || state.nodes >= REDACTION_LIMITS.maxNodes) return TRUNCATED;
  state.nodes += 1;

  if (value instanceof Date) return value;
  state.ancestors.add(value);
  try {
    if (value instanceof Error) return redactError(value, depth, state);
    if (Array.isArray(value)) {
      const out = value.slice(0, REDACTION_LIMITS.maxArrayLength).map((item) => walk(item, depth + 1, state));
      if (value.length > REDACTION_LIMITS.maxArrayLength) out.push(`${TRUNCATED} ${value.length - REDACTION_LIMITS.maxArrayLength} more`);
      return out;
    }
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === "function") return walk(toJSON.call(value), depth, state);
    if (value instanceof Map || value instanceof Set || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      out[key] = isRedactedKey(key) ? REDACTED : walk((value as Record<string, unknown>)[key], depth + 1, state);
    }
    return out;
  } finally {
    state.ancestors.delete(value);
  }
}

/** Deep-redacts any value for a log line or an error report. Never throws; never mutates input. */
export function redactForLog<T>(value: T): T {
  try {
    return walk(value, 0, { nodes: 0, ancestors: new Set() }) as T;
  } catch {
    return REDACTED as unknown as T;
  }
}

/**
 * Sentry `beforeSend`: the whole event (message, exception values and stacks, extra, contexts,
 * tags, request headers/data/url, breadcrumbs, user) goes through the same redactor.
 */
export function redactSentryEvent<T>(event: T): T {
  if (!event || typeof event !== "object") return event;
  // The SDK's own processing metadata (scopes, the normalized request it already filtered) is
  // never sent; it is kept as is so the SDK's later steps still see real objects.
  const { sdkProcessingMetadata, ...rest } = event as Record<string, unknown>;
  const redacted = redactForLog(rest);
  return (sdkProcessingMetadata === undefined ? redacted : { ...redacted, sdkProcessingMetadata }) as T;
}

/** Sentry `beforeBreadcrumb`: message and data of a breadcrumb that is kept. */
export function redactBreadcrumb<T>(crumb: T): T {
  if (!crumb || typeof crumb !== "object") return crumb;
  return redactForLog(crumb);
}
