import type { LogLevel } from "./config";

// Structured JSON-line logs with redaction before anything is written (p1-1 Task P1-1.2; G5 §3.6
// rule 2). The service may not import the CRM's redactor (import boundary), so this is its own,
// with the same credential rules plus message-content rules for a mail service:
// - keys matching the G5 credential denylist, or with a word naming message content or a
//   recipient (body, html, text, link, subject, recipient, email, to, cc, bcc), become "[redacted]";
// - string values: AWS key ids, Bearer/Basic credentials and v1:/v2: ciphertexts are masked; URLs
//   with a query string or user info become "[redacted-url]"; e-mail addresses "[redacted-email]";
// - an Error keeps its name and code; its message is dropped when it contained an e-mail address
//   or a URL, and its stack keeps only the "at ..." frames.

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
export const REDACTED = "[redacted]";
const CREDENTIAL_KEY = /secret|token|password|passwd|authorization|api[-_]?key|credential|signature|cookie|__enc|private[-_]?key/i;
const CONTENT_WORDS = new Set(["body", "html", "text", "link", "links", "subject", "recipient", "recipients", "email", "emails", "to", "cc", "bcc", "content", "payload"]);
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const URL_WITH_SECRETS = /\b[a-z][a-z0-9+.-]*:\/\/(?:[^\s/@]*@[^\s]*|[^\s?#]*\?[^\s]*)/gi;
const VALUE_PATTERNS: Array<[RegExp, string]> = [
  [/(^|[^A-Za-z0-9])v2:[A-Za-z0-9._-]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]*/g, `$1${REDACTED}`],
  [/(^|[^A-Za-z0-9])v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]*/g, `$1${REDACTED}`],
  [/(^|[^A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/g, `$1${REDACTED}`],
  [/(^|[^A-Za-z0-9])(?:[Bb]earer|BEARER)\s+[A-Za-z0-9\-._~+/]{4,}=*/g, `$1${REDACTED}`],
  [/(^|[^A-Za-z0-9])(?:Basic|BASIC)\s+[A-Za-z0-9+/]{8,}={0,2}/g, `$1${REDACTED}`],
];
const MAX_DEPTH = 8;
const MAX_STRING = 4_000;

function keyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function isRedactedLogKey(key: string): boolean {
  return CREDENTIAL_KEY.test(key) || keyWords(key).some(word => CONTENT_WORDS.has(word));
}

export function redactLogText(value: string): string {
  let text = value.replace(URL_WITH_SECRETS, "[redacted-url]").replace(EMAIL, "[redacted-email]");
  for (const [pattern, replacement] of VALUE_PATTERNS) text = text.replace(pattern, replacement);
  return text.length > MAX_STRING ? `${text.slice(0, MAX_STRING)}…[truncated]` : text;
}

function redactError(error: Error): Record<string, unknown> {
  const out: Record<string, unknown> = { name: error.name };
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" || typeof code === "number") out.code = code;
  const message = String(error.message ?? "");
  EMAIL.lastIndex = 0;
  URL_WITH_SECRETS.lastIndex = 0;
  out.message = EMAIL.test(message) || URL_WITH_SECRETS.test(message) ? "[message withheld]" : redactLogText(message);
  EMAIL.lastIndex = 0;
  URL_WITH_SECRETS.lastIndex = 0;
  if (typeof error.stack === "string") {
    out.stack = error.stack
      .split("\n")
      .filter(line => /^\s+at\s/.test(line))
      .slice(0, 15)
      .map(line => redactLogText(line.trim()));
  }
  return out;
}

export function redactLogValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") return redactLogText(value);
  if (value === null || typeof value !== "object") return typeof value === "bigint" ? value.toString() : value;
  if (value instanceof Date) return value.toISOString();
  if (seen.has(value)) return "[circular]";
  if (depth >= MAX_DEPTH) return "[truncated]";
  seen.add(value);
  try {
    if (value instanceof Error) return redactError(value);
    if (Array.isArray(value)) return value.slice(0, 100).map(item => redactLogValue(item, depth + 1, seen));
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = isRedactedLogKey(key) ? REDACTED : redactLogValue(item, depth + 1, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export type Logger = {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
};

export function createLogger(options: {
  level?: LogLevel;
  base?: Record<string, unknown>;
  write?: (line: string) => void;
  now?: () => Date;
}): Logger {
  const threshold = ORDER[options.level ?? "info"];
  const write = options.write ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const now = options.now ?? (() => new Date());
  const base = options.base ?? {};
  const emit = (level: LogLevel, msg: string, fields: Record<string, unknown> = {}) => {
    if (ORDER[level] < threshold) return;
    let line: string;
    try {
      const redacted = redactLogValue({ ...base, ...fields }) as Record<string, unknown>;
      line = JSON.stringify({ ts: now().toISOString(), level, msg: redactLogText(msg), ...redacted });
    } catch {
      line = JSON.stringify({ ts: now().toISOString(), level, msg: "log_serialization_failed" });
    }
    write(line);
  };
  return {
    debug: (msg, fields) => emit("debug", msg, fields),
    info: (msg, fields) => emit("info", msg, fields),
    warn: (msg, fields) => emit("warn", msg, fields),
    error: (msg, fields) => emit("error", msg, fields),
  };
}
