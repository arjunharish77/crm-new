import type { Logger } from "../log";
import { classifySnsMessage } from "./classify";
import type { InboxWriter } from "./inbox-writer";
import { normalizeSesEvent } from "./normalize";
import type { EventIntakeSettings } from "./settings";
import type { CertificateCache } from "./signing-certificate";
import { authenticateSnsBody, type EnvelopeExpectations } from "./sns-envelope";

// SQS event intake (p1-3 Task P1-3.3; spec §7 Step 4, §10; T07, T25). Long-polls
// `unnatify-ses-events-queue` (SNS envelope kept, raw delivery off). Per message, in this order:
//   1. authenticate the SNS envelope: structure, TopicArn = configured topic (account + region),
//      SigningCertURL on the pinned host, signature (sns-envelope.ts);
//   2. classify (classify.ts):
//      - known AWS infrastructure notice / (Un)SubscriptionConfirmation -> record a sanitised
//        diagnostic, then delete (no inbox row; SubscribeURL never visited);
//      - anything unknown or malformed -> retained (NOT deleted);
//   3. SES event -> normalize per recipient (normalize.ts); failure -> retained;
//   4. InboxWriter.insert(rows) (one transaction, on conflict do nothing on both keys);
//   5. delete the SQS message ONLY after insert resolved (= committed).
// A retained message reappears after the visibility timeout (120 s) and after 5 receives SQS
// redrives it to `unnatify-ses-events-dlq` (the DLQ alarm fires). Nothing from a message body is
// logged: only stable codes, SQS/SNS message ids and counts. A malformed message never stops the
// loop. Messages still processing after 60 s get their visibility extended.

export type SqsMessage = Readonly<{
  messageId: string;
  receiptHandle: string;
  body: string;
  /** ApproximateReceiveCount, when SQS returned it. */
  receiveCount: number | null;
}>;

/** The three SQS calls the events IAM user may make on the queue (plus GetQueue* for checks). */
export interface SqsPort {
  receive(input: { maxMessages: number; waitTimeSeconds: number; abortSignal?: AbortSignal }): Promise<readonly SqsMessage[]>;
  delete(receiptHandle: string): Promise<void>;
  changeVisibility(receiptHandle: string, visibilityTimeoutSeconds: number): Promise<void>;
}

/** A sanitised record of an acknowledged non-event notification (type, topic, ids only). */
export type IntakeDiagnostic = Readonly<{
  kind: "infrastructure_notice" | "subscription_message";
  /** For infrastructure notices: the stable name of the known text (never the body itself). */
  notice: string | null;
  snsType: string;
  topicArn: string;
  snsMessageId: string;
  sqsMessageId: string;
  snsTimestamp: string;
  recordedAt: Date;
}>;

export type DiagnosticSink = (diagnostic: IntakeDiagnostic) => void | Promise<void>;

export type RetainStage = "envelope" | "classify" | "normalize" | "insert" | "diagnostic" | "internal";

export type MessageOutcome =
  | Readonly<{ action: "deleted"; reason: "inserted"; inserted: number; duplicates: number; deleteFailed: boolean }>
  | Readonly<{ action: "deleted"; reason: "infrastructure_notice" | "subscription_message"; deleteFailed: boolean }>
  | Readonly<{ action: "retained"; stage: RetainStage; code: string }>;

export type PollInfo = Readonly<{ at: Date; ok: boolean; received: number; deleted: number; retained: number }>;

export type SqsIntakeOptions = Readonly<{
  /** Long-poll wait (SQS maximum 20). */
  waitTimeSeconds?: number;
  maxMessages?: number;
  /** Queue visibility timeout set by the runbook; extensions reset it to this value. */
  visibilityTimeoutSeconds?: number;
  /** Extend visibility for messages still processing after this long, then at the same interval. */
  extendAfterMs?: number;
  /** Stop extending after this many extensions (a stuck message then reappears normally). */
  maxExtensions?: number;
  acceptedSignatureVersions?: EnvelopeExpectations["acceptedSignatureVersions"];
  /** Backoff after a failed ReceiveMessage. */
  errorBackoffMinMs?: number;
  errorBackoffMaxMs?: number;
  /** For logs only: the queue's maxReceiveCount before the DLQ. */
  dlqAfterReceives?: number;
}>;

export type SqsIntake = {
  /** Steps 1–5 for one message. Never throws. */
  processMessage(message: SqsMessage): Promise<MessageOutcome>;
  /** One ReceiveMessage + processing of the returned batch. Never throws. */
  pollOnce(): Promise<PollInfo>;
  /** Runs the loop until stop(); the returned promise settles when the loop has exited. */
  start(): Promise<void>;
  /** Stops intake at once: aborts a pending long poll; a batch already received is finished. */
  stop(): void;
  isRunning(): boolean;
};

