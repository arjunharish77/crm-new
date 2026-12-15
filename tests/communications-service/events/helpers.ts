import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { InboxInsertResult, InboxRow, InboxWriter } from "../../../apps/communications/src/events/inbox-writer";
import { createCertificateCache, type CertificateCache } from "../../../apps/communications/src/events/signing-certificate";
import type { SqsMessage, SqsPort } from "../../../apps/communications/src/events/sqs-intake";

// Shared helpers for the WP-8 event-intake tests. Every value is synthetic; no network, no AWS.

export const ACCOUNT = "433464105528";
export const REGION = "ap-south-1";
export const TOPIC_ARN = `arn:aws:sns:${REGION}:${ACCOUNT}:unnatify-ses-events`;
export const PINNED_HOST = "sns.ap-south-1.amazonaws.com";
export const CERT_URL = `https://${PINNED_HOST}/SimpleNotificationService-0000000000000000000000.pem`;
export const SETTINGS = Object.freeze({ topicArn: TOPIC_ARN, account: ACCOUNT, region: REGION, pinnedCertHost: PINNED_HOST });
export const VALIDATION_TEXT = "Successfully validated SNS topic for Amazon SES event publishing.";

export function loadFixture(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(process.cwd(), "tests/fixtures/communications", name), "utf8")) as Record<string, unknown>;
}

// --- A self-signed X.509 certificate built with a tiny DER encoder (Node cannot create certs). ---

function derLength(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag: number, content: Buffer) => Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
const seq = (...parts: Buffer[]) => tlv(0x30, Buffer.concat(parts));
const set = (...parts: Buffer[]) => tlv(0x31, Buffer.concat(parts));
function oid(text: string): Buffer {
  const arcs = text.split(".").map(Number);
  const out = [40 * arcs[0] + arcs[1]];
  for (const arc of arcs.slice(2)) {
    const chunk: number[] = [];
    let v = arc;
    do {
      chunk.unshift(v & 0x7f);
      v >>= 7;
    } while (v > 0);
    for (let i = 0; i < chunk.length - 1; i++) chunk[i] |= 0x80;
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
}
function utcTime(date: Date): Buffer {
  const p = (n: number) => String(n).padStart(2, "0");
  const text = `${p(date.getUTCFullYear() % 100)}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}Z`;
  return tlv(0x17, Buffer.from(text, "ascii"));
}

export type TestSigner = { pem: string; privateKey: KeyObject };

export function makeTestCertificate(options: { notBefore?: Date; notAfter?: Date; commonName?: string } = {}): TestSigner {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const algorithm = seq(oid("1.2.840.113549.1.1.11"), Buffer.from([0x05, 0x00]));
  const name = seq(set(seq(oid("2.5.4.3"), tlv(0x0c, Buffer.from(options.commonName ?? "sns.amazonaws.com")))));
  const notBefore = options.notBefore ?? new Date(Date.now() - 86_400_000);
  const notAfter = options.notAfter ?? new Date(Date.now() + 365 * 86_400_000);
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([0x02]))),
    tlv(0x02, Buffer.from([0x01, 0x23, 0x45, 0x67])),
    algorithm,
    name,
    seq(utcTime(notBefore), utcTime(notAfter)),
    name,
    publicKey.export({ type: "spki", format: "der" }),
  );
  const signature = sign("sha256", tbs, privateKey);
  const der = seq(tbs, algorithm, tlv(0x03, Buffer.concat([Buffer.from([0x00]), signature])));
  const body = der.toString("base64").replace(/(.{64})/g, "$1\n");
  return { pem: `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----\n`, privateKey };
}

// --- SNS signing, written from the AWS documentation independently of the code under test. ---

const NOTIFICATION_FIELDS = ["Message", "MessageId", "Subject", "Timestamp", "TopicArn", "Type"];
const SUBSCRIPTION_FIELDS = ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"];

