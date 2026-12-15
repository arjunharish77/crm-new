import { fromIni } from "@aws-sdk/credential-provider-ini";
import { join } from "node:path";
import { assertNoAmbientAwsEnv } from "./config";
import { COMM_ROLE_SPECS, type CommRole } from "./role";

// Owner decision 2026-12-13 (Q3(a) + two-container runtime): each role has its own AWS IAM user
// whose access key sits in its own shared-credentials file:
//   sender -> /run/secrets/comm_aws_ses_sender  [comm-send]   (IAM user unnatify-prod-comm-send)
//   events -> /run/secrets/comm_aws_sqs_events  [comm-events] (IAM user unnatify-prod-comm-events)
// Clients get an explicit fromIni({ filepath, profile }) provider for that one file. The SDK's
// default chain (env keys, AWS_PROFILE, ~/.aws, container/instance metadata) is never consulted.
//
// Caching and rotation: the SDK caches the file's contents per process (shared-ini-file-loader
// keeps a promise per path) and each client memoizes the resolved static credentials, which have
// no expiry, so a running process never picks up a new key. Rotation per role therefore is:
// write the new key to a NEW host file and move it over the old path (new inode), then recreate
// only that role's container. Until then readiness reports `stale_credentials` (service.ts).

/** Keys a static IAM-user profile may contain. Anything else (role_arn, credential_process,
 * sso_*, source_profile, web_identity_token_file, aws_session_token...) is refused, so the file
 * can never make the SDK assume a role, run a process or reach another credential source. */
const ALLOWED_PROFILE_KEYS = new Set(["aws_access_key_id", "aws_secret_access_key"]);

export type AwsProfileCode =
  | "AWS_FILE_UNPARSEABLE"
  | "AWS_PROFILE_MISSING" // the role's profile section is absent
  | "AWS_FILE_FOREIGN_PROFILE" // the file holds another section too (e.g. the other role's key)
  | "AWS_PROFILE_UNSUPPORTED_KEYS"
  | "AWS_PROFILE_INVALID"; // missing or malformed key id / secret

export type AwsProfileCheck =
  | Readonly<{ ok: true; profile: string; keyNames: readonly string[] }>
  | Readonly<{ ok: false; code: AwsProfileCode }>;

/** Minimal INI reader for an AWS credentials file: sections and `key = value` lines. */
export function parseCredentialsIni(text: string): Map<string, Map<string, string>> | null {
  const sections = new Map<string, Map<string, string>>();
  let current: Map<string, string> | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const section = /^\[\s*([^\]]+?)\s*\]$/.exec(line);
    if (section) {
      if (sections.has(section[1])) return null;
      current = new Map();
      sections.set(section[1], current);
      continue;
    }
    const pair = /^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/.exec(line);
    if (!pair || !current) return null;
    current.set(pair[1].toLowerCase(), pair[2].trim());
  }
  return sections;
}

/** Validates the content of a role's credentials file. Returns codes only, never values. */
export function checkAwsCredentialsText(text: string, profile: string): AwsProfileCheck {
  const fail = (code: AwsProfileCode): AwsProfileCheck => Object.freeze({ ok: false, code });
  const sections = parseCredentialsIni(text);
  if (!sections) return fail("AWS_FILE_UNPARSEABLE");
  const entry = sections.get(profile);
  if (!entry) return fail("AWS_PROFILE_MISSING");
  if (sections.size !== 1) return fail("AWS_FILE_FOREIGN_PROFILE");
  const keyNames = [...entry.keys()].sort();
  if (keyNames.some(key => !ALLOWED_PROFILE_KEYS.has(key))) return fail("AWS_PROFILE_UNSUPPORTED_KEYS");
  const keyId = entry.get("aws_access_key_id") ?? "";
  const secret = entry.get("aws_secret_access_key") ?? "";
  if (!/^AKIA[A-Z0-9]{16}$/.test(keyId) || !/^[A-Za-z0-9/+=]{40}$/.test(secret)) return fail("AWS_PROFILE_INVALID");
  return Object.freeze({ ok: true, profile, keyNames: Object.freeze(keyNames) });
}

export type AwsCredentialsTarget = Readonly<{ role: CommRole; filepath: string; profile: string }>;

/** Where a role's credentials come from (no I/O). */
export function awsCredentialsTarget(role: CommRole, secretsDir = "/run/secrets"): AwsCredentialsTarget {
  const spec = COMM_ROLE_SPECS[role];
  return Object.freeze({ role, filepath: join(secretsDir, spec.awsSecret), profile: spec.awsProfile });
}

/**
 * The only way the service obtains AWS credentials: an explicit provider for this role's own file
 * and profile. `configFilepath` points at /dev/null so a shared config file can never add settings
 * (role_arn, credential_process, sso) to the profile. Refuses when ambient AWS credential
 * variables are set. SES/SQS clients (WP-7/WP-8) take this as their `credentials`.
 */
export function createAwsCredentials(role: CommRole, options: { secretsDir?: string; env?: Record<string, string | undefined> } = {}) {
  assertNoAmbientAwsEnv(options.env ?? process.env);
  const target = awsCredentialsTarget(role, options.secretsDir);
  return fromIni({ filepath: target.filepath, configFilepath: "/dev/null", profile: target.profile });
}
