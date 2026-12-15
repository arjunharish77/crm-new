import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { INBOX_EVENT_TYPES } from "../../../apps/communications/src/events/inbox-writer";
import {
  normalizeEmailAddress,
  normalizeSesEvent,
  sanitizeDiagnostic,
  type NormalizeContext,
} from "../../../apps/communications/src/events/normalize";
import { ACCOUNT, ALL_SES_TYPES, RECIPIENT, REGION, SUBJECT, sesEvent } from "./helpers";

// WP-8 / P1-3.4: per-recipient normalization, idempotency keys and redaction.

const RECEIVED = new Date("2026-12-13T10:10:00.000Z");
const ctx = (snsMessageId = "00000000-0000-4000-8000-0000000000aa"): NormalizeContext => ({ snsMessageId, account: ACCOUNT, region: REGION, receivedAt: RECEIVED });
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function rowsOf(event: Record<string, unknown>, context = ctx()) {
  const result = normalizeSesEvent(event, context);
  if (!result.ok) throw new Error(`expected ok, got ${result.code}`);
  return result.rows;
}

function codeOf(event: Record<string, unknown>) {
  const result = normalizeSesEvent(event, ctx());
  return result.ok ? "ok" : result.code;
}

// The table's CHECK constraints (migration 0172), applied to every produced row.
function assertTableShape(row: ReturnType<typeof rowsOf>[number]) {
  expect(row.id).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
  expect(row.source).toBe("SES_SQS");
  expect(row.transportKey.length).toBeLessThanOrEqual(200);
  expect(row.eventFingerprint).toMatch(/^[a-f0-9]{64}$/);
  expect(row.providerAccount).toMatch(/^[A-Za-z0-9._:-]{1,64}$/);
  expect(row.providerRegion).toMatch(/^[a-z0-9-]{2,32}$/);
  if (row.configurationSet !== null) expect(row.configurationSet).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
  expect(row.providerMessageId).toMatch(/^[A-Za-z0-9._@<>=+-]{1,200}$/);
  expect(INBOX_EVENT_TYPES).toContain(row.eventType);
  expect(row.eventType === "BOUNCE").toBe(row.bounceType !== null);
  expect(row.recipientHash).toMatch(/^[a-f0-9]{64}$/);
  expect(row.recipientDomain).toMatch(/^[a-z0-9.-]{1,253}$/);
  expect(row.isSimulator).toBe(row.recipientDomain === "simulator.amazonses.com");
  expect(JSON.stringify(row.tags).length).toBeLessThan(4096);
  expect(JSON.stringify(row.redactedPayload).length).toBeLessThan(16384);
  expect(row.schemaVersion).toBe(1);
}