export function canonical(envelope: Record<string, unknown>): string {
  const fields = envelope.Type === "Notification" ? NOTIFICATION_FIELDS : SUBSCRIPTION_FIELDS;
  let out = "";
  for (const field of fields) {
    const value = envelope[field];
    if (value === undefined || value === null) continue;
    out += `${field}\n${String(value)}\n`;
  }
  return out;
}

export function signEnvelope(envelope: Record<string, unknown>, signer: TestSigner): Record<string, unknown> {
  const version = envelope.SignatureVersion === "1" ? "sha1" : "sha256";
  const signature = sign(version, Buffer.from(canonical(envelope), "utf8"), signer.privateKey).toString("base64");
  return { ...envelope, Signature: signature };
}

let counter = 0;
export function snsMessageId(): string {
  counter += 1;
  return `00000000-0000-4000-8000-${String(counter).padStart(12, "0")}`;
}

export function notification(message: string, signer: TestSigner, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return signEnvelope(
    {
      Type: "Notification",
      MessageId: snsMessageId(),
      TopicArn: TOPIC_ARN,
      Message: message,
      Timestamp: "2026-12-13T10:00:05.000Z",
      SignatureVersion: "2",
      SigningCertURL: CERT_URL,
      UnsubscribeURL: `https://${PINNED_HOST}/?Action=Unsubscribe&SubscriptionArn=${TOPIC_ARN}:00000000-0000-4000-8000-000000000000`,
      ...overrides,
    },
    signer,
  );
}

export function subscriptionMessage(type: "SubscriptionConfirmation" | "UnsubscribeConfirmation", signer: TestSigner): Record<string, unknown> {
  return signEnvelope(
    {
      Type: type,
      MessageId: snsMessageId(),
      Token: "2336412f37fb687f5d51e6e2425c464de12884c0" + "a".repeat(40),
      TopicArn: TOPIC_ARN,
      Message: `You have chosen to subscribe to the topic ${TOPIC_ARN}.\nTo confirm the subscription, visit the SubscribeURL included in this message.`,
      SubscribeURL: `https://${PINNED_HOST}/?Action=ConfirmSubscription&TopicArn=${TOPIC_ARN}&Token=abc`,
      Timestamp: "2026-12-13T10:00:05.000Z",
      SignatureVersion: "2",
      SigningCertURL: CERT_URL,
    },
    signer,
  );
}

export function certificatesFor(signer: TestSigner) {
  const fetcher = vitestFn(async (url: string) => {
    void url;
    return signer.pem;
  });
  const cache: CertificateCache = createCertificateCache({ fetcher, pinnedHost: PINNED_HOST });
  return { fetcher, cache };
}

/** A minimal call-recording function (keeps helpers free of a vitest import). */
export function vitestFn<A extends unknown[], R>(impl: (...args: A) => R) {
  const calls: A[] = [];
  const fn = (...args: A): R => {
    calls.push(args);
    return impl(...args);
  };
  return Object.assign(fn, { calls });
}

// --- SES event JSON as published by a configuration set (synthetic). ---

export const RECIPIENT = "Person.One@Example.COM";
export const SUBJECT = "Reset your Unnatify password";

export function sesMail(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    timestamp: "2026-12-13T10:00:00.000Z",
    source: "Unnatify <notifications@notify.unnatify.com>",
    sourceArn: `arn:aws:ses:${REGION}:${ACCOUNT}:identity/notify.unnatify.com`,
    sendingAccountId: ACCOUNT,
    messageId: "0109018c1a2b3c4d-11111111-2222-3333-4444-555555555555-000000",
    destination: [RECIPIENT],
    headersTruncated: false,
    headers: [
      { name: "From", value: "Unnatify <notifications@notify.unnatify.com>" },
      { name: "To", value: RECIPIENT },
      { name: "Subject", value: SUBJECT },
    ],
    commonHeaders: { from: ["Unnatify <notifications@notify.unnatify.com>"], to: [RECIPIENT], messageId: "x", subject: SUBJECT },
    tags: {
      "ses:configuration-set": ["unnatify-prod-platform-system"],
      "ses:source-ip": ["203.0.113.10"],
      "ses:from-domain": ["notify.unnatify.com"],
      "ses:caller-identity": ["unnatify-prod-comm-send"],
      "ses:outgoing-ip": ["198.51.100.20"],
      crm_scope: ["P"],
      crm_intent: ["pmi_0123456789abcdef"],
      crm_attempt: ["att_0123456789abcdef"],
      crm_env: ["production"],
    },
    ...overrides,
  };
}

