import { createRequire } from "module";
import { afterEach, describe, expect, it } from "vitest";
import {
  awsCredentialsTarget,
  checkAwsCredentialsText,
  createAwsCredentials,
} from "../../apps/communications/src/aws-credentials";
import { provisionerCredentialsTarget } from "../../apps/communications/src/provisioning/credentials";
import {
  EVENTS_KEY_ID,
  EVENTS_SECRET,
  eventsAwsFile,
  makeSecretsDir,
  PROVISIONER_KEY_ID,
  PROVISIONER_SECRET,
  provisionerAwsFile,
  SENDER_KEY_ID,
  SENDER_SECRET,
  senderAwsFile,
} from "./helpers";

// Owner decision 2026-12-13: per-role AWS credentials files, explicit fromIni provider, no default chain.
const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).forEach(fn => fn()));
function dir(files: Record<string, string>) {
  const made = makeSecretsDir(files, 0o600);
  cleanups.push(made.cleanup);
  return made.dir;
}

describe("AWS credentials: dependency", () => {
  it("@aws-sdk/credential-provider-ini resolves from the existing install (transitive of client-s3)", () => {
    const require = createRequire(import.meta.url);
    expect(require.resolve("@aws-sdk/credential-provider-ini")).toContain("credential-provider-ini");
  });
});

describe("AWS credentials: profile file checks", () => {
  it("accepts exactly the role's static profile", () => {
    expect(checkAwsCredentialsText(senderAwsFile, "comm-send")).toEqual({ ok: true, profile: "comm-send", keyNames: ["aws_access_key_id", "aws_secret_access_key"] });
    expect(checkAwsCredentialsText(eventsAwsFile, "comm-events").ok).toBe(true);
  });

  it("refuses the other role's profile, extra sections, role/process/sso keys and malformed keys", () => {
    expect(checkAwsCredentialsText(eventsAwsFile, "comm-send")).toEqual({ ok: false, code: "AWS_PROFILE_MISSING" });
    expect(checkAwsCredentialsText(senderAwsFile + eventsAwsFile, "comm-send")).toEqual({ ok: false, code: "AWS_FILE_FOREIGN_PROFILE" });
    for (const extra of ["role_arn = arn:aws:iam::1:role/x", "credential_process = /bin/sh -c id", "sso_session = s", "aws_session_token = t", "source_profile = default"]) {
      expect(checkAwsCredentialsText(`${senderAwsFile}${extra}\n`, "comm-send")).toEqual({ ok: false, code: "AWS_PROFILE_UNSUPPORTED_KEYS" });
    }
    expect(checkAwsCredentialsText("[comm-send]\naws_access_key_id = nope\naws_secret_access_key = x\n", "comm-send")).toEqual({ ok: false, code: "AWS_PROFILE_INVALID" });
    expect(checkAwsCredentialsText("aws_access_key_id = x\n", "comm-send")).toEqual({ ok: false, code: "AWS_FILE_UNPARSEABLE" });
    // codes only: no key material in any result
    expect(JSON.stringify(checkAwsCredentialsText(senderAwsFile, "comm-send"))).not.toContain(SENDER_SECRET);
  });
});

describe("AWS credentials: createAwsCredentials(role)", () => {
  it("points each role at its own file and profile", () => {
    expect(awsCredentialsTarget("sender")).toEqual({ role: "sender", filepath: "/run/secrets/comm_aws_ses_sender", profile: "comm-send" });
    expect(awsCredentialsTarget("events")).toEqual({ role: "events", filepath: "/run/secrets/comm_aws_sqs_events", profile: "comm-events" });
    expect(awsCredentialsTarget("provisioner")).toEqual({ role: "provisioner", filepath: "/run/secrets/comm_aws_provisioner", profile: "comm-provision" });
  });

  it("P2: the provisioner role's target is the same file and profile the provisioner's own provider uses", () => {
    const own = provisionerCredentialsTarget("/x");
    const viaRole = awsCredentialsTarget("provisioner", "/x");
    expect({ filepath: viaRole.filepath, profile: viaRole.profile }).toEqual(own);
  });

  it("P2: resolves the provisioner key from its own file only; a sender or events file is refused", async () => {
    const d = dir({ comm_aws_provisioner: provisionerAwsFile, comm_aws_ses_sender: senderAwsFile, comm_aws_sqs_events: eventsAwsFile });
    const creds = await createAwsCredentials("provisioner", { secretsDir: d, env: {} })();
    expect([creds.accessKeyId, creds.secretAccessKey]).toEqual([PROVISIONER_KEY_ID, PROVISIONER_SECRET]);
    expect(checkAwsCredentialsText(senderAwsFile, "comm-provision")).toEqual({ ok: false, code: "AWS_PROFILE_MISSING" });
    await expect(createAwsCredentials("provisioner", { secretsDir: dir({ comm_aws_ses_sender: senderAwsFile }), env: {} })()).rejects.toThrow();
  });

  it("resolves the role's own key from its file through the SDK (no network)", async () => {
    const d = dir({ comm_aws_ses_sender: senderAwsFile, comm_aws_sqs_events: eventsAwsFile });
    const sender = await createAwsCredentials("sender", { secretsDir: d, env: {} })();
    const events = await createAwsCredentials("events", { secretsDir: d, env: {} })();
    expect([sender.accessKeyId, sender.secretAccessKey]).toEqual([SENDER_KEY_ID, SENDER_SECRET]);
    expect([events.accessKeyId, events.secretAccessKey]).toEqual([EVENTS_KEY_ID, EVENTS_SECRET]);
  });

  it("never falls back to another file or the default chain", async () => {
    // the sender's directory holds only the events file: the sender provider must fail
    const d = dir({ comm_aws_sqs_events: eventsAwsFile });
    await expect(createAwsCredentials("sender", { secretsDir: d, env: {} })()).rejects.toThrow();
  });

  it("refuses when ambient AWS credential variables are set", () => {
    expect(() => createAwsCredentials("sender", { env: { AWS_ACCESS_KEY_ID: SENDER_KEY_ID } })).toThrow("AWS_AMBIENT_CREDENTIALS_FORBIDDEN: AWS_ACCESS_KEY_ID");
    expect(() => createAwsCredentials("events", { env: { AWS_PROFILE: "comm-events" } })).toThrow("AWS_AMBIENT_CREDENTIALS_FORBIDDEN: AWS_PROFILE");
  });
});
