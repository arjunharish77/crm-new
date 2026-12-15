import { fromIni } from "@aws-sdk/credential-provider-ini";
import { join } from "node:path";
import { checkAwsCredentialsText, type AwsProfileCheck } from "../aws-credentials";
import { assertNoAmbientAwsEnv } from "../config";
import type { CheckResult } from "../db";
import { readSecretFile, type SecretFs } from "../secrets";

// P2 WP-F, engineering choice E9 and approval A3: tenant business mail is sent with a SEPARATE IAM
// user (proposed `unnatify-prod-comm-send-tenant`, created by the owner under A3) whose key sits in
// its own shared-credentials file, mounted only into the communications-sender container:
//   /run/secrets/comm_aws_sender_tenant  [comm-send-tenant]
//   host file: ${COMM_AWS_SENDER_TENANT_HOST_FILE:-/dev/null} (deploy/vps/.env; unset = not configured)
// The platform sender key (comm_aws_ses_sender [comm-send]) is never used for tenant mail and this
// key is never used for platform mail: the tenant adapter (tenant-adapter.ts) accepts only an API
// built here, and the platform adapter refuses TENANT scope. Same file rules as aws-credentials.ts:
// an explicit fromIni provider for exactly this file and profile, a /dev/null config file, ambient
// AWS variables refused, one static key pair only.
//
// OPTIONAL and DARK: the file is not in the sender's role spec, so the running sender never opens it
// today. WP-J opens it (createTenantSesApi) only when COMM_TENANT_SEND_ENABLED=true.

export const TENANT_SENDER_SECRET = "comm_aws_sender_tenant" as const;
export const TENANT_SENDER_PROFILE = "comm-send-tenant" as const;

export function tenantSenderCredentialsTarget(secretsDir = "/run/secrets") {
  return Object.freeze({ filepath: join(secretsDir, TENANT_SENDER_SECRET), profile: TENANT_SENDER_PROFILE });
}

/** Validates the file's content (codes only, never values). */
export function checkTenantSenderCredentialsText(text: string): AwsProfileCheck {
  return checkAwsCredentialsText(text, TENANT_SENDER_PROFILE);
}

/**
 * Reads the file with the G5 secret-file checks and validates its profile. Never throws; codes only
 * (SECRET_FILE_NOT_CONFIGURED when Compose mounted /dev/null because the host file is unset).
 */
export function checkTenantSenderCredentialsFile(options: { secretsDir: string; strictPermissions: boolean; fs?: SecretFs }): CheckResult {
  const loaded = readSecretFile(options.secretsDir, TENANT_SENDER_SECRET, { strictPermissions: options.strictPermissions, fs: options.fs });
  if (!loaded.ok) return { ok: false, code: loaded.code };
  const check = checkTenantSenderCredentialsText(loaded.text);
  return check.ok ? { ok: true } : { ok: false, code: check.code };
}

export function createTenantSenderCredentials(options: { secretsDir?: string; env?: Record<string, string | undefined> } = {}) {
  assertNoAmbientAwsEnv(options.env ?? process.env);
  const target = tenantSenderCredentialsTarget(options.secretsDir);
  return fromIni({ filepath: target.filepath, configFilepath: "/dev/null", profile: target.profile });
}