describe("normalizeSesEvent: the seven published types", () => {
  const expected: Record<string, { type: string; occurredAt: string; bounceType: string | null }> = {
    Send: { type: "SEND", occurredAt: "2026-12-13T10:00:00.000Z", bounceType: null },
    Delivery: { type: "DELIVERY", occurredAt: "2026-12-13T10:00:02.500Z", bounceType: null },
    Bounce: { type: "BOUNCE", occurredAt: "2026-12-13T10:00:03.000Z", bounceType: "PERMANENT" },
    Complaint: { type: "COMPLAINT", occurredAt: "2026-12-13T10:05:00.000Z", bounceType: null },
    Reject: { type: "REJECT", occurredAt: "2026-12-13T10:00:00.000Z", bounceType: null },
    DeliveryDelay: { type: "DELIVERY_DELAY", occurredAt: "2026-12-13T10:30:00.000Z", bounceType: null },
    "Rendering Failure": { type: "RENDERING_FAILURE", occurredAt: "2026-12-13T10:00:00.000Z", bounceType: null },
  };

  for (const sesType of ALL_SES_TYPES) {
    it(`${sesType} -> ${expected[sesType].type}`, () => {
      const [row, ...rest] = rowsOf(sesEvent(sesType));
      expect(rest).toHaveLength(0);
      assertTableShape(row);
      expect(row).toMatchObject({
        eventType: expected[sesType].type,
        bounceType: expected[sesType].bounceType,
        providerAccount: ACCOUNT,
        providerRegion: REGION,
        configurationSet: "unnatify-prod-platform-system",
        providerMessageId: "0109018c1a2b3c4d-11111111-2222-3333-4444-555555555555-000000",
        transportKey: "00000000-0000-4000-8000-0000000000aa:0",
        recipientDomain: "example.com",
        recipientHash: sha("person.one@example.com"),
        isSimulator: false,
        tags: { crm_scope: "P", crm_intent: "pmi_0123456789abcdef", crm_attempt: "att_0123456789abcdef", crm_env: "production" },
        schemaVersion: 1,
      });
      expect(row.occurredAt.toISOString()).toBe(expected[sesType].occurredAt);
      expect(row.receivedAt).toBe(RECEIVED);
      expect(row.redactedPayload).toMatchObject({ sesEventType: sesType, eventType: expected[sesType].type, sentAt: "2026-12-13T10:00:00.000Z" });
    });
  }

  it("maps every bounce type", () => {
    for (const [ses, inbox] of [["Permanent", "PERMANENT"], ["Transient", "TRANSIENT"], ["Undetermined", "UNDETERMINED"]]) {
      const event = sesEvent("Bounce");
      (event.bounce as Record<string, unknown>).bounceType = ses;
      expect(rowsOf(event)[0].bounceType).toBe(inbox);
    }
    const odd = sesEvent("Bounce");
    (odd.bounce as Record<string, unknown>).bounceType = "Soft";
    expect(codeOf(odd)).toBe("SES_EVENT_SCHEMA_INVALID");
  });

  it("refuses unknown and unpublished event types (Open, Click, Subscription, anything else)", () => {
    for (const type of ["Open", "Click", "Subscription", "Mystery", "send", "RenderingFailure"]) {
      expect(codeOf(sesEvent(type)), type).toBe("SES_EVENT_TYPE_UNKNOWN");
    }
    expect(codeOf({ mail: {} })).toBe("SES_EVENT_SCHEMA_INVALID");
  });
});