export function createSqsIntake(deps: {
  sqs: SqsPort;
  inbox: InboxWriter;
  certificates: CertificateCache;
  settings: Pick<EventIntakeSettings, "topicArn" | "account" | "region" | "pinnedCertHost">;
  log: Logger;
  diagnostics?: DiagnosticSink;
  /** Heartbeat callback, called after every poll (successful or not). */
  onPoll?: (info: PollInfo) => void;
  /** Shutdown tracking for a received batch (shutdown.track). */
  track?: <T>(work: Promise<T>) => Promise<T>;
  now?: () => Date;
  options?: SqsIntakeOptions;
}): SqsIntake {
  const { sqs, inbox, certificates, settings, log } = deps;
  const opts = deps.options ?? {};
  const waitTimeSeconds = opts.waitTimeSeconds ?? 20;
  const maxMessages = opts.maxMessages ?? 10;
  const visibilityTimeoutSeconds = opts.visibilityTimeoutSeconds ?? 120;
  const extendAfterMs = opts.extendAfterMs ?? 60_000;
  const maxExtensions = opts.maxExtensions ?? 10;
  const backoffMin = opts.errorBackoffMinMs ?? 1_000;
  const backoffMax = opts.errorBackoffMaxMs ?? 30_000;
  const dlqAfterReceives = opts.dlqAfterReceives ?? 5;
  const now = deps.now ?? (() => new Date());
  const track = deps.track ?? (<T>(work: Promise<T>) => work);
  const expectations: EnvelopeExpectations = {
    topicArn: settings.topicArn,
    pinnedCertHost: settings.pinnedCertHost,
    acceptedSignatureVersions: opts.acceptedSignatureVersions,
  };
  const diagnostics: DiagnosticSink =
    deps.diagnostics ??
    (diagnostic =>
      log.info("sns_notice_acknowledged", {
        kind: diagnostic.kind,
        notice: diagnostic.notice,
        snsType: diagnostic.snsType,
        topicArn: diagnostic.topicArn,
        snsMessageId: diagnostic.snsMessageId,
        sqsMessageId: diagnostic.sqsMessageId,
      }));

  let running = false;
  let stopping = false;
  let receiveAbort: AbortController | null = null;
  let wakeSleep: (() => void) | null = null;

  const retain = (message: SqsMessage, stage: RetainStage, code: string, snsMessageId: string | null, err?: unknown): MessageOutcome => {
    log.warn("sqs_message_retained", {
      stage,
      code,
      sqsMessageId: message.messageId,
      snsMessageId,
      receiveCount: message.receiveCount,
      dlqAfterReceives,
      note: "not deleted: retried after the visibility timeout, then redriven to the DLQ",
      ...(err !== undefined ? { err } : {}),
    });
    return Object.freeze({ action: "retained", stage, code });
  };

  /** Deletes after the outcome is durable; a failed delete only means a harmless redelivery. */
  const remove = async (message: SqsMessage): Promise<boolean> => {
    try {
      await sqs.delete(message.receiptHandle);
      return false;
    } catch (error) {
      log.warn("sqs_delete_failed", { sqsMessageId: message.messageId, note: "will be redelivered; the inbox dedupes it", err: error });
      return true;
    }
  };

  const processMessage = async (message: SqsMessage): Promise<MessageOutcome> => {
    try {
      const receivedAt = now();
      // 1. Envelope, topic, certificate URL, signature.
      const auth = await authenticateSnsBody(message.body, expectations, certificates);
      if (!auth.ok) return retain(message, "envelope", auth.code, auth.snsMessageId);
      const envelope = auth.envelope;

      // 2. Classification.
      const classification = classifySnsMessage(envelope);
      if (classification.kind === "reject_retry") return retain(message, "classify", classification.code, envelope.messageId);
      if (classification.kind === "ack_infrastructure" || classification.kind === "ack_subscription") {
        const kind = classification.kind === "ack_infrastructure" ? "infrastructure_notice" : "subscription_message";
        try {
          await diagnostics(
            Object.freeze({
              kind,
              notice: classification.kind === "ack_infrastructure" ? classification.notice : null,
              snsType: envelope.type,
              topicArn: envelope.topicArn,
              snsMessageId: envelope.messageId,
              sqsMessageId: message.messageId,
              snsTimestamp: envelope.timestamp,
              recordedAt: now(),
            }),
          );
        } catch (error) {
          return retain(message, "diagnostic", "DIAGNOSTIC_RECORD_FAILED", envelope.messageId, error);
        }
        const deleteFailed = await remove(message);
        return Object.freeze({ action: "deleted", reason: kind, deleteFailed });
      }

      // 3. Normalization.
      const normalized = normalizeSesEvent(classification.event, {
        snsMessageId: envelope.messageId,
        account: settings.account,
        region: settings.region,
        receivedAt,
      });
      if (!normalized.ok) return retain(message, "normalize", normalized.code, envelope.messageId);

      // 4. Durable insert (resolves after commit).
      let result: { inserted: number; duplicates: number };
      try {
        result = await inbox.insert(normalized.rows);
      } catch (error) {
        return retain(message, "insert", "INBOX_INSERT_FAILED", envelope.messageId, error);
      }

      // 5. Only now delete.
      const deleteFailed = await remove(message);
      log.info("ses_event_recorded", {
        snsMessageId: envelope.messageId,
        sqsMessageId: message.messageId,
        eventType: normalized.rows[0]?.eventType ?? null,
        rows: normalized.rows.length,
        inserted: result.inserted,
        duplicates: result.duplicates,
        simulatorRows: normalized.rows.filter(row => row.isSimulator).length,
      });
      return Object.freeze({ action: "deleted", reason: "inserted", inserted: result.inserted, duplicates: result.duplicates, deleteFailed });
    } catch (error) {
      return retain(message, "internal", "INTAKE_INTERNAL_ERROR", null, error);
    }
  };

  /** Keeps a message invisible while it is still being processed. */
  const withVisibility = async (message: SqsMessage): Promise<MessageOutcome> => {
    let extensions = 0;
    const timer = setInterval(() => {
      if (extensions >= maxExtensions) {
        clearInterval(timer);
        return;
      }
      extensions += 1;
      sqs.changeVisibility(message.receiptHandle, visibilityTimeoutSeconds).catch(error =>
        log.warn("sqs_visibility_extend_failed", { sqsMessageId: message.messageId, err: error }),
      );
    }, extendAfterMs);
    timer.unref?.();
    try {
      return await processMessage(message);
    } finally {
      clearInterval(timer);
    }
  };

  const pollOnce = async (): Promise<PollInfo> => {
    let messages: readonly SqsMessage[];
    receiveAbort = new AbortController();
    try {
      messages = await sqs.receive({ maxMessages, waitTimeSeconds, abortSignal: receiveAbort.signal });
    } catch (error) {
      const aborted = stopping || receiveAbort.signal.aborted;
      if (!aborted) log.warn("sqs_receive_failed", { err: error });
      return report({ at: now(), ok: aborted, received: 0, deleted: 0, retained: 0 });
    } finally {
      receiveAbort = null;
    }
    if (messages.length === 0) return report({ at: now(), ok: true, received: 0, deleted: 0, retained: 0 });
    // A received batch is always finished, even when stop() arrives meanwhile (drain).
    const outcomes = await track(Promise.all(messages.map(withVisibility)));
    const deleted = outcomes.filter(outcome => outcome.action === "deleted").length;
    return report({ at: now(), ok: true, received: messages.length, deleted, retained: messages.length - deleted });
  };

  const report = (info: PollInfo): PollInfo => {
    const frozen = Object.freeze(info);
    try {
      deps.onPoll?.(frozen);
    } catch (error) {
      log.warn("sqs_poll_callback_failed", { err: error });
    }
    return frozen;
  };

  const sleep = (ms: number) =>
    new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        wakeSleep = null;
        resolve();
      }, ms);
      timer.unref?.();
      wakeSleep = () => {
        clearTimeout(timer);
        wakeSleep = null;
        resolve();
      };
    });

  const start = async (): Promise<void> => {
    if (running) throw new Error("SQS_INTAKE_ALREADY_RUNNING");
    running = true;
    stopping = false;
    log.info("sqs_intake_started", { topicArn: settings.topicArn, waitTimeSeconds, maxMessages });
    let failures = 0;
    try {
      while (!stopping) {
        const info = await pollOnce();
        if (stopping) break;
        if (info.ok) {
          failures = 0;
          continue;
        }
        failures += 1;
        const delay = Math.min(backoffMax, backoffMin * 2 ** Math.min(failures - 1, 10));
        await sleep(Math.round(delay * (0.5 + Math.random() / 2)));
      }
    } finally {
      running = false;
      log.info("sqs_intake_stopped", {});
    }
  };

  return {
    processMessage,
    pollOnce,
    start,
    stop() {
      stopping = true;
      receiveAbort?.abort();
      wakeSleep?.();
    },
    isRunning: () => running,
  };
}
