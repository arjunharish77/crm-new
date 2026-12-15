import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createSqsIntake, type IntakeDiagnostic, type PollInfo } from "../../../apps/communications/src/events/sqs-intake";
import {
  CERT_URL,
  RECIPIENT,
  SETTINGS,
  SUBJECT,
  FakeInbox,
  FakeSqs,
  certificatesFor,
  loadFixture,
  makeTestCertificate,
  notification,
  sesEvent,
  signEnvelope,
  subscriptionMessage,
  type TestSigner,
} from "./helpers";
import { silentLog } from "../helpers";

// WP-8 / P1-3.3: the SQS intake loop against an in-memory queue and inbox.

let signer: TestSigner;
beforeAll(() => {
  signer = makeTestCertificate();
});
afterEach(() => vi.restoreAllMocks());

function setup(options: Parameters<typeof createSqsIntake>[0]["options"] = {}) {
  const order: string[] = [];
  const sqs = new FakeSqs(order);
  const inbox = new FakeInbox(order);
  const { cache, fetcher } = certificatesFor(signer);
  const { log, lines } = silentLog();
  const diagnostics: IntakeDiagnostic[] = [];
  const polls: PollInfo[] = [];
  const tracked: Array<Promise<unknown>> = [];
  const intake = createSqsIntake({
    sqs,
    inbox,
    certificates: cache,
    settings: SETTINGS,
    log,
    diagnostics: d => void diagnostics.push(d),
    onPoll: info => void polls.push(info),
    track: work => (tracked.push(work), work),
    options: { errorBackoffMinMs: 1, errorBackoffMaxMs: 5, ...options },
  });
  return { order, sqs, inbox, fetcher, lines, diagnostics, polls, tracked, intake };
}

const event = (type = "Delivery", mail: Record<string, unknown> = {}) => notification(JSON.stringify(sesEvent(type, mail)), signer);