describe("normalizeSesEvent: recipients", () => {
  it("a 25-recipient bounce gives 25 rows with stable, distinct keys", () => {
    const destination = Array.from({ length: 25 }, (_, i) => `user${i}@bounce-domain-${i % 3}.example`);
    const rows = rowsOf(sesEvent("Bounce", { destination }));
    expect(rows).toHaveLength(25);
    expect(rows.map(row => row.transportKey)).toEqual(destination.map((_, i) => `00000000-0000-4000-8000-0000000000aa:${i}`));
    expect(new Set(rows.map(row => row.eventFingerprint)).size).toBe(25);
    expect(rows.map(row => row.recipientHash)).toEqual(destination.map(address => sha(address)));
    rows.forEach(assertTableShape);
  });

  it("a bounce lists only the bounced recipients, not the whole destination", () => {
    const event = sesEvent("Bounce", { destination: ["a@one.example", "b@two.example", "c@three.example"] });
    (event.bounce as Record<string, unknown>).bouncedRecipients = [{ emailAddress: "b@two.example" }];
    const rows = rowsOf(event);
    expect(rows.map(row => row.recipientDomain)).toEqual(["two.example"]);
  });

  it("the same address listed twice in one event is one row", () => {
    const rows = rowsOf(sesEvent("Send", { destination: ["dup@example.com", "DUP@example.com", "other@example.com"] }));
    expect(rows).toHaveLength(2);
    expect(rows.map(row => row.transportKey.split(":")[1])).toEqual(["0", "1"]);
  });

  it("normalizes addresses (display name, case, trailing dot, IDN) before hashing", () => {
    expect(normalizeEmailAddress("Person One <Person.One@Example.COM>")).toEqual({ normalized: "person.one@example.com", domain: "example.com" });
    expect(normalizeEmailAddress("  person.one@example.com. ")).toEqual({ normalized: "person.one@example.com", domain: "example.com" });
    expect(normalizeEmailAddress("user@bücher.example")).toEqual({ normalized: "user@xn--bcher-kva.example", domain: "xn--bcher-kva.example" });
    for (const bad of ["", "no-at-sign", "@example.com", "user@", "two words@example.com", "user@localhost", 42, null, "a".repeat(65) + "@example.com"]) {
      expect(normalizeEmailAddress(bad), String(bad)).toBeNull();
    }
  });

  it("flags simulator recipients", () => {
    const rows = rowsOf(sesEvent("Delivery", { destination: ["success@simulator.amazonses.com", "real@example.com"] }));
    expect(rows.map(row => [row.recipientDomain, row.isSimulator])).toEqual([
      ["simulator.amazonses.com", true],
      ["example.com", false],
    ]);
  });

  it("refuses events with no, too many or invalid recipients", () => {
    expect(codeOf(sesEvent("Send", { destination: [] }))).toBe("SES_EVENT_NO_RECIPIENTS");
    expect(codeOf(sesEvent("Send", { destination: Array.from({ length: 101 }, (_, i) => `u${i}@example.com`) }))).toBe("SES_EVENT_TOO_MANY_RECIPIENTS");
    expect(codeOf(sesEvent("Send", { destination: ["ok@example.com", "not-an-address"] }))).toBe("SES_EVENT_RECIPIENT_INVALID");
    expect(codeOf(sesEvent("Send", { destination: "x@example.com" }))).toBe("SES_EVENT_SCHEMA_INVALID");
    const bounce = sesEvent("Bounce");
    (bounce.bounce as Record<string, unknown>).bouncedRecipients = [{ status: "5.1.1" }];
    expect(codeOf(bounce)).toBe("SES_EVENT_RECIPIENT_INVALID");
  });
});

describe("normalizeSesEvent: idempotency keys", () => {
  it("the same event re-published under a new SNS MessageId keeps its fingerprint (new transport key)", () => {
    const event = sesEvent("Bounce");
    const a = rowsOf(event, ctx("00000000-0000-4000-8000-000000000001"))[0];
    const b = rowsOf(event, { ...ctx("00000000-0000-4000-8000-000000000002"), receivedAt: new Date("2026-12-14T00:00:00Z") })[0];
    expect(a.eventFingerprint).toBe(b.eventFingerprint);
    expect(a.transportKey).not.toBe(b.transportKey);
  });

  it("genuinely different events stay separate", () => {
    const base = rowsOf(sesEvent("Delivery"))[0].eventFingerprint;
    const later = sesEvent("Delivery");
    (later.delivery as Record<string, unknown>).timestamp = "2026-12-13T10:00:03.500Z";
    expect(rowsOf(later)[0].eventFingerprint).not.toBe(base);

    const bounceA = sesEvent("Bounce");
    const bounceB = sesEvent("Bounce");
    (bounceB.bounce as Record<string, unknown>).feedbackId = "0109018c-feedback-bounce-0002-000000";
    expect(rowsOf(bounceA)[0].eventFingerprint).not.toBe(rowsOf(bounceB)[0].eventFingerprint);

    // Same message, same time, different type -> different identity.
    expect(rowsOf(sesEvent("Send"))[0].eventFingerprint).not.toBe(rowsOf(sesEvent("Reject"))[0].eventFingerprint);

    // Another SES message id -> different identity.
    expect(rowsOf(sesEvent("Send", { messageId: "0109018c-other-000000" }))[0].eventFingerprint).not.toBe(rowsOf(sesEvent("Send"))[0].eventFingerprint);
  });

  it("the fingerprint does not depend on ingestion time or on the generated row id", () => {
    const event = sesEvent("Complaint");
    const one = rowsOf(event, { ...ctx(), receivedAt: new Date(0) })[0];
    const two = rowsOf(event, { ...ctx(), receivedAt: new Date() })[0];
    expect(one.eventFingerprint).toBe(two.eventFingerprint);
    expect(one.id).not.toBe(two.id);
  });
});

