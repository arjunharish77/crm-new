import { afterEach, describe, expect, it } from "vitest";
import { runCredentialCheck, type StsModule } from "../../apps/communications/src/credential-check";
import { ALL_SECRET_VALUES, eventsFiles, makeSecretsDir, senderFiles } from "./helpers";

// Owner decision 2026-12-13 item 2: the in-container credential check. STS is optional (installed since 2026-12-13).
const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).forEach(fn => fn()));
const uid = process.getuid?.() ?? null;

function dir(files: Record<string, string>, mode = 0o400) {
  const made = makeSecretsDir(files, mode);
  cleanups.push(made.cleanup);
  return made.dir;
}

function fakeSts(arn: string | null, calls: unknown[]): () => Promise<StsModule> {
  return async () => ({
    STSClient: class {
      constructor(config: { region: string; credentials: unknown }) {
        calls.push(config.region);
      }
      async send() {
        if (!arn) throw Object.assign(new Error("denied for AKIATESTSENDER000001"), { name: "InvalidClientTokenId" });
        return { Arn: arn };
      }
    },
    GetCallerIdentityCommand: class {},
  });
}

describe("credential-check", () => {
  // Tests never call AWS: every test that reaches the STS step injects its loader. This one simulates an
  // image without @aws-sdk/client-sts (the package is installed in the repo since 2026-12-13).
  it("sender: local checks pass and STS is reported as not installed when the package is absent", async () => {
    const d = dir(senderFiles());
    const report = await runCredentialCheck({ env: { COMM_ROLE: "sender", COMM_SECRETS_DIR: d }, uid, loadSts: async () => null });
    expect(report).toMatchObject({
      ok: true,
      role: "sender",
      profile: "comm-send",
      environment: "ok",
      awsFile: { status: "ok", mode: "0400", ownerMatchesProcess: true },
      awsProfile: "ok",
      provider: "ok",
      files: { comm_database_url: "ok", comm_redis_url: "ok", comm_signing_keys: "ok" },
      sts: { status: "not_installed" },
    });
    const text = JSON.stringify(report);
    for (const value of ALL_SECRET_VALUES) expect(text).not.toContain(value);
  });

  it("with STS available it prints only the caller ARN", async () => {
    const calls: unknown[] = [];
    const d = dir(eventsFiles());
    const report = await runCredentialCheck({
      env: { COMM_ROLE: "events", COMM_SECRETS_DIR: d, AWS_REGION: "ap-south-1" },
      uid,
      loadSts: fakeSts("arn:aws:iam::433464105528:user/unnatify-prod-comm-events", calls),
    });
    expect(report.ok).toBe(true);
    expect(report.sts).toEqual({ status: "ok", arn: "arn:aws:iam::433464105528:user/unnatify-prod-comm-events" });
    expect(calls).toEqual(["ap-south-1"]);
    expect(report.files).toEqual({ comm_database_url: "ok", comm_redis_url: "ok" });
  });

  it("an STS failure reports the error name only", async () => {
    const d = dir(senderFiles());
    const report = await runCredentialCheck({ env: { COMM_ROLE: "sender", COMM_SECRETS_DIR: d }, uid, loadSts: fakeSts(null, []) });
    expect(report.ok).toBe(false);
    expect(report.sts).toEqual({ status: "failed", code: "InvalidClientTokenId" });
    expect(JSON.stringify(report)).not.toContain("AKIATESTSENDER000001");
  });

  it("fails on a missing file, a wrong owner in production, loose permissions or ambient AWS env", async () => {
    const missing = await runCredentialCheck({ env: { COMM_ROLE: "events", COMM_SECRETS_DIR: dir({}) }, uid });
    expect(missing).toMatchObject({ ok: false, awsFile: { status: "SECRET_FILE_MISSING" }, sts: { status: "skipped" } });

    const owner = await runCredentialCheck({ env: { COMM_ROLE: "events", COMM_ENV: "production", COMM_SECRETS_DIR: dir(eventsFiles()) }, uid: 10010 });
    if (uid !== 10010) {
      expect(owner.ok).toBe(false);
      expect(owner.awsFile?.status).toBe("SECRET_FILE_OWNER");
      expect(owner.files?.comm_database_url).toBe("SECRET_FILE_OWNER");
    }

    const loose = await runCredentialCheck({ env: { COMM_ROLE: "events", COMM_ENV: "production", COMM_SECRETS_DIR: dir(eventsFiles(), 0o644) }, uid });
    expect(loose.awsFile?.status).toBe("SECRET_FILE_PERMISSIONS");

    const ambient = await runCredentialCheck({ env: { COMM_ROLE: "sender", AWS_SECRET_ACCESS_KEY: "x" }, uid });
    expect(ambient).toEqual({ ok: false, environment: "AWS_AMBIENT_CREDENTIALS_FORBIDDEN: AWS_SECRET_ACCESS_KEY" });
  });
});
