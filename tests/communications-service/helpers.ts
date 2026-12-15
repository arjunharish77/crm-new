import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// Shared fixtures for the communications service tests. Fake values only.
export const SENDER_KEY_ID = "AKIATESTSENDER000001";
export const SENDER_SECRET = "senderSecretValue0123456789abcdefghijklm";
export const EVENTS_KEY_ID = "AKIATESTEVENTS000002";
export const EVENTS_SECRET = "eventsSecretValue0123456789abcdefghijklm";
export const PROVISIONER_KEY_ID = "AKIATESTPROVISION003";
export const PROVISIONER_SECRET = "provisionSecretValue0123456789abcdefghij";
export const DB_PASSWORD = "dbPassw0rdNeverLogged";
export const REDIS_PASSWORD = "redisPassw0rdNeverLogged";
export const SIGNING_SECRET = "s".repeat(24) + "SigningSecretNeverLogged";

export const senderAwsFile = `[comm-send]\naws_access_key_id = ${SENDER_KEY_ID}\naws_secret_access_key = ${SENDER_SECRET}\n`;
export const eventsAwsFile = `[comm-events]\naws_access_key_id = ${EVENTS_KEY_ID}\naws_secret_access_key = ${EVENTS_SECRET}\n`;
export const provisionerAwsFile = `[comm-provision]\naws_access_key_id = ${PROVISIONER_KEY_ID}\naws_secret_access_key = ${PROVISIONER_SECRET}\n`;
export const databaseUrlFile = `postgresql://comm_service:${DB_PASSWORD}@127.0.0.1:1/crm\n`;
export const redisUrlFile = `redis://:${REDIS_PASSWORD}@127.0.0.1:1/0\n`;
export const signingKeysFile = JSON.stringify({ current: { id: "k1", secret: SIGNING_SECRET } });

export const ALL_SECRET_VALUES = [SENDER_KEY_ID, SENDER_SECRET, EVENTS_KEY_ID, EVENTS_SECRET, PROVISIONER_KEY_ID, PROVISIONER_SECRET, DB_PASSWORD, REDIS_PASSWORD, SIGNING_SECRET];

export function senderFiles(): Record<string, string> {
  return { comm_aws_ses_sender: senderAwsFile, comm_database_url: databaseUrlFile, comm_redis_url: redisUrlFile, comm_signing_keys: signingKeysFile };
}

export function eventsFiles(): Record<string, string> {
  return { comm_aws_sqs_events: eventsAwsFile, comm_database_url: databaseUrlFile, comm_redis_url: redisUrlFile };
}

export function provisionerFiles(): Record<string, string> {
  return { comm_aws_provisioner: provisionerAwsFile, comm_signing_keys: signingKeysFile };
}

export function makeSecretsDir(files: Record<string, string>, mode = 0o400): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "comm-secrets-"));
  for (const [name, content] of Object.entries(files)) {
    const path = join(dir, name);
    writeFileSync(path, content);
    chmodSync(path, mode);
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function silentLog() {
  const lines: string[] = [];
  return {
    lines,
    log: {
      debug: (msg: string, fields?: Record<string, unknown>) => void lines.push(JSON.stringify({ msg, ...fields })),
      info: (msg: string, fields?: Record<string, unknown>) => void lines.push(JSON.stringify({ msg, ...fields })),
      warn: (msg: string, fields?: Record<string, unknown>) => void lines.push(JSON.stringify({ msg, ...fields })),
      error: (msg: string, fields?: Record<string, unknown>) => void lines.push(JSON.stringify({ msg, ...fields })),
    },
  };
}