describe("SQS intake: business events", () => {
  it("inserts, then deletes; one row per recipient", async () => {
    const t = setup();
    t.sqs.enqueue(event("Delivery"));
    const info = await t.intake.pollOnce();
    expect(info).toMatchObject({ ok: true, received: 1, deleted: 1, retained: 0 });
    expect(t.order).toEqual(["insert:1", "delete:sqs-1"]);
    expect(t.inbox.rows).toHaveLength(1);
    expect(t.sqs.pending()).toHaveLength(0);
    expect(t.tracked).toHaveLength(1);
  });

  it("does not delete before the insert has resolved (committed)", async () => {
    const t = setup();
    let release!: () => void;
    t.inbox.gate = new Promise<void>(resolve => (release = resolve));
    t.sqs.enqueue(event("Send"));
    const polling = t.intake.pollOnce();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(t.inbox.calls).toBe(1);
    expect(t.order).toEqual([]);
    expect(t.sqs.pending()).toHaveLength(1);
    release();
    await polling;
    expect(t.order).toEqual(["insert:1", "delete:sqs-1"]);
  });

  it("insert failure -> not deleted; the redelivery is inserted and deleted", async () => {
    const t = setup();
    t.inbox.failNext = 1;
    t.sqs.enqueue(event("Bounce"));
    expect(await t.intake.pollOnce()).toMatchObject({ received: 1, deleted: 0, retained: 1 });
    expect(t.sqs.pending()).toHaveLength(1);
    expect(t.inbox.rows).toHaveLength(0);
    expect(t.lines.some(line => line.includes('"stage":"insert"') && line.includes("INBOX_INSERT_FAILED"))).toBe(true);

    t.sqs.expireVisibility();
    expect(await t.intake.pollOnce()).toMatchObject({ received: 1, deleted: 1 });
    expect(t.inbox.rows).toHaveLength(1);
    expect(t.sqs.pending()).toHaveLength(0);
  });

  it("the same SNS message delivered twice -> one set of rows, both SQS copies deleted", async () => {
    const t = setup();
    const body = event("Bounce", { destination: ["a@one.example", "b@two.example"] });
    t.sqs.enqueue(body);
    t.sqs.enqueue(body);
    expect(await t.intake.pollOnce()).toMatchObject({ received: 2, deleted: 2 });
    expect(t.inbox.rows).toHaveLength(2);
    expect(t.sqs.pending()).toHaveLength(0);
  });

  it("the same SES event re-published under a new SNS MessageId -> deduped by fingerprint", async () => {
    const t = setup();
    const message = JSON.stringify(sesEvent("Complaint"));
    t.sqs.enqueue(notification(message, signer));
    await t.intake.pollOnce();
    t.sqs.enqueue(notification(message, signer));
    const second = await t.intake.processMessage({ messageId: "manual", receiptHandle: "none", body: t.sqs.stored[1].body, receiveCount: 1 });
    expect(second).toMatchObject({ action: "deleted", reason: "inserted", inserted: 0, duplicates: 1 });
    expect(t.inbox.rows).toHaveLength(1);
  });

  it("out-of-order events are all recorded (projection orders them by occurredAt)", async () => {
    const t = setup();
    t.sqs.enqueue(event("Delivery"));
    t.sqs.enqueue(event("Send"));
    t.sqs.enqueue(event("DeliveryDelay"));
    await t.intake.pollOnce();
    expect(t.inbox.rows.map(row => row.eventType).sort()).toEqual(["DELIVERY", "DELIVERY_DELAY", "SEND"]);
  });

  it("a 25-recipient bounce becomes 25 rows in one insert", async () => {
    const t = setup();
    t.sqs.enqueue(event("Bounce", { destination: Array.from({ length: 25 }, (_, i) => `r${i}@example.com`) }));
    await t.intake.pollOnce();
    expect(t.inbox.calls).toBe(1);
    expect(t.inbox.rows).toHaveLength(25);
    expect(t.order).toEqual(["insert:25", "delete:sqs-1"]);
  });

  it("a failed delete after a committed insert is harmless: the redelivery is a duplicate and is deleted", async () => {
    const t = setup();
    t.sqs.failDeletes = 1;
    t.sqs.enqueue(event("Delivery"));
    const first = await t.intake.processMessage((await t.sqs.receive({ maxMessages: 1, waitTimeSeconds: 0 }))[0]);
    expect(first).toMatchObject({ action: "deleted", deleteFailed: true, inserted: 1 });
    t.sqs.expireVisibility();
    await t.intake.pollOnce();
    expect(t.inbox.rows).toHaveLength(1);
    expect(t.sqs.pending()).toHaveLength(0);
  });

  it("logs no address, subject or message body", async () => {
    const t = setup();
    t.sqs.enqueue(event("Bounce"));
    t.sqs.enqueue(notification("free text with someone@example.com in it", signer));
    t.sqs.enqueue(notification(JSON.stringify(sesEvent("Bounce", { sendingAccountId: "111122223333" })), signer));
    await t.intake.pollOnce();
    const text = t.lines.join("\n");
    expect(text).not.toMatch(/@/);
    expect(text).not.toContain(SUBJECT);
    expect(text.toLowerCase()).not.toContain(RECIPIENT.toLowerCase());
    expect(text).not.toContain("free text");
    expect(text).toContain("SES_EVENT_ACCOUNT_MISMATCH");
  });
});