describe("normalizeSesEvent: optional fields and validation", () => {
  it("accepts events with optional fields missing", () => {
    const event = sesEvent("Bounce", { tags: undefined, sourceArn: undefined, sendingAccountId: undefined, headers: undefined, commonHeaders: undefined });
    const bounce = event.bounce as Record<string, unknown>;
    delete bounce.bounceSubType;
    delete bounce.feedbackId;
    bounce.bouncedRecipients = [{ emailAddress: RECIPIENT }];
    const [row] = rowsOf(event);
    assertTableShape(row);
    expect(row.configurationSet).toBeNull();
    expect(row.tags).toEqual({});
    expect(row.redactedPayload).toMatchObject({ bounce: { type: "PERMANENT", subType: null, feedbackId: null } });
    expect(row.redactedPayload).not.toHaveProperty("perRecipient");
  });

  it("a Send event may omit its empty `send` object", () => {
    const event = sesEvent("Send");
    delete event.send;
    expect(codeOf(event)).toBe("ok");
  });

  it("refuses a missing type body, bad timestamps and a bad message id", () => {
    for (const type of ["Delivery", "Bounce", "Complaint", "Reject", "DeliveryDelay", "Rendering Failure"]) {
      expect(codeOf({ eventType: type, mail: sesEvent(type).mail }), type).toBe("SES_EVENT_SCHEMA_INVALID");
    }
    expect(codeOf(sesEvent("Send", { timestamp: "not a time" }))).toBe("SES_EVENT_TIMESTAMP_INVALID");
    const delivery = sesEvent("Delivery");
    delete (delivery.delivery as Record<string, unknown>).timestamp;
    expect(codeOf(delivery)).toBe("SES_EVENT_TIMESTAMP_INVALID");
    expect(codeOf(sesEvent("Send", { messageId: "has spaces in it" }))).toBe("SES_EVENT_SCHEMA_INVALID");
    expect(codeOf(sesEvent("Send", { messageId: undefined }))).toBe("SES_EVENT_SCHEMA_INVALID");
    expect(codeOf({ eventType: "Send" })).toBe("SES_EVENT_SCHEMA_INVALID");
  });

  it("refuses events from another account or region", () => {
    expect(codeOf(sesEvent("Send", { sendingAccountId: "111122223333" }))).toBe("SES_EVENT_ACCOUNT_MISMATCH");
    expect(codeOf(sesEvent("Send", { sourceArn: "arn:aws:ses:ap-south-1:111122223333:identity/x.example" }))).toBe("SES_EVENT_ACCOUNT_MISMATCH");
    expect(codeOf(sesEvent("Send", { sourceArn: `arn:aws:ses:us-east-1:${ACCOUNT}:identity/notify.unnatify.com` }))).toBe("SES_EVENT_REGION_MISMATCH");
    expect(codeOf(sesEvent("Send", { sourceArn: "not-an-arn" }))).toBe("SES_EVENT_SCHEMA_INVALID");
  });

  it("refuses an invalid configuration-set tag but drops unsafe correlation tag values", () => {
    expect(codeOf(sesEvent("Send", { tags: { "ses:configuration-set": ["bad name!"] } }))).toBe("SES_EVENT_SCHEMA_INVALID");
    expect(codeOf(sesEvent("Send", { tags: ["x"] }))).toBe("SES_EVENT_SCHEMA_INVALID");
    const [row] = rowsOf(
      sesEvent("Send", {
        tags: { "ses:configuration-set": ["unnatify-prod-platform-auth"], crm_intent: ["someone@example.com"], crm_attempt: ["att_1"], other_tag: ["kept?"] },
      }),
    );
    expect(row.configurationSet).toBe("unnatify-prod-platform-auth");
    expect(row.tags).toEqual({ crm_attempt: "att_1" });
  });
});