export function sesEvent(type: string, mailOverrides: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const mail = sesMail(mailOverrides);
  const list = (Array.isArray(mail.destination) ? mail.destination : []) as string[];
  const bodies: Record<string, Record<string, unknown>> = {
    Send: { send: {} },
    Delivery: {
      delivery: {
        timestamp: "2026-12-13T10:00:02.500Z",
        processingTimeMillis: 2500,
        recipients: mail.destination,
        smtpResponse: "250 2.0.0 OK <abc123@mx.example.com> person.one@example.com queued",
        reportingMTA: "a8-1.smtp-out.amazonses.com",
        remoteMtaIp: "192.0.2.25",
      },
    },
    Bounce: {
      bounce: {
        bounceType: "Permanent",
        bounceSubType: "General",
        bouncedRecipients: list.map(address => ({
          emailAddress: address,
          action: "failed",
          status: "5.1.1",
          diagnosticCode: `smtp; 550 5.1.1 <${address}>: Recipient address rejected, see https://mx.example.com/help?user=${address}`,
        })),
        timestamp: "2026-12-13T10:00:03.000Z",
        feedbackId: "0109018c-feedback-bounce-0001-000000",
        reportingMTA: "dsn; a8-1.smtp-out.amazonses.com",
      },
    },
    Complaint: {
      complaint: {
        complainedRecipients: list.map(address => ({ emailAddress: address })),
        timestamp: "2026-12-13T10:05:00.000Z",
        feedbackId: "0109018c-feedback-complaint-0001-000000",
        complaintSubType: null,
        userAgent: "ExampleMailbox/1.0",
        complaintFeedbackType: "abuse",
        arrivalDate: "2026-12-13T10:04:58.000Z",
      },
    },
    Reject: { reject: { reason: "Bad content" } },
    DeliveryDelay: {
      deliveryDelay: {
        timestamp: "2026-12-13T10:30:00.000Z",
        delayType: "TransientCommunicationFailure",
        expirationTime: "2026-12-14T10:00:00.000Z",
        delayedRecipients: list.map(address => ({
          emailAddress: address,
          status: "4.4.1",
          diagnosticCode: `smtp; 421 4.4.1 ${address} try again later`,
        })),
        reportingMTA: "a8-1.smtp-out.amazonses.com",
      },
    },
    "Rendering Failure": { failure: { errorMessage: `Attribute 'name' missing for ${RECIPIENT}`, templateName: "PasswordReset" } },
  };
  return { eventType: type, mail, ...(bodies[type] ?? {}), ...extra };
}

export const ALL_SES_TYPES = ["Send", "Delivery", "Bounce", "Complaint", "Reject", "DeliveryDelay", "Rendering Failure"] as const;

// --- In-memory SQS queue with redrive, and an inbox with both unique keys. ---

type Stored = { messageId: string; body: string; receives: number; inFlight: boolean; deleted: boolean; handle: string | null };

export class FakeSqs implements SqsPort {
  readonly log: string[];
  readonly stored: Stored[] = [];
  readonly dlq: Stored[] = [];
  readonly visibilityCalls: Array<{ handle: string; seconds: number }> = [];
  receiveCalls = 0;
  failReceives = 0;
  failDeletes = 0;
  maxReceiveCount = 5;
  emptyWaitMs = 5;

