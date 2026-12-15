import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import { createAwsCredentials } from "../aws-credentials";
import { CommConfigError } from "../errors";
import type { EventIntakeSettings } from "./settings";
import type { SqsMessage, SqsPort } from "./sqs-intake";

// The real SQS adapter for the events role. Credentials come ONLY from the events role's own file
// through createAwsCredentials("events") (never the default chain). Region from config; a custom
// endpoint exists only for the local stand-in smoke (P1-3.2) and is refused in production.
// The request timeout is above the 20 s long poll.

export function createSqsClient(input: {
  settings: Pick<EventIntakeSettings, "region" | "endpoint">;
  commEnv: "development" | "test" | "production";
  secretsDir: string;
  /** For tests only; production reads process.env (ambient AWS variables are refused). */
  env?: Record<string, string | undefined>;
}): SQSClient {
  if (input.settings.endpoint && input.commEnv === "production") {
    throw new CommConfigError("SETTING_FORBIDDEN_IN_PRODUCTION", "COMM_SQS_ENDPOINT");
  }
  return new SQSClient({
    region: input.settings.region,
    credentials: createAwsCredentials("events", { secretsDir: input.secretsDir, env: input.env }),
    ...(input.settings.endpoint ? { endpoint: input.settings.endpoint } : {}),
    maxAttempts: 3,
    requestHandler: { requestTimeout: 30_000, connectionTimeout: 5_000 },
  });
}

/** Adapts an SQSClient (or anything with the same `send`) to the intake's SqsPort. */
export function createSqsPort(client: Pick<SQSClient, "send">, queueUrl: string): SqsPort {
  return {
    async receive({ maxMessages, waitTimeSeconds, abortSignal }) {
      const output = await client.send(
        new ReceiveMessageCommand({
          QueueUrl: queueUrl,
          MaxNumberOfMessages: maxMessages,
          WaitTimeSeconds: waitTimeSeconds,
          MessageSystemAttributeNames: ["ApproximateReceiveCount"],
        }),
        abortSignal ? { abortSignal } : {},
      );
      const messages: SqsMessage[] = [];
      for (const message of output.Messages ?? []) {
        // A message without a handle or body cannot be processed or deleted; SQS redelivers it.
        if (!message.ReceiptHandle || typeof message.Body !== "string" || !message.MessageId) continue;
        const count = Number(message.Attributes?.ApproximateReceiveCount);
        messages.push(
          Object.freeze({
            messageId: message.MessageId,
            receiptHandle: message.ReceiptHandle,
            body: message.Body,
            receiveCount: Number.isFinite(count) ? count : null,
          }),
        );
      }
      return messages;
    },
    async delete(receiptHandle) {
      await client.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: receiptHandle }));
    },
    async changeVisibility(receiptHandle, visibilityTimeoutSeconds) {
      await client.send(new ChangeMessageVisibilityCommand({ QueueUrl: queueUrl, ReceiptHandle: receiptHandle, VisibilityTimeout: visibilityTimeoutSeconds }));
    },
  };
}
