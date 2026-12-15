import { awsCredentialsTarget, checkAwsCredentialsText, createAwsCredentials } from "./aws-credentials";
import { loadBaseConfig } from "./config";
import { CommConfigError } from "./errors";
import { readSecretFile, parseDatabaseUrl, parseRedisUrl, parseSigningKeys, type SecretFs } from "./secrets";

// `credential-check` (owner decision 2026-12-13, item 2). Run INSIDE each container as its own
// user (uid 10010), e.g.
//   docker compose -f deploy/vps/docker-compose.yml --profile comm exec communications-sender \
//     node_modules/.bin/tsx --tsconfig apps/communications/tsconfig.json apps/communications/src/ops/credential-check.ts
// It proves this role's mounted files are present, readable by this uid, owned by it, not group-
// or world-readable, that the AWS file holds only this role's static profile, and that the SDK
// provider resolves it. It prints names, modes, uids and codes only: never a key, key id or URL.
// When @aws-sdk/client-sts is installed it also calls STS GetCallerIdentity with the role's own
// provider and prints only the caller ARN. That package is NOT installed today (owner dependency
// install needed), so the STS step reports `not_installed`.

export type StsModule = {
  STSClient: new (config: { region: string; credentials: unknown }) => { send(command: unknown): Promise<{ Arn?: string }>; destroy?(): void };
  GetCallerIdentityCommand: new (input: Record<string, never>) => unknown;
};

export type CredentialCheckReport = {
  ok: boolean;
  role?: string;
  profile?: string;
  environment: string;
  awsFile?: { status: string; path: string; mode?: string; ownerUid?: number; processUid: number | null; ownerMatchesProcess?: boolean };
  awsProfile?: string;
  provider?: string;
  files?: Record<string, string>;
  sts?: { status: "ok"; arn: string } | { status: "not_installed"; needs: string } | { status: "failed"; code: string } | { status: "skipped" };
};

const STS_PACKAGE = "@aws-sdk/client-sts";

async function defaultLoadSts(): Promise<StsModule | null> {
  const specifier = STS_PACKAGE; // a variable, so neither tsc nor a bundler requires the package
  try {
    return (await import(specifier)) as StsModule;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") return null;
    throw error;
  }
}

export async function runCredentialCheck(options: {
  env?: Record<string, string | undefined>;
  uid?: number | null;
  fs?: SecretFs;
  loadSts?: () => Promise<StsModule | null>;
} = {}): Promise<CredentialCheckReport> {
  const env = options.env ?? process.env;
  const uid = options.uid === undefined ? (process.getuid?.() ?? null) : options.uid;
  let base;
  try {
    base = loadBaseConfig(env);
  } catch (error) {
    return { ok: false, environment: error instanceof CommConfigError ? error.message : "CONFIG_FAILED" };
  }
  const production = base.commEnv === "production";
  const target = awsCredentialsTarget(base.role, base.secretsDir);
  const report: CredentialCheckReport = { ok: false, role: base.role, profile: target.profile, environment: "ok" };

  // AWS file: presence, type, permissions, owner.
  const aws = readSecretFile(base.secretsDir, base.spec.awsSecret, { strictPermissions: production, fs: options.fs });
  if (!aws.ok) {
    report.awsFile = { status: aws.code, path: aws.path, processUid: uid };
  } else {
    const ownerMatchesProcess = uid === null ? undefined : aws.ownerUid === uid;
    const ownerProblem = production && ownerMatchesProcess === false;
    report.awsFile = {
      status: ownerProblem ? "SECRET_FILE_OWNER" : "ok",
      path: aws.path,
      mode: `0${(aws.mode & 0o777).toString(8)}`,
      ownerUid: aws.ownerUid,
      processUid: uid,
      ownerMatchesProcess,
    };
    const profile = checkAwsCredentialsText(aws.text, target.profile);
    report.awsProfile = profile.ok ? "ok" : profile.code;
    if (profile.ok) {
      try {
        // Resolves the static key locally through the SDK (no network); the result is discarded.
        await createAwsCredentials(base.role, { secretsDir: base.secretsDir, env })();
        report.provider = "ok";
      } catch {
        report.provider = "AWS_PROVIDER_FAILED";
      }
    }
  }

  // The role's other files: readable and well-formed (values never printed).
  report.files = {};
  for (const name of base.spec.secrets) {
    if (name === base.spec.awsSecret) continue;
    const file = readSecretFile(base.secretsDir, name, { strictPermissions: production, fs: options.fs });
    if (!file.ok) {
      report.files[name] = file.code;
      continue;
    }
    if (production && uid !== null && file.ownerUid !== uid) {
      report.files[name] = "SECRET_FILE_OWNER";
      continue;
    }
    const valid =
      name === "comm_database_url" ? !!parseDatabaseUrl(file.text) :
      name === "comm_redis_url" ? !!parseRedisUrl(file.text, production) :
      name === "comm_signing_keys" ? !!parseSigningKeys(file.text) : false;
    report.files[name] = valid ? "ok" : "SECRET_FILE_INVALID";
  }

  const localOk =
    report.awsFile?.status === "ok" && report.awsProfile === "ok" && report.provider === "ok" && Object.values(report.files).every(status => status === "ok");

  // STS caller identity, only when the package exists and the local checks passed.
  if (!localOk) {
    report.sts = { status: "skipped" };
  } else {
    const sts = await (options.loadSts ?? defaultLoadSts)();
    if (!sts) {
      report.sts = { status: "not_installed", needs: `${STS_PACKAGE} (owner dependency install)` };
    } else {
      const client = new sts.STSClient({ region: base.awsRegion, credentials: createAwsCredentials(base.role, { secretsDir: base.secretsDir, env }) });
      try {
        const identity = await client.send(new sts.GetCallerIdentityCommand({}));
        report.sts = identity.Arn ? { status: "ok", arn: identity.Arn } : { status: "failed", code: "STS_NO_ARN" };
      } catch (error) {
        const name = (error as { name?: unknown })?.name;
        report.sts = { status: "failed", code: typeof name === "string" && /^[A-Za-z]{1,64}$/.test(name) ? name : "STS_FAILED" };
      } finally {
        client.destroy?.();
      }
    }
  }
  report.ok = localOk && (report.sts.status === "ok" || report.sts.status === "not_installed");
  return report;
}
