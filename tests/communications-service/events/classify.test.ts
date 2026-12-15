import { describe, expect, it } from "vitest";
import { classifySnsMessage, KNOWN_INFRASTRUCTURE_MESSAGES } from "../../../apps/communications/src/events/classify";
import type { SnsEnvelope } from "../../../apps/communications/src/events/sns-envelope";
import { TOPIC_ARN, VALIDATION_TEXT, loadFixture, sesEvent } from "./helpers";

// WP-8 / P1-3.3 (owner finding 2026-12-13): not every authenticated notification is an SES event.

function envelope(message: string, type: SnsEnvelope["type"] = "Notification"): SnsEnvelope {
  return {
    type,
    messageId: "00000000-0000-4000-8000-000000000001",
    topicArn: TOPIC_ARN,
    message,
    subject: null,
    timestamp: "2026-12-13T14:05:12.345Z",
    signatureVersion: "2",
    signature: "AAAA",
    signingCertUrl: "https://sns.ap-south-1.amazonaws.com/SimpleNotificationService-0.pem",
    token: type === "Notification" ? null : "t",
    subscribeUrl: type === "Notification" ? null : "https://sns.ap-south-1.amazonaws.com/?Action=ConfirmSubscription",
  };
}

describe("classifySnsMessage", () => {
  it("acknowledges the exact SES validation sentence from the fixture as infrastructure", () => {
    const fixture = loadFixture("sns-ses-topic-validation-notification.json");
    expect(classifySnsMessage(envelope(String(fixture.Message)))).toEqual({ kind: "ack_infrastructure", notice: "SES_EVENT_DESTINATION_VALIDATED" });
    expect(Object.keys(KNOWN_INFRASTRUCTURE_MESSAGES)).toEqual([VALIDATION_TEXT]);
  });

  it("matches the infrastructure text exactly (no trimming or case folding)", () => {
    for (const near of [`${VALIDATION_TEXT} `, ` ${VALIDATION_TEXT}`, VALIDATION_TEXT.toLowerCase(), VALIDATION_TEXT.slice(0, -1), `${VALIDATION_TEXT}\n`]) {
      expect(classifySnsMessage(envelope(near)), JSON.stringify(near)).toEqual({ kind: "reject_retry", code: "SNS_MESSAGE_NOT_JSON" });
    }
  });

  it("does not treat inherited object keys as known notices", () => {
    expect(classifySnsMessage(envelope("constructor"))).toEqual({ kind: "reject_retry", code: "SNS_MESSAGE_NOT_JSON" });
    expect(classifySnsMessage(envelope("__proto__"))).toEqual({ kind: "reject_retry", code: "SNS_MESSAGE_NOT_JSON" });
  });

  it("recognises subscription messages and never treats them as events", () => {
    expect(classifySnsMessage(envelope("You have chosen to subscribe...", "SubscriptionConfirmation"))).toEqual({ kind: "ack_subscription", snsType: "SubscriptionConfirmation" });
    expect(classifySnsMessage(envelope("unsubscribed", "UnsubscribeConfirmation"))).toEqual({ kind: "ack_subscription", snsType: "UnsubscribeConfirmation" });
  });

  it("passes SES event JSON through for normalization", () => {
    const event = sesEvent("Delivery");
    const result = classifySnsMessage(envelope(JSON.stringify(event)));
    expect(result.kind).toBe("ses_event");
    if (result.kind === "ses_event") expect(result.event.eventType).toBe("Delivery");
  });

  it("refuses everything else for retry (not deleted)", () => {
    const cases: Array<[string, string]> = [
      ["hello world", "SNS_MESSAGE_NOT_JSON"],
      ["{not json", "SNS_MESSAGE_NOT_JSON"],
      ["[]", "SNS_MESSAGE_NOT_JSON"],
      ["null", "SNS_MESSAGE_NOT_JSON"],
      ["{}", "SNS_MESSAGE_NOT_SES_EVENT"],
      [JSON.stringify({ eventType: "Delivery" }), "SNS_MESSAGE_NOT_SES_EVENT"],
      [JSON.stringify({ eventType: 5, mail: {} }), "SNS_MESSAGE_NOT_SES_EVENT"],
      [JSON.stringify({ notificationType: "Bounce", mail: {} }), "SES_NOTIFICATION_TYPE_UNSUPPORTED"],
    ];
    for (const [message, code] of cases) {
      expect(classifySnsMessage(envelope(message)), message).toEqual({ kind: "reject_retry", code });
    }
  });
});