describe("SQS intake: notifications that are not events", () => {
  it("deletes the SES validation notification after a sanitised diagnostic, with no inbox row", async () => {
    const t = setup();
    t.sqs.enqueue(signEnvelope(loadFixture("sns-ses-topic-validation-notification.json"), signer));
    expect(await t.intake.pollOnce()).toMatchObject({ received: 1, deleted: 1 });
    expect(t.inbox.calls).toBe(0);
    expect(t.sqs.pending()).toHaveLength(0);
    expect(t.diagnostics).toHaveLength(1);
    expect(t.diagnostics[0]).toMatchObject({
      kind: "infrastructure_notice",
      notice: "SES_EVENT_DESTINATION_VALIDATED",
      snsType: "Notification",
      topicArn: SETTINGS.topicArn,
      snsMessageId: "8f0c3b2e-5d1a-4c7e-9a40-2b6d1e9f7a11",
      sqsMessageId: "sqs-1",
    });
    expect(JSON.stringify(t.diagnostics)).not.toContain("Successfully validated");
    expect(t.lines.some(line => line.includes("sqs_message_retained"))).toBe(false);
  });

  it("deletes (Un)SubscriptionConfirmation without visiting SubscribeURL or any URL but the certificate", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network forbidden in tests"));
    const t = setup();
    t.sqs.enqueue(subscriptionMessage("SubscriptionConfirmation", signer));
    t.sqs.enqueue(subscriptionMessage("UnsubscribeConfirmation", signer));
    expect(await t.intake.pollOnce()).toMatchObject({ received: 2, deleted: 2 });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(t.fetcher.calls.every(([url]) => url === CERT_URL)).toBe(true);
    expect(t.diagnostics.map(d => [d.kind, d.snsType])).toEqual([
      ["subscription_message", "SubscriptionConfirmation"],
      ["subscription_message", "UnsubscribeConfirmation"],
    ]);
    expect(JSON.stringify(t.diagnostics)).not.toMatch(/Token|ConfirmSubscription|https:/);
    expect(t.inbox.calls).toBe(0);
  });

  it("keeps the message when recording the diagnostic fails", async () => {
    const order: string[] = [];
    const sqs = new FakeSqs(order);
    const { cache } = certificatesFor(signer);
    const intake = createSqsIntake({
      sqs,
      inbox: new FakeInbox(order),
      certificates: cache,
      settings: SETTINGS,
      log: silentLog().log,
      diagnostics: () => {
        throw new Error("db down");
      },
    });
    sqs.enqueue(signEnvelope(loadFixture("sns-ses-topic-validation-notification.json"), signer));
    expect(await intake.pollOnce()).toMatchObject({ deleted: 0, retained: 1 });
    expect(sqs.pending()).toHaveLength(1);
  });

  it("the default diagnostic sink logs type, topic and ids only", async () => {
    const sqs = new FakeSqs();
    const { cache } = certificatesFor(signer);
    const { log, lines } = silentLog();
    const intake = createSqsIntake({ sqs, inbox: new FakeInbox(), certificates: cache, settings: SETTINGS, log });
    sqs.enqueue(signEnvelope(loadFixture("sns-ses-topic-validation-notification.json"), signer));
    await intake.pollOnce();
    const line = lines.find(entry => entry.includes("sns_notice_acknowledged"));
    expect(line).toBeDefined();
    expect(line).toContain("SES_EVENT_DESTINATION_VALIDATED");
    expect(line).not.toContain("Successfully validated");
  });
});

describe("SQS intake: invalid and poison messages are never deleted", () => {
  it("bad signature, wrong topic, foreign certificate host, non-JSON body, unknown text, malformed SES JSON, unknown event type", async () => {
    const t = setup();
    const other = makeTestCertificate();
    const bodies: Array<[Record<string, unknown> | string, string]> = [
      [notification(JSON.stringify(sesEvent("Delivery")), other), "SNS_SIGNATURE_INVALID"],
      [notification("{}", signer, { TopicArn: "arn:aws:sns:ap-south-1:433464105528:someone-else" }), "SNS_TOPIC_MISMATCH"],
      [notification("{}", signer, { SigningCertURL: "https://evil.example.com/SimpleNotificationService-1.pem" }), "SNS_CERT_URL_REJECTED"],
      ["this is not json", "SNS_BODY_NOT_JSON"],
      [notification("Some other AWS notice we do not know.", signer), "SNS_MESSAGE_NOT_JSON"],
      [notification('{"eventType":"Delivery","mail":{"messageId":"x","timestamp":"2026-12-13T10:00:00Z"}}', signer), "SES_EVENT_SCHEMA_INVALID"],
      [notification(JSON.stringify(sesEvent("Open")), signer), "SES_EVENT_TYPE_UNKNOWN"],
    ];
    for (const [body] of bodies) t.sqs.enqueue(body);
    expect(await t.intake.pollOnce()).toMatchObject({ received: bodies.length, deleted: 0, retained: bodies.length });
    expect(t.sqs.pending()).toHaveLength(bodies.length);
    expect(t.inbox.calls).toBe(0);
    for (const [, code] of bodies) expect(t.lines.some(line => line.includes(code)), code).toBe(true);
  });

  it("a poison message is retried until SQS redrives it to the DLQ, never deleted", async () => {
    const t = setup();
    t.sqs.enqueue("{{{ poison");
    for (let i = 0; i < 5; i++) {
      await t.intake.pollOnce();
      t.sqs.expireVisibility();
    }
    await t.intake.pollOnce();
    expect(t.order.filter(entry => entry.startsWith("delete"))).toEqual([]);
    expect(t.sqs.dlq.map(item => [item.messageId, item.receives])).toEqual([["sqs-1", 5]]);
    expect(t.lines.some(line => line.includes('"receiveCount":5'))).toBe(true);
  });

  it("the loop keeps running after malformed input and processes the next valid message", async () => {
    const t = setup();
    t.sqs.enqueue("garbage");
    t.sqs.enqueue(notification("not an event", signer));
    t.sqs.enqueue(event("Delivery"));
    const done = t.intake.start();
    await vi.waitFor(() => expect(t.inbox.rows).toHaveLength(1));
    t.sqs.enqueue(event("Send"));
    await vi.waitFor(() => expect(t.inbox.rows).toHaveLength(2));
    expect(t.intake.isRunning()).toBe(true);
    t.intake.stop();
    await done;
    expect(t.intake.isRunning()).toBe(false);
    expect(t.sqs.pending().map(item => item.messageId)).toEqual(["sqs-1", "sqs-2"]);
  });

  it("an unexpected internal error is caught and the message retained", async () => {
    const t = setup();
    t.inbox.insert = () => {
      throw new TypeError("synchronous bug");
    };
    t.sqs.enqueue(event("Send"));
    expect(await t.intake.pollOnce()).toMatchObject({ deleted: 0, retained: 1 });
  });
});

