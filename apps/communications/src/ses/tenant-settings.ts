import { CommConfigError } from "../errors";

// P2 WP-F (P2_PLAN §9): the service-side switch for tenant business sends.
//
//   COMM_TENANT_SEND_ENABLED  false (default): every tenant-scope send is refused before any SES call,
//                             whatever the CRM's data says (held as TRANSIENT TENANT_SEND_DISABLED).
//                             true: the tenant adapter may send, still only with the tenant credential
//                             (comm_aws_sender_tenant, approval A3), only to the claimed workspace's
//                             own configuration set and only from one of its verified domains, and
//                             still under COMM_SES_SEND_MODE (simulator / allowlist / live).
//
// Dark until WP-J: nothing in the running sender builds the tenant adapter yet (the dispatcher's
// sender is the platform adapter, which refuses TENANT scope), so even `true` sends nothing today.
// WP-J wires it together with the tenant claim, the COMMUNICATIONS_EMAIL feature and the
// per-workspace dispatcher route.

export type TenantSendSettings = Readonly<{ enabled: boolean }>;

type Env = Record<string, string | undefined>;

export function loadTenantSendSettings(env: Env): TenantSendSettings {
  const text = (env.COMM_TENANT_SEND_ENABLED ?? "").trim().toLowerCase();
  if (text === "" || text === "false" || text === "0") return Object.freeze({ enabled: false });
  if (text === "true" || text === "1") return Object.freeze({ enabled: true });
  throw new CommConfigError("SETTING_INVALID", "COMM_TENANT_SEND_ENABLED");
}

export function describeTenantSendSettings(settings: TenantSendSettings) {
  return { enabled: settings.enabled };
}
