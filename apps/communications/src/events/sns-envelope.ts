import { createVerify } from "node:crypto";
import { checkSigningCertUrl, CertificateError, type CertificateCache } from "./signing-certificate";

// SNS envelope parsing and authentication (p1-3 Task P1-3.3). Raw message delivery is OFF on the
// subscription, so every SQS body is the SNS JSON envelope. Order, before anything else looks at
// `Message`:
//   1. the body is a JSON object of bounded size with the fields its `Type` requires;
//   2. `TopicArn` equals the configured topic exactly (this fixes account and region too);
//   3. `SigningCertURL` is on the pinned host (no network yet);
//   4. the signature verifies (SignatureVersion 1 = SHA1withRSA, 2 = SHA256withRSA) over the SNS
//      canonical string, with the certificate fetched from that pinned URL (cached).
// Every failure returns a stable code; nothing from the body is echoed. The caller never deletes
// a message that failed here (it is retried, then redriven to the DLQ).

export const SNS_TYPES = ["Notification", "SubscriptionConfirmation", "UnsubscribeConfirmation"] as const;
export type SnsType = (typeof SNS_TYPES)[number];

/** SQS allows 256 KiB bodies; anything larger cannot be a genuine SNS delivery. */
export const MAX_SNS_BODY_CHARS = 300 * 1024;

export type SnsEnvelope = Readonly<{
  type: SnsType;
  messageId: string;
  topicArn: string;
  /** The raw `Message` string exactly as signed. */
  message: string;
  subject: string | null;
  timestamp: string;
  signatureVersion: "1" | "2";
  signature: string;
  signingCertUrl: string;
  /** Present for (Un)SubscriptionConfirmation only; used for the canonical string, never fetched. */
  token: string | null;
  subscribeUrl: string | null;
}>;

export type EnvelopeCode =
  | "SNS_BODY_TOO_LARGE"
  | "SNS_BODY_NOT_JSON"
  | "SNS_ENVELOPE_INVALID"
  | "SNS_TYPE_UNKNOWN"
  | "SNS_TOPIC_MISMATCH"
  | "SNS_SIGNATURE_VERSION_UNSUPPORTED"
  | "SNS_CERT_URL_REJECTED"
  | "SNS_CERT_UNAVAILABLE"
  | "SNS_CERT_INVALID"
  | "SNS_SIGNATURE_INVALID";

export type EnvelopeResult = Readonly<{ ok: true; envelope: SnsEnvelope }> | Readonly<{ ok: false; code: EnvelopeCode; snsMessageId: string | null }>;

export type EnvelopeExpectations = Readonly<{
  topicArn: string;
  pinnedCertHost: string;
  /** Default ["1", "2"]. Narrow to ["2"] once the topic's SignatureVersion attribute is 2. */
  acceptedSignatureVersions?: readonly ("1" | "2")[];
}>;

const MESSAGE_ID = /^[A-Za-z0-9-]{1,100}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function str(value: unknown, max: number): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
}

function fail(code: EnvelopeCode, snsMessageId: string | null = null): EnvelopeResult {
  return Object.freeze({ ok: false, code, snsMessageId });
}

