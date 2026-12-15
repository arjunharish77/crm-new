import type { SnsEnvelope } from "./sns-envelope";

// Classification of an AUTHENTICATED envelope (p1-3 Task P1-3.3, owner finding 2026-12-13). Runs
// only after sns-envelope.ts accepted the topic and the signature. Not every notification on the
// topic is an SES event: SES also publishes a plain-text validation sentence when an event
// destination is created or validated. Outcomes:
//   ack_infrastructure  a known AWS infrastructure notification (exact text) -> sanitised
//                       diagnostic, then delete; never parsed as an SES event;
//   ack_subscription    SubscriptionConfirmation / UnsubscribeConfirmation -> recognised,
//                       sanitised diagnostic, delete; SubscribeURL is NEVER visited (the
//                       subscription is managed by the owner in AWS, not by this worker);
//   ses_event           `Message` is a JSON object carrying an SES `eventType` -> normalize.ts;
//   reject_retry        anything else -> redacted diagnostic, NOT deleted (retry, then DLQ).

/** Known infrastructure notifications, matched exactly (no trimming, no case folding). */
export const KNOWN_INFRASTRUCTURE_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  "Successfully validated SNS topic for Amazon SES event publishing.": "SES_EVENT_DESTINATION_VALIDATED",
});

export type ClassifyCode = "SNS_MESSAGE_NOT_JSON" | "SNS_MESSAGE_NOT_SES_EVENT" | "SES_NOTIFICATION_TYPE_UNSUPPORTED";

export type Classification =
  | Readonly<{ kind: "ack_infrastructure"; notice: string }>
  | Readonly<{ kind: "ack_subscription"; snsType: "SubscriptionConfirmation" | "UnsubscribeConfirmation" }>
  | Readonly<{ kind: "ses_event"; event: Record<string, unknown> }>
  | Readonly<{ kind: "reject_retry"; code: ClassifyCode }>;

export function classifySnsMessage(envelope: SnsEnvelope): Classification {
  if (envelope.type === "SubscriptionConfirmation" || envelope.type === "UnsubscribeConfirmation") {
    return Object.freeze({ kind: "ack_subscription", snsType: envelope.type });
  }
  const notice = Object.prototype.hasOwnProperty.call(KNOWN_INFRASTRUCTURE_MESSAGES, envelope.message)
    ? KNOWN_INFRASTRUCTURE_MESSAGES[envelope.message]
    : undefined;
  if (notice) return Object.freeze({ kind: "ack_infrastructure", notice });

  // Only a JSON object can be an SES event; cheap pre-check before parsing.
  const text = envelope.message.trimStart();
  if (!text.startsWith("{")) return Object.freeze({ kind: "reject_retry", code: "SNS_MESSAGE_NOT_JSON" });
  let parsed: unknown;
  try {
    parsed = JSON.parse(envelope.message);
  } catch {
    return Object.freeze({ kind: "reject_retry", code: "SNS_MESSAGE_NOT_JSON" });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return Object.freeze({ kind: "reject_retry", code: "SNS_MESSAGE_NOT_SES_EVENT" });
  }
  const event = parsed as Record<string, unknown>;
  // SES event publishing uses `eventType`; identity feedback notifications use `notificationType`
  // (not configured for this topic) and are refused rather than guessed at.
  if (typeof event.notificationType === "string" && event.eventType === undefined) {
    return Object.freeze({ kind: "reject_retry", code: "SES_NOTIFICATION_TYPE_UNSUPPORTED" });
  }
  if (typeof event.eventType !== "string" || !event.mail || typeof event.mail !== "object") {
    return Object.freeze({ kind: "reject_retry", code: "SNS_MESSAGE_NOT_SES_EVENT" });
  }
  return Object.freeze({ kind: "ses_event", event });
}
