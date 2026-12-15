import { ChangeMessageVisibilityCommand, DeleteMessageCommand, ReceiveMessageCommand } from "@aws-sdk/client-sqs";
import { describe, expect, it } from "vitest";
import { parseEventIntakeSettings } from "../../../apps/communications/src/events/settings";
import { createSqsClient, createSqsPort } from "../../../apps/communications/src/events/sqs-client";
import { eventsFiles, makeSecretsDir } from "../helpers";
import { ACCOUNT, TOPIC_ARN } from "./helpers";

// WP-8: intake settings and the real SQS adapter (no network: the client is never asked to send,
// and the port is exercised with a recording fake `send`).

const QUEUE_URL = `https://sqs.ap-south-1.amazonaws.com/${ACCOUNT}/unnatify-ses-events-queue`;
const base = { topicArn: TOPIC_ARN, queueUrl: QUEUE_URL, awsRegion: "ap-south-1", commEnv: "production" as const };

describe("parseEventIntakeSettings", () => {
  it("parses the production values and derives account, region and the pinned certificate host", () => {
    expect(parseEventIntakeSettings(base)).toEqual({
      topicArn: TOPIC_ARN,
      queueUrl: QUEUE_URL,
      account: ACCOUNT,
      region: "ap-south-1",
      pinnedCertHost: "sns.ap-south-1.amazonaws.com",
      endpoint: null,
    });
  });

  it("refuses missing, malformed and mismatched values by setting name only", () => {
    const cases: Array<[Partial<typeof base> & { endpoint?: string }, string]> = [
      [{ topicArn: "" }, "SETTING_REQUIRED: COMM_SES_EVENTS_TOPIC_ARN"],
      [{ topicArn: "arn:aws:sqs:ap-south-1:433464105528:x" }, "SETTING_INVALID: COMM_SES_EVENTS_TOPIC_ARN"],
      [{ topicArn: "arn:aws:sns:us-east-1:433464105528:unnatify-ses-events" }, "SETTING_REGION_MISMATCH: COMM_SES_EVENTS_TOPIC_ARN"],
      [{ queueUrl: "" }, "SETTING_REQUIRED: COMM_SES_EVENTS_QUEUE_URL"],
      [{ queueUrl: "https://sqs.ap-south-1.amazonaws.com/111122223333/unnatify-ses-events-queue" }, "SETTING_ACCOUNT_MISMATCH: COMM_SES_EVENTS_QUEUE_URL"],
      [{ queueUrl: `http://sqs.ap-south-1.amazonaws.com/${ACCOUNT}/q` }, "SETTING_INVALID: COMM_SES_EVENTS_QUEUE_URL"],
      [{ queueUrl: `https://sqs.us-east-1.amazonaws.com/${ACCOUNT}/q` }, "SETTING_INVALID: COMM_SES_EVENTS_QUEUE_URL"],
      [{ queueUrl: `https://evil.example.com/${ACCOUNT}/q` }, "SETTING_INVALID: COMM_SES_EVENTS_QUEUE_URL"],
      [{ queueUrl: `${QUEUE_URL}?x=1` }, "SETTING_INVALID: COMM_SES_EVENTS_QUEUE_URL"],
      [{ endpoint: "http://127.0.0.1:4566" }, "SETTING_FORBIDDEN_IN_PRODUCTION: COMM_SQS_ENDPOINT"],
    ];
    for (const [patch, message] of cases) expect(() => parseEventIntakeSettings({ ...base, ...patch }), message).toThrow(message);
  });

  it("allows a local stand-in endpoint outside production", () => {
    const settings = parseEventIntakeSettings({ ...base, commEnv: "test", endpoint: "http://127.0.0.1:4566/", queueUrl: `http://127.0.0.1:4566/${ACCOUNT}/unnatify-ses-events-queue` });
    expect(settings.endpoint).toBe("http://127.0.0.1:4566");
    expect(() => parseEventIntakeSettings({ ...base, commEnv: "test", endpoint: "ftp://x" })).toThrow("SETTING_INVALID: COMM_SQS_ENDPOINT");
  });
});

describe("SQS adapter", () => {
  it("long-polls with the expected parameters and maps messages", async () => {
    const sent: Array<{ command: unknown; options: unknown }> = [];
    const client = {
      send: async (command: unknown, options?: unknown) => {
        sent.push({ command, options });
        if (command instanceof ReceiveMessageCommand) {
          return {
            Messages: [
              { MessageId: "m1", ReceiptHandle: "h1", Body: "{}", Attributes: { ApproximateReceiveCount: "3" } },
              { MessageId: "m2", Body: "{}" },
              { MessageId: "m3", ReceiptHandle: "h3", Body: "{}" },
            ],
          };
        }
        return {};
      },
    };
    const port = createSqsPort(client as never, QUEUE_URL);
    const abort = new AbortController();
    const messages = await port.receive({ maxMessages: 10, waitTimeSeconds: 20, abortSignal: abort.signal });
    expect(messages).toEqual([
      { messageId: "m1", receiptHandle: "h1", body: "{}", receiveCount: 3 },
      { messageId: "m3", receiptHandle: "h3", body: "{}", receiveCount: null },
    ]);
    const receive = sent[0].command as ReceiveMessageCommand;
    expect(receive.input).toEqual({ QueueUrl: QUEUE_URL, MaxNumberOfMessages: 10, WaitTimeSeconds: 20, MessageSystemAttributeNames: ["ApproximateReceiveCount"] });
    expect(sent[0].options).toEqual({ abortSignal: abort.signal });

    await port.delete("h1");
    await port.changeVisibility("h3", 120);
    expect(sent[1].command).toBeInstanceOf(DeleteMessageCommand);
    expect((sent[1].command as DeleteMessageCommand).input).toEqual({ QueueUrl: QUEUE_URL, ReceiptHandle: "h1" });
    expect(sent[2].command).toBeInstanceOf(ChangeMessageVisibilityCommand);
    expect((sent[2].command as ChangeMessageVisibilityCommand).input).toEqual({ QueueUrl: QUEUE_URL, ReceiptHandle: "h3", VisibilityTimeout: 120 });
  });

  it("builds a client for the configured region with the events credentials and no custom endpoint", async () => {
    const secrets = makeSecretsDir(eventsFiles());
    try {
      const client = createSqsClient({ settings: { region: "ap-south-1", endpoint: null }, commEnv: "production", secretsDir: secrets.dir, env: {} });
      expect(await client.config.region()).toBe("ap-south-1");
      expect(client.config.endpoint).toBeUndefined();
      const credentials = await client.config.credentials();
      expect(credentials.accessKeyId).toBe("AKIATESTEVENTS000002");
      client.destroy();
    } finally {
      secrets.cleanup();
    }
  });

  it("refuses a custom endpoint in production", () => {
    expect(() => createSqsClient({ settings: { region: "ap-south-1", endpoint: "http://127.0.0.1:4566" }, commEnv: "production", secretsDir: "/nonexistent" })).toThrow(
      "SETTING_FORBIDDEN_IN_PRODUCTION: COMM_SQS_ENDPOINT",
    );
  });
});
