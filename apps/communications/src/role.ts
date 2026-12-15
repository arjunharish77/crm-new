// One image, two runtime roles (owner decision, 2026-12-13): `communications-sender` (dispatcher;
// later sends through SES) and `communications-events` (later the SQS event worker). Each role has
// its own secret files, AWS profile, heartbeat name, readiness and drain timeout. The events role
// never depends on the sender, so it keeps running while sending is stopped or paused.
// P2 (owner decision Q2, 2026-12-13): a third role, `communications-provisioner`, manages client
// SES tenants/domain identities only (create + read; never sends, never deletes). It has its own
// AWS key and the signing keys (signed CRM claim/report), and no database or Redis file.

export const COMM_ROLES = ["sender", "events", "provisioner"] as const;
export type CommRole = (typeof COMM_ROLES)[number];

/** Secret file names under COMM_SECRETS_DIR (default /run/secrets), one per Compose secret. */
export type CommSecretName =
  | "comm_aws_ses_sender"
  // P2 WP-F (approval A3): the OPTIONAL tenant-business send key of the sender container. Not in any
  // role's `secrets` list, so readiness never requires it; ses/tenant-credentials.ts reads it.
  | "comm_aws_sender_tenant"
  | "comm_aws_sqs_events"
  | "comm_aws_provisioner"
  | "comm_database_url"
  | "comm_redis_url"
  | "comm_signing_keys";

export type CommRoleSpec = Readonly<{
  role: CommRole;
  /** Heartbeat / worker name (also the Postgres application_name and the Redis client name). */
  heartbeatName: "comm-sender" | "comm-events" | "comm-provisioner";
  /** This role's AWS shared-credentials file and the only profile it may contain. */
  awsSecret: "comm_aws_ses_sender" | "comm_aws_sqs_events" | "comm_aws_provisioner";
  awsProfile: "comm-send" | "comm-events" | "comm-provision";
  /** Every secret file the role loads. Files of the other role are never opened. */
  secrets: readonly CommSecretName[];
  /** Default COMM_DRAIN_TIMEOUT_MS (below the Compose stop_grace_period of 60 s). */
  defaultDrainTimeoutMs: number;
}>;

export const COMM_ROLE_SPECS: Readonly<Record<CommRole, CommRoleSpec>> = Object.freeze({
  // The sender signs calls to the CRM's private operations (claim/payload/outcome; WP-3/WP-5),
  // so it also needs the signing keys.
  sender: Object.freeze({
    role: "sender",
    heartbeatName: "comm-sender",
    awsSecret: "comm_aws_ses_sender",
    awsProfile: "comm-send",
    secrets: Object.freeze(["comm_aws_ses_sender", "comm_database_url", "comm_redis_url", "comm_signing_keys"] as const),
    defaultDrainTimeoutMs: 45_000,
  }),
  // Decision (WP-1): the events role does NOT get the signing keys. It writes verified SES events
  // into comm.provider_event_inbox and the CRM worker polls that table (G2 §4.2 "project provider
  // events: no call"), so it never calls the CRM. If a later WP needs an events -> CRM call, add
  // the file here and to its Compose `secrets:` deliberately.
  events: Object.freeze({
    role: "events",
    heartbeatName: "comm-events",
    awsSecret: "comm_aws_sqs_events",
    awsProfile: "comm-events",
    secrets: Object.freeze(["comm_aws_sqs_events", "comm_database_url", "comm_redis_url"] as const),
    defaultDrainTimeoutMs: 20_000,
  }),
  // P2 domain setup: signs the CRM's provisioning claim/report operations (WP-3 client), so it needs
  // the signing keys. Decision: NO comm_database_url and NO comm_redis_url. It never touches a
  // database or Redis (observations go to the CRM through the signed report), so its readiness has
  // no db/redis check (service.ts).
  provisioner: Object.freeze({
    role: "provisioner",
    heartbeatName: "comm-provisioner",
    awsSecret: "comm_aws_provisioner",
    awsProfile: "comm-provision",
    secrets: Object.freeze(["comm_aws_provisioner", "comm_signing_keys"] as const),
    defaultDrainTimeoutMs: 30_000,
  }),
});

export function isCommRole(value: unknown): value is CommRole {
  return typeof value === "string" && (COMM_ROLES as readonly string[]).includes(value);
}