  constructor(log: string[] = []) {
    this.log = log;
  }

  enqueue(body: Record<string, unknown> | string): string {
    const messageId = `sqs-${this.stored.length + this.dlq.length + 1}`;
    this.stored.push({ messageId, body: typeof body === "string" ? body : JSON.stringify(body), receives: 0, inFlight: false, deleted: false, handle: null });
    return messageId;
  }

  /** Simulates the visibility timeout expiring for every undeleted message. */
  expireVisibility(): void {
    for (const item of this.stored) item.inFlight = false;
  }

  pending(): Stored[] {
    return this.stored.filter(item => !item.deleted);
  }

  async receive(input: { maxMessages: number; waitTimeSeconds: number; abortSignal?: AbortSignal }): Promise<readonly SqsMessage[]> {
    this.receiveCalls += 1;
    if (this.failReceives > 0) {
      this.failReceives -= 1;
      throw Object.assign(new Error("connect ECONNREFUSED"), { name: "NetworkingError" });
    }
    // Redrive: a message already received maxReceiveCount times moves to the DLQ.
    for (const item of [...this.stored]) {
      if (!item.deleted && !item.inFlight && item.receives >= this.maxReceiveCount) {
        this.stored.splice(this.stored.indexOf(item), 1);
        this.dlq.push(item);
      }
    }
    const ready = this.stored.filter(item => !item.deleted && !item.inFlight).slice(0, input.maxMessages);
    if (ready.length === 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, this.emptyWaitMs);
        input.abortSignal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(Object.assign(new Error("Request aborted"), { name: "AbortError" }));
        });
      });
      return [];
    }
    return ready.map(item => {
      item.receives += 1;
      item.inFlight = true;
      item.handle = `${item.messageId}#${item.receives}`;
      return { messageId: item.messageId, receiptHandle: item.handle, body: item.body, receiveCount: item.receives };
    });
  }

  async delete(receiptHandle: string): Promise<void> {
    if (this.failDeletes > 0) {
      this.failDeletes -= 1;
      throw new Error("delete failed");
    }
    const item = this.stored.find(entry => entry.handle === receiptHandle);
    if (!item) throw new Error("ReceiptHandleIsInvalid");
    item.deleted = true;
    this.log.push(`delete:${item.messageId}`);
  }

  async changeVisibility(receiptHandle: string, seconds: number): Promise<void> {
    this.visibilityCalls.push({ handle: receiptHandle, seconds });
  }
}

export class FakeInbox implements InboxWriter {
  readonly rows: InboxRow[] = [];
  readonly log: string[];
  calls = 0;
  failNext = 0;
  delayMs = 0;
  gate: Promise<void> | null = null;

  constructor(log: string[] = []) {
    this.log = log;
  }

  async insert(rows: readonly InboxRow[]): Promise<InboxInsertResult> {
    this.calls += 1;
    if (this.delayMs) await new Promise(resolve => setTimeout(resolve, this.delayMs));
    if (this.gate) await this.gate;
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw Object.assign(new Error("connection terminated unexpectedly"), { code: "57P01" });
    }
    // One transaction: insert ... on conflict do nothing on (source, transportKey) and
    // (source, eventFingerprint).
    const transport = new Set(this.rows.map(row => `${row.source}|${row.transportKey}`));
    const fingerprints = new Set(this.rows.map(row => `${row.source}|${row.eventFingerprint}`));
    const accepted: InboxRow[] = [];
    for (const row of rows) {
      const t = `${row.source}|${row.transportKey}`;
      const f = `${row.source}|${row.eventFingerprint}`;
      if (transport.has(t) || fingerprints.has(f)) continue;
      transport.add(t);
      fingerprints.add(f);
      accepted.push(row);
    }
    this.rows.push(...accepted);
    this.log.push(`insert:${rows.length}`);
    return { inserted: accepted.length, duplicates: rows.length - accepted.length };
  }
}