describe("SQS intake: visibility, heartbeat, errors and shutdown", () => {
  it("extends visibility for a message still processing, not for a fast one", async () => {
    const t = setup({ extendAfterMs: 20, visibilityTimeoutSeconds: 120 });
    t.sqs.enqueue(event("Send"));
    await t.intake.pollOnce();
    expect(t.sqs.visibilityCalls).toHaveLength(0);

    t.inbox.delayMs = 75;
    t.sqs.enqueue(event("Delivery"));
    await t.intake.pollOnce();
    expect(t.sqs.visibilityCalls.length).toBeGreaterThanOrEqual(2);
    expect(t.sqs.visibilityCalls.every(call => call.seconds === 120 && call.handle === "sqs-2#1")).toBe(true);
    const count = t.sqs.visibilityCalls.length;
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(t.sqs.visibilityCalls).toHaveLength(count);
  });

  it("caps the number of visibility extensions", async () => {
    const t = setup({ extendAfterMs: 5, maxExtensions: 2 });
    t.inbox.delayMs = 80;
    t.sqs.enqueue(event("Send"));
    await t.intake.pollOnce();
    expect(t.sqs.visibilityCalls).toHaveLength(2);
  });

  it("calls the heartbeat callback after every poll, including empty and failed ones", async () => {
    const t = setup();
    await t.intake.pollOnce();
    t.sqs.failReceives = 1;
    await t.intake.pollOnce();
    t.sqs.enqueue(event("Send"));
    await t.intake.pollOnce();
    expect(t.polls.map(p => [p.ok, p.received])).toEqual([
      [true, 0],
      [false, 0],
      [true, 1],
    ]);
  });

  it("keeps polling after ReceiveMessage failures (with backoff)", async () => {
    const t = setup();
    t.sqs.failReceives = 3;
    t.sqs.enqueue(event("Send"));
    const done = t.intake.start();
    await vi.waitFor(() => expect(t.inbox.rows).toHaveLength(1));
    t.intake.stop();
    await done;
    expect(t.polls.filter(p => !p.ok)).toHaveLength(3);
    expect(t.lines.filter(line => line.includes("sqs_receive_failed"))).toHaveLength(3);
  });

  it("stop() aborts a pending long poll promptly", async () => {
    const t = setup();
    t.sqs.emptyWaitMs = 60_000;
    const done = t.intake.start();
    await vi.waitFor(() => expect(t.sqs.receiveCalls).toBe(1));
    const started = Date.now();
    t.intake.stop();
    await done;
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(t.lines.some(line => line.includes("sqs_receive_failed"))).toBe(false);
  });

  it("stop() during a batch finishes that batch (insert + delete) and receives nothing more", async () => {
    const t = setup();
    let release!: () => void;
    t.inbox.gate = new Promise<void>(resolve => (release = resolve));
    t.sqs.enqueue(event("Delivery"));
    const done = t.intake.start();
    await vi.waitFor(() => expect(t.inbox.calls).toBe(1));
    t.intake.stop();
    const calls = t.sqs.receiveCalls;
    release();
    await done;
    expect(t.order).toEqual(["insert:1", "delete:sqs-1"]);
    expect(t.sqs.receiveCalls).toBe(calls);
    expect(t.tracked).toHaveLength(1);
  });

  it("refuses a second concurrent start", async () => {
    const t = setup();
    const done = t.intake.start();
    await expect(t.intake.start()).rejects.toThrow("SQS_INTAKE_ALREADY_RUNNING");
    t.intake.stop();
    await done;
  });
});
