import type { Readable } from "node:stream";
import nodemailer, { type Transporter } from "nodemailer";
import { assertSafeSmtpDestination } from "@/lib/server/outbound-request-guard";
import { UnclearSendError } from "@/lib/server/unclear-send";

// Workspace SMTP connectors. nodemailer does STARTTLS (required on 25/587/2525, implicit TLS on
// 465), dot stuffing, MIME and header encoding (Hindi/Tamil subjects), and adds Date and
// Message-ID. Connections are pooled per connector and rebuilt when the connector is edited
// (cache key = id + updatedAt) or after TRANSPORT_TTL_MS, so a changed DNS answer is checked again.

export class PermanentSendError extends Error {
  readonly permanent = true as const;
  constructor(message: string) {
    super(message);
    this.name = "PermanentSendError";
  }
}

export function isPermanentSendError(error: unknown): boolean {
  return !!error && typeof error === "object" && (error as { permanent?: unknown }).permanent === true;
}

const EMAIL_PATTERN = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

// A plain addr-spec only (no display name, no quoted local part, no comments): what a CRM record
// holds. Anything else -- CR/LF included -- is refused before a connection is opened.
export function isStrictEmailAddress(value: string): boolean {
  if (typeof value !== "string" || value.length > 254) return false;
  const at = value.lastIndexOf("@");
  if (at < 1 || at > 64) return false;
  const local = value.slice(0, at);
  if (local.startsWith(".") || local.endsWith(".") || local.includes("..")) return false;
  return EMAIL_PATTERN.test(value);
}

// Subject and display names come from templates filled with lead data (public forms). nodemailer
// encodes header values, but a line break in them is never wanted: flatten it.
export function headerSafe(value: string): string {
  return String(value ?? "").replace(/[\r\n\0]+/g, " ").trim();
}

type SmtpProvider = { id: string; updatedAt?: unknown; config?: Record<string, any>; secretConfig?: Record<string, any> };
type SmtpSender = { name?: string | null; address?: string | null } | null;
type SmtpMessage = { id: string; recipient: string; subject?: string | null; body: string; headers?: Record<string, string> };

const TRANSPORT_TTL_MS = 10 * 60_000;
const RECONNECT_CODES = new Set(["ECONNECTION", "ETLS", "ESOCKET", "EAUTH", "ETIMEDOUT", "EREQUIRETLS", "EDNS", "EPROTOCOL"]);
const transports = new Map<string, { key: string; transporter: Transporter; createdAt: number }>();

function cacheKey(provider: SmtpProvider) {
  const stamp = provider.updatedAt ? new Date(provider.updatedAt as string).getTime() : 0;
  return `${provider.id}:${Number.isFinite(stamp) ? stamp : 0}`;
}

export function closeSmtpTransport(providerId: string) {
  const entry = transports.get(providerId);
  if (!entry) return;
  transports.delete(providerId);
  try {
    entry.transporter.close();
  } catch {
    // already closed
  }
}

export function resetSmtpTransportsForTests() {
  for (const providerId of [...transports.keys()]) closeSmtpTransport(providerId);
}

