// Communications P2 WP-F (p2-1 §1, task 1.5; E2, E3): the names and fixed shapes of SES configuration
// sets, shared by the provisioner (creates and reads the tenant sets), the tenant send adapter (may
// only use the claimed tenant's own set) and the event intake (accepts events only from known sets).
//
//   platform sets   unnatify-prod-platform-<name>        (P1; created by the owner; never touched here)
//   tenant sets     unnatify-prod-tenant-<opaque>-tx     transactional / business mail (no open/click)
//                   unnatify-prod-tenant-<opaque>-mkt    marketing (P3); open/click stay off in WP-F
//
// <opaque> is the 12-character random id of the workspace's SES tenant ("CommunicationSesTenant".
// opaqueId, E2): never the CRM tenant id or slug. Both tenant names match the topic-policy pattern
// `configuration-set/unnatify-prod-tenant-*` (approval A1) and the A3 send policy.
//
// Pure: no I/O, no SDK, no CRM import (the contracts-package rule in index.ts).

export const TENANT_CONFIGURATION_SET_PROFILES = ["TX", "MKT"] as const;
export type TenantConfigurationSetProfile = (typeof TENANT_CONFIGURATION_SET_PROFILES)[number];

/** A tenant configuration set name; group 1 = the SES tenant's opaque id, group 2 = the profile suffix. */
export const TENANT_CONFIGURATION_SET_NAME = /^unnatify-prod-tenant-([a-z0-9]{12})-(tx|mkt)$/;
/** A platform configuration set name (the P1 topic policy's `unnatify-prod-platform-*`). */
export const PLATFORM_CONFIGURATION_SET_NAME = /^unnatify-prod-platform-[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** SES limits configuration-set names to 64 characters. */
export const CONFIGURATION_SET_NAME_MAX = 64;

/** The event destination every CRM configuration set publishes through (the P1 platform sets use it too). */
export const CONFIGURATION_SET_EVENT_DESTINATION_NAME = "crm-email-events";
/**
 * The seven event types the P1 platform sets publish (P1 ledger 2026-12-13; the inbox accepts exactly
 * these). No OPEN, CLICK or SUBSCRIPTION: there is no tracking in WP-F.
 */
export const CONFIGURATION_SET_EVENT_TYPES = ["SEND", "REJECT", "BOUNCE", "COMPLAINT", "DELIVERY", "DELIVERY_DELAY", "RENDERING_FAILURE"] as const;
export type ConfigurationSetEventType = (typeof CONFIGURATION_SET_EVENT_TYPES)[number];

/** The SNS topic the sets publish to: same region as SES (ap-south-1), any 12-digit account (checked by the caller). */
export const EVENTS_TOPIC_ARN = /^arn:aws:sns:ap-south-1:([0-9]{12}):([A-Za-z0-9_-]{1,256})$/;

const SUFFIX: Record<TenantConfigurationSetProfile, string> = { TX: "tx", MKT: "mkt" };

/** `unnatify-prod-tenant-<opaque>-tx|-mkt`. Throws for an opaque id outside the registry format. */
export function tenantConfigurationSetName(opaqueId: string, profile: TenantConfigurationSetProfile): string {
  if (!/^[a-z0-9]{12}$/.test(opaqueId)) throw new Error("SES_TENANT_OPAQUE_ID_INVALID");
  if (!(TENANT_CONFIGURATION_SET_PROFILES as readonly string[]).includes(profile)) throw new Error("CONFIGURATION_SET_PROFILE_INVALID");
  return `unnatify-prod-tenant-${opaqueId}-${SUFFIX[profile]}`;
}

export type ConfigurationSetScope =
  | Readonly<{ scope: "PLATFORM"; name: string }>
  | Readonly<{ scope: "TENANT"; name: string; tenantOpaqueId: string; profile: TenantConfigurationSetProfile }>;

/**
 * Which scope a configuration set belongs to, from its name alone. Null: not a set this platform
 * created (an "unknown set"), so nothing from it is trusted.
 */
export function classifyConfigurationSet(name: string | null | undefined): ConfigurationSetScope | null {
  if (typeof name !== "string" || name.length === 0 || name.length > CONFIGURATION_SET_NAME_MAX) return null;
  const tenant = TENANT_CONFIGURATION_SET_NAME.exec(name);
  if (tenant) return Object.freeze({ scope: "TENANT", name, tenantOpaqueId: tenant[1], profile: tenant[2] === "tx" ? "TX" : "MKT" });
  if (PLATFORM_CONFIGURATION_SET_NAME.test(name)) return Object.freeze({ scope: "PLATFORM", name });
  return null;
}

/** True when `actual` is exactly the seven published types (order and case as SES returns them; duplicates ignored). */
export function eventTypesMatch(actual: readonly string[]): boolean {
  const unique = new Set(actual);
  return unique.size === CONFIGURATION_SET_EVENT_TYPES.length && CONFIGURATION_SET_EVENT_TYPES.every(type => unique.has(type));
}

/**
 * The configuration-set profile for a tenant send: campaigns use the marketing set, everything else
 * (interactive, transactional) the transactional set. Auth is platform mail and has no tenant set.
 */
export function tenantProfileForWorkload(workload: string): TenantConfigurationSetProfile | null {
  if (workload === "campaign") return "MKT";
  if (workload === "interactive" || workload === "transactional") return "TX";
  return null;
}
