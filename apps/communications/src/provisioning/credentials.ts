import { fromIni } from "@aws-sdk/credential-provider-ini";
import { join } from "node:path";
import { checkAwsCredentialsText, type AwsProfileCheck } from "../aws-credentials";
import { assertNoAmbientAwsEnv } from "../config";

// Owner decisions Q2/Q3 (P2 LEDGER 2026-12-13): the provisioner role has its own IAM user
// (unnatify-prod-comm-provision, created later under approval A2) whose key sits in its own
// shared-credentials file, read only by the communications-provisioner container:
//   /run/secrets/comm_aws_provisioner  [comm-provision]
// The sender and events containers never mount it, and this role never opens their files. Same rules
// as aws-credentials.ts: an explicit fromIni provider for exactly this file and profile, a /dev/null
// config file, the ambient AWS variables refused, and the file limited to one static key pair.
// (aws-credentials.ts keys its targets by CommRole; the coordinator adds `provisioner` there.)

export const PROVISIONER_SECRET = "comm_aws_provisioner" as const;
export const PROVISIONER_PROFILE = "comm-provision" as const;

export function provisionerCredentialsTarget(secretsDir = "/run/secrets") {
  return Object.freeze({ filepath: join(secretsDir, PROVISIONER_SECRET), profile: PROVISIONER_PROFILE });
}

/** Validates the file's content (codes only, never values). */
export function checkProvisionerCredentialsText(text: string): AwsProfileCheck {
  return checkAwsCredentialsText(text, PROVISIONER_PROFILE);
}

export function createProvisionerCredentials(options: { secretsDir?: string; env?: Record<string, string | undefined> } = {}) {
  assertNoAmbientAwsEnv(options.env ?? process.env);
  const target = provisionerCredentialsTarget(options.secretsDir);
  return fromIni({ filepath: target.filepath, configFilepath: "/dev/null", profile: target.profile });
}