async function getTransport(provider: SmtpProvider): Promise<Transporter> {
  const key = cacheKey(provider);
  const cached = transports.get(provider.id);
  if (cached && cached.key === key && Date.now() - cached.createdAt < TRANSPORT_TTL_MS) return cached.transporter;
  if (cached) closeSmtpTransport(provider.id);

  const host = String(provider.config?.host ?? "").trim();
  if (!host) throw new PermanentSendError("SMTP_HOST_REQUIRED");
  const port = Number(provider.config?.port ?? 587);
  let destination: { address: string; servername: string };
  try {
    // Checked right before connecting, and the connection goes to the address that was checked.
    destination = await assertSafeSmtpDestination(host, port);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "not allowed";
    // A lookup failure can be temporary; a wrong port or an internal address is not.
    if (/could not be resolved/i.test(reason)) throw new Error(`SMTP_HOST_UNRESOLVED: ${reason}`);
    throw new PermanentSendError(`SMTP_DESTINATION_NOT_ALLOWED: ${reason}`);
  }
  const secure = provider.config?.secure === true || port === 465;
  const username = provider.secretConfig?.username ? String(provider.secretConfig.username) : "";
  const password = provider.secretConfig?.password ? String(provider.secretConfig.password) : "";
  const heloDomain = headerSafe(String(provider.config?.heloDomain ?? ""));

  const transporter = nodemailer.createTransport({
    pool: true,
    maxConnections: 2,
    maxMessages: 100,
    host: destination.address,
    port,
    secure,
    // Without implicit TLS, STARTTLS is mandatory: the password must never cross the network in clear.
    requireTLS: !secure,
    servername: destination.servername,
    tls: { minVersion: "TLSv1.2" },
    ...(heloDomain ? { name: heloDomain } : {}),
    auth: username ? { user: username, pass: password } : undefined,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
    dnsTimeout: 5_000,
    // Only our own text goes into the message: no file or URL is ever read.
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  // Each try of an email reads it from a stream of its own, and only after the server's "go on": sendSmtpEmail looks at them.
  transporter.use("stream", (mail, done) => {
    const { onStream } = mail.data as unknown as { onStream?: (stream: Readable) => void };
    const open = mail.message.createReadStream.bind(mail.message);
    if (onStream) mail.message.createReadStream = (options) => { const stream = open(options); onStream(stream); return stream; };
    done();
  });
  transports.set(provider.id, { key, transporter, createdAt: Date.now() });
  return transporter;
}

// 5xx (except 503 "bad sequence") is a permanent refusal: the outbox marks the message FAILED at
// once instead of retrying it 5 times. 4xx and connection problems are retried.
export function mapSmtpError(error: unknown): Error {
  if (isPermanentSendError(error)) return error as Error;
  const e = (error ?? {}) as { responseCode?: number; code?: string; message?: string };
  const responseCode = Number(e.responseCode);
  const detail = headerSafe(String(e.message ?? "")).slice(0, 200);
  if (Number.isFinite(responseCode) && responseCode >= 500 && responseCode < 600 && responseCode !== 503) {
    return new PermanentSendError(`SMTP_REJECTED_${responseCode}: ${detail}`);
  }
  if (Number.isFinite(responseCode) && responseCode >= 400) return new Error(`SMTP_TEMPORARY_${responseCode}: ${detail}`);
  return new Error(`SMTP_${e.code || "SEND_FAILED"}: ${detail}`);
}

export async function sendSmtpEmail(provider: SmtpProvider, sender: SmtpSender, message: SmtpMessage): Promise<{ messageId: string | null }> {
  const recipient = String(message.recipient ?? "").trim();
  if (!isStrictEmailAddress(recipient)) throw new PermanentSendError("INVALID_RECIPIENT");
  const fromAddress = String(sender?.address || provider.config?.fromAddress || "").trim();
  if (!fromAddress) throw new PermanentSendError("SMTP_FROM_REQUIRED");
  if (!isStrictEmailAddress(fromAddress)) throw new PermanentSendError("SMTP_FROM_INVALID");
  const fromName = sender?.name ? headerSafe(String(sender.name)) : "";

  const transporter = await getTransport(provider);
  const streams: Readable[] = [];
  const watch = { onStream: (stream: Readable) => { streams.push(stream); } };
  try {
    const info = await transporter.sendMail({
      ...watch,
      from: fromName ? { name: fromName, address: fromAddress } : fromAddress,
      to: recipient,
      subject: headerSafe(String(message.subject ?? "")),
      text: String(message.body ?? ""),
      headers: message.headers,
    });
    return { messageId: info?.messageId ? String(info.messageId) : null };
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (code && RECONNECT_CODES.has(code)) closeSmtpTransport(provider.id);
    // The server's own answer (4xx, 5xx) says it took nothing. Without one, an email whose words were on their way may have gone out.
    if (streams.some((stream) => stream.readableDidRead) && !(Number((error as { responseCode?: number })?.responseCode) >= 400)) throw new UnclearSendError("SMTP_UNCONFIRMED: the connection ended before the mail server said whether it took the email");
    throw mapSmtpError(error);
  }
}