describe("normalizeSesEvent: redaction (D11)", () => {
  it("never stores a plaintext address, the subject, headers or the From address", () => {
    const destination = [RECIPIENT, "second.person@example.org", "success@simulator.amazonses.com"];
    for (const type of ALL_SES_TYPES) {
      const rows = rowsOf(sesEvent(type, { destination }));
      const text = JSON.stringify(rows);
      expect(text, type).not.toMatch(/@/);
      expect(text.toLowerCase(), type).not.toContain("person.one");
      expect(text.toLowerCase(), type).not.toContain("second.person");
      expect(text, type).not.toContain(SUBJECT);
      expect(text, type).not.toContain("notifications");
      expect(text, type).not.toContain("203.0.113.10"); // ses:source-ip tag
      expect(text, type).not.toContain("unnatify-prod-comm-send"); // caller identity tag
      expect(text, type).not.toContain("ExampleMailbox"); // complaint user agent
      expect(text, type).not.toContain("https://");
    }
  });

  it("keeps bounce/complaint/delay details with diagnostics stripped and truncated", () => {
    const bounce = rowsOf(sesEvent("Bounce"))[0].redactedPayload as Record<string, Record<string, unknown>>;
    expect(bounce.bounce).toEqual({ type: "PERMANENT", subType: "General", feedbackId: "0109018c-feedback-bounce-0001-000000" });
    expect(bounce.perRecipient).toEqual({ action: "failed", status: "5.1.1", diagnosticCode: "smtp; 550 5.1.1 <[email]>: Recipient address rejected, see [url]" });

    const complaint = rowsOf(sesEvent("Complaint"))[0].redactedPayload as Record<string, Record<string, unknown>>;
    expect(complaint.complaint).toEqual({ feedbackType: "abuse", subType: null, feedbackId: "0109018c-feedback-complaint-0001-000000", arrivalDate: "2026-12-13T10:04:58.000Z" });

    const delay = rowsOf(sesEvent("DeliveryDelay"))[0].redactedPayload as Record<string, Record<string, unknown>>;
    expect(delay.deliveryDelay).toEqual({ delayType: "TransientCommunicationFailure", expirationTime: "2026-12-14T10:00:00.000Z" });
    expect(delay.perRecipient).toEqual({ status: "4.4.1", diagnosticCode: "smtp; 421 4.4.1 [email] try again later" });

    const delivery = rowsOf(sesEvent("Delivery"))[0].redactedPayload as Record<string, Record<string, unknown>>;
    expect(delivery.delivery).toEqual({ processingTimeMillis: 2500, smtpResponse: "250 2.0.0 OK <[email]> [email] queued", remoteMtaIp: "192.0.2.25" });

    const rendering = rowsOf(sesEvent("Rendering Failure"))[0].redactedPayload as Record<string, Record<string, unknown>>;
    expect(rendering.renderingFailure).toEqual({ templateName: "PasswordReset" });
  });

  it("sanitizeDiagnostic strips control characters and truncates to 256 characters", () => {
    expect(sanitizeDiagnostic("a\r\nb\u0000c\td")).toBe("a b c d");
    const long = sanitizeDiagnostic("x".repeat(1000));
    expect(long).toHaveLength(256);
    expect(long?.endsWith("…")).toBe(true);
    expect(sanitizeDiagnostic("")).toBeNull();
    expect(sanitizeDiagnostic(5)).toBeNull();
    expect(sanitizeDiagnostic("see ftp://host/x?y=z and a.b+c@d.example")).toBe("see [url] and [email]");
  });

  it("the payload's recipient fields equal the row's hash and domain", () => {
    const [row] = rowsOf(sesEvent("Delivery"));
    expect(row.redactedPayload).toMatchObject({ recipientHash: row.recipientHash, recipientDomain: row.recipientDomain, recipientCount: 1 });
  });
});
