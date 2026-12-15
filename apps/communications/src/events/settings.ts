import { CommConfigError } from "../errors";
import { pinnedSnsHost } from "./signing-certificate";

// Settings of the SQS event intake (p1-3 Task P1-3.3). This module does not read the environment:
// config.ts (owned by the coordinator) maps the settings below and passes them in, so that
// `npm run env:check` keeps seeing every read in one place. Production values (LEDGER 2026-12-13):
//   COMM_SES_EVENTS_TOPIC_ARN = arn:aws:sns:ap-south-1:433464105528:unnatify-ses-events
//   COMM_SES_EVENTS_QUEUE_URL = https://sqs.ap-south-1.amazonaws.com/433464105528/unnatify-ses-events-queue
//   COMM_SQS_ENDPOINT         = (unset; refused in production)
// The account and region come from the topic ARN and must equal AWS_REGION; the queue URL must
// name the same account and region. The signing-certificate host is derived from the region
// (sns.ap-south-1.amazonaws.com in production).

export type EventIntakeSettings = Readonly<{
  topicArn: string;
  queueUrl: string;
  account: string;
  region: string;
  pinnedCertHost: string;
  /** Local stand-in only (P1-3.2 smoke); always null in production. */
  endpoint: string | null;
}>;

const TOPIC_ARN = /^arn:aws:sns:([a-z]{2}(?:-[a-z]+)+-[0-9]):([0-9]{12}):([A-Za-z0-9_-]{1,256})$/;
const QUEUE_PATH = /^\/([0-9]{12})\/([A-Za-z0-9_-]{1,80})$/;

export function parseEventIntakeSettings(input: {
  topicArn: string | undefined;
  queueUrl: string | undefined;
  endpoint?: string | undefined;
  awsRegion: string;
  commEnv: "development" | "test" | "production";
}): EventIntakeSettings {
  const production = input.commEnv === "production";
  const topicText = input.topicArn?.trim() ?? "";
  if (!topicText) throw new CommConfigError("SETTING_REQUIRED", "COMM_SES_EVENTS_TOPIC_ARN");
  const topic = TOPIC_ARN.exec(topicText);
  if (!topic) throw new CommConfigError("SETTING_INVALID", "COMM_SES_EVENTS_TOPIC_ARN");
  const [, region, account] = topic;
  if (region !== input.awsRegion) throw new CommConfigError("SETTING_REGION_MISMATCH", "COMM_SES_EVENTS_TOPIC_ARN");

  const endpointText = input.endpoint?.trim() ?? "";
  let endpoint: string | null = null;
  if (endpointText) {
    if (production) throw new CommConfigError("SETTING_FORBIDDEN_IN_PRODUCTION", "COMM_SQS_ENDPOINT");
    let url: URL;
    try {
      url = new URL(endpointText);
    } catch {
      throw new CommConfigError("SETTING_INVALID", "COMM_SQS_ENDPOINT");
    }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new CommConfigError("SETTING_INVALID", "COMM_SQS_ENDPOINT");
    }
    endpoint = url.origin;
  }

  const queueText = input.queueUrl?.trim() ?? "";
  if (!queueText) throw new CommConfigError("SETTING_REQUIRED", "COMM_SES_EVENTS_QUEUE_URL");
  let queue: URL;
  try {
    queue = new URL(queueText);
  } catch {
    throw new CommConfigError("SETTING_INVALID", "COMM_SES_EVENTS_QUEUE_URL");
  }
  if (queue.username || queue.password || queue.search || queue.hash) throw new CommConfigError("SETTING_INVALID", "COMM_SES_EVENTS_QUEUE_URL");
  const path = QUEUE_PATH.exec(queue.pathname);
  if (!path) throw new CommConfigError("SETTING_INVALID", "COMM_SES_EVENTS_QUEUE_URL");
  if (path[1] !== account) throw new CommConfigError("SETTING_ACCOUNT_MISMATCH", "COMM_SES_EVENTS_QUEUE_URL");
  // With a local stand-in endpoint the queue URL may point at it; otherwise it must be the real
  // regional SQS endpoint over HTTPS.
  if (!endpoint) {
    if (queue.protocol !== "https:" || queue.port !== "" || queue.hostname !== `sqs.${region}.amazonaws.com`) {
      throw new CommConfigError("SETTING_INVALID", "COMM_SES_EVENTS_QUEUE_URL");
    }
  }

  return Object.freeze({
    topicArn: topicText,
    queueUrl: `${queue.origin}${queue.pathname}`,
    account,
    region,
    pinnedCertHost: pinnedSnsHost(region),
    endpoint,
  });
}