/** Steps 1–3: structure, topic and certificate URL. Pure; no network. */
export function parseSnsEnvelope(body: string, expected: EnvelopeExpectations): EnvelopeResult {
  if (typeof body !== "string" || body.length > MAX_SNS_BODY_CHARS) return fail("SNS_BODY_TOO_LARGE");
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return fail("SNS_BODY_NOT_JSON");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fail("SNS_ENVELOPE_INVALID");
  const o = raw as Record<string, unknown>;
  const messageIdText = str(o.MessageId, 100);
  const messageId = messageIdText && MESSAGE_ID.test(messageIdText) ? messageIdText : null;
  if (typeof o.Type !== "string") return fail("SNS_ENVELOPE_INVALID", messageId);
  if (!(SNS_TYPES as readonly string[]).includes(o.Type)) return fail("SNS_TYPE_UNKNOWN", messageId);
  const type = o.Type as SnsType;

  const topicArn = str(o.TopicArn, 256);
  // `Message` may legitimately be any non-empty string; its size is bounded by the body cap.
  const message = typeof o.Message === "string" && o.Message.length > 0 ? o.Message : null;
  const timestamp = str(o.Timestamp, 64);
  const signature = str(o.Signature, 4096);
  const signingCertUrl = str(o.SigningCertURL, 512);
  if (!messageId || !topicArn || message === null || !timestamp || !signature || !signingCertUrl) {
    return fail("SNS_ENVELOPE_INVALID", messageId);
  }
  if (!Number.isFinite(Date.parse(timestamp)) || !BASE64.test(signature)) return fail("SNS_ENVELOPE_INVALID", messageId);
  let subject: string | null = null;
  if (o.Subject !== undefined && o.Subject !== null) {
    if (typeof o.Subject !== "string" || o.Subject.length > 256) return fail("SNS_ENVELOPE_INVALID", messageId);
    subject = o.Subject;
  }
  let token: string | null = null;
  let subscribeUrl: string | null = null;
  if (type !== "Notification") {
    token = str(o.Token, 2048);
    subscribeUrl = str(o.SubscribeURL, 2048);
    if (!token || !subscribeUrl) return fail("SNS_ENVELOPE_INVALID", messageId);
  }

  if (topicArn !== expected.topicArn) return fail("SNS_TOPIC_MISMATCH", messageId);

  const accepted = expected.acceptedSignatureVersions ?? ["1", "2"];
  if (o.SignatureVersion !== "1" && o.SignatureVersion !== "2") return fail("SNS_SIGNATURE_VERSION_UNSUPPORTED", messageId);
  if (!accepted.includes(o.SignatureVersion)) return fail("SNS_SIGNATURE_VERSION_UNSUPPORTED", messageId);

  const cert = checkSigningCertUrl(signingCertUrl, expected.pinnedCertHost);
  if (!cert.ok) return fail("SNS_CERT_URL_REJECTED", messageId);

  return Object.freeze({
    ok: true,
    envelope: Object.freeze({
      type,
      messageId,
      topicArn,
      message,
      subject,
      timestamp,
      signatureVersion: o.SignatureVersion,
      signature,
      signingCertUrl: cert.url,
      token,
      subscribeUrl,
    }),
  });
}

/**
 * The SNS canonical string: "Name\nvalue\n" for each signed field in this fixed (byte) order.
 * Notification: Message, MessageId, Subject (only when present), Timestamp, TopicArn, Type.
 * (Un)SubscriptionConfirmation: Message, MessageId, SubscribeURL, Timestamp, Token, TopicArn, Type.
 */
export function snsCanonicalString(envelope: SnsEnvelope): string {
  const pairs: Array<[string, string]> =
    envelope.type === "Notification"
      ? [
          ["Message", envelope.message],
          ["MessageId", envelope.messageId],
          ...(envelope.subject !== null ? ([["Subject", envelope.subject]] as Array<[string, string]>) : []),
          ["Timestamp", envelope.timestamp],
          ["TopicArn", envelope.topicArn],
          ["Type", envelope.type],
        ]
      : [
          ["Message", envelope.message],
          ["MessageId", envelope.messageId],
          ["SubscribeURL", envelope.subscribeUrl ?? ""],
          ["Timestamp", envelope.timestamp],
          ["Token", envelope.token ?? ""],
          ["TopicArn", envelope.topicArn],
          ["Type", envelope.type],
        ];
  return pairs.map(([name, value]) => `${name}\n${value}\n`).join("");
}

export function snsSignatureAlgorithm(version: "1" | "2"): "RSA-SHA1" | "RSA-SHA256" {
  return version === "1" ? "RSA-SHA1" : "RSA-SHA256";
}

/** Step 4: signature verification with a certificate from the cache (the only network use). */
export async function verifySnsSignature(envelope: SnsEnvelope, certificates: CertificateCache): Promise<EnvelopeResult> {
  let pem: string;
  try {
    const cert = await certificates.get(envelope.signingCertUrl);
    pem = cert.toString();
  } catch (error) {
    if (error instanceof CertificateError) return fail(error.code, envelope.messageId);
    return fail("SNS_CERT_UNAVAILABLE", envelope.messageId);
  }
  let valid = false;
  try {
    const verifier = createVerify(snsSignatureAlgorithm(envelope.signatureVersion));
    verifier.update(snsCanonicalString(envelope), "utf8");
    verifier.end();
    valid = verifier.verify(pem, envelope.signature, "base64");
  } catch {
    valid = false;
  }
  return valid ? Object.freeze({ ok: true, envelope }) : fail("SNS_SIGNATURE_INVALID", envelope.messageId);
}

/** Steps 1–4 together. */
export async function authenticateSnsBody(body: string, expected: EnvelopeExpectations, certificates: CertificateCache): Promise<EnvelopeResult> {
  const parsed = parseSnsEnvelope(body, expected);
  if (!parsed.ok) return parsed;
  return verifySnsSignature(parsed.envelope, certificates);
}
