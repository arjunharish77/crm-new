import {
  classifyConfigurationSet,
  TENANT_CONFIGURATION_SET_PROFILES,
  tenantConfigurationSetName,
  type TenantConfigurationSetProfile,
} from "@comm/contracts/configuration-sets";
import { detectConfigurationSetDrift, type ConfigurationSetObservation } from "@comm/contracts/provisioning";

// P2 WP-F (p2-1 task 1.5): how a provisioner report changes a workspace's configuration-set rows
// ("CommunicationConfigurationSet", migration 0184). Pure; comm-domain-provisioning.ts applies it
// under the row lock in the report transaction.
//
// Lifecycle (never a delete, never an automatic re-creation after READY):
//   PENDING          -> READY when every read matches the desired state (detectConfigurationSetDrift
//                       is empty); stays PENDING while only missing pieces remain (the next claim
//                       asks the provisioner to create them)
//   PENDING/FAILED   -> REVIEW_REQUIRED when the set exists without our tags or with a setting the
//                       provisioner may not change (create and read only: no update calls)
//   PENDING/FAILED   -> FAILED when a creation call failed permanently (retried on later jobs)
//   READY/DRIFTED    -> DRIFTED with the drift codes when anything differs; READY again when it
//                       matches. Detection only.
// Monotonic: an observation older than the last one applied changes nothing.

export type ConfigurationSetState = "PENDING" | "READY" | "DRIFTED" | "REVIEW_REQUIRED" | "FAILED";

export type ConfigurationSetSnapshot = {
  profile: TenantConfigurationSetProfile;
  name: string;
  state: ConfigurationSetState;
  lastObservedAt: Date | null;
  readyAt: Date | null;
};

export type ConfigurationSetPatch = {
  state: ConfigurationSetState;
  observedExists?: boolean;
  tagsOk?: boolean;
  sendingEnabled?: boolean | null;
  reputationMetricsEnabled?: boolean | null;
  eventDestinationState?: "MISSING" | "OK" | "MISMATCH" | null;
  associationPresent?: boolean | null;
  driftCodes?: string[];
  lastErrorCode?: string | null;
  lastObservedAt?: Date;
  readyAt?: Date | null;
};

/** Drift that a first creation can fix (something is missing); everything else needs a person. */
const FIXABLE_BY_CREATION: ReadonlySet<string> = new Set(["CONFIGURATION_SET_MISSING", "EVENT_DESTINATION_MISSING", "CONFIGURATION_SET_ASSOCIATION_MISSING"]);
const WAS_READY: ReadonlySet<ConfigurationSetState> = new Set(["READY", "DRIFTED"]);

/** The rows a workspace's SES tenant must have (TX and MKT), named from its opaque id. */
export function desiredConfigurationSets(opaqueId: string): Array<{ profile: TenantConfigurationSetProfile; name: string }> {
  return TENANT_CONFIGURATION_SET_PROFILES.map(profile => ({ profile, name: tenantConfigurationSetName(opaqueId, profile) }));
}

/** True while a row was never ready (PENDING, or FAILED creation): the claim then asks for creation. */
export function needsConfigurationSetCreation(states: readonly ConfigurationSetState[]): boolean {
  return states.length < TENANT_CONFIGURATION_SET_PROFILES.length || states.some(state => state === "PENDING" || state === "FAILED");
}

function destinationState(observation: ConfigurationSetObservation): ConfigurationSetPatch["eventDestinationState"] {
  const destination = observation.eventDestination;
  if (!destination) return observation.exists ? "MISSING" : null;
  if (!destination.present) return "MISSING";
  return destination.enabled && destination.topicMatches && destination.eventTypesMatch && destination.otherDestinations === 0 ? "OK" : "MISMATCH";
}

export function projectConfigurationSet(input: {
  row: ConfigurationSetSnapshot;
  observation: ConfigurationSetObservation;
  observedAt: Date;
  now: Date;
}): { stale: boolean; patch: ConfigurationSetPatch } {
  const { row, observation, now } = input;
  // The observation must be about exactly this row's set.
  if (observation.name !== row.name || observation.profile !== row.profile) {
    return { stale: true, patch: { state: row.state } };
  }
  if (row.lastObservedAt && input.observedAt.getTime() < row.lastObservedAt.getTime()) {
    return { stale: true, patch: { state: row.state } };
  }
  // A call failed transiently, or the provisioner skipped the set (no SES tenant yet): keep the state.
  if (observation.outcome === "TRANSIENT" || observation.outcome === "SKIPPED") {
    return { stale: false, patch: { state: row.state, lastErrorCode: observation.errorCode } };
  }
  const patch: ConfigurationSetPatch = {
    state: row.state,
    observedExists: observation.exists,
    tagsOk: observation.tagsOk,
    sendingEnabled: observation.sendingEnabled,
    reputationMetricsEnabled: observation.reputationMetricsEnabled,
    eventDestinationState: destinationState(observation),
    associationPresent: observation.associationPresent,
    lastErrorCode: observation.errorCode,
    lastObservedAt: input.observedAt,
  };
  const drift = detectConfigurationSetDrift(observation);
  patch.driftCodes = [...drift];

  if (observation.outcome === "OK" && drift.length === 0) {
    patch.state = "READY";
    patch.readyAt = row.readyAt ?? now;
    patch.lastErrorCode = null;
    return { stale: false, patch };
  }
  if (WAS_READY.has(row.state)) {
    patch.state = "DRIFTED";
    if (!drift.length) patch.driftCodes = [observation.errorCode ?? "CONFIGURATION_SET_CHECK_FAILED"];
    return { stale: false, patch };
  }
  if (observation.outcome === "REVIEW_REQUIRED" || drift.some(code => !FIXABLE_BY_CREATION.has(code))) {
    patch.state = "REVIEW_REQUIRED";
    patch.lastErrorCode = observation.errorCode ?? drift.find(code => !FIXABLE_BY_CREATION.has(code)) ?? "REVIEW_REQUIRED";
    return { stale: false, patch };
  }
  if (observation.outcome === "FAILED") {
    patch.state = "FAILED";
    patch.lastErrorCode = observation.errorCode ?? "CONFIGURATION_SET_CREATE_FAILED";
    return { stale: false, patch };
  }
  patch.state = "PENDING";
  return { stale: false, patch };
}

export type EventSetOwnership = "PLATFORM" | "OWN_TENANT" | "OTHER_TENANT" | "SCOPE_MISMATCH" | "UNKNOWN_SET" | "NO_SET";

/**
 * For the CRM event projection (WP-J/WP-L; comm-projection.ts is not changed by WP-F): does an
 * inbox event's configuration set belong to the message it was matched to? A tenant message's event
 * must come from that workspace's own set (its SES tenant opaque id); a platform message's event
 * from a platform set. Anything else is quarantined by the caller.
 */
export function eventSetOwnership(configurationSet: string | null, message: { scope: "PLATFORM" } | { scope: "TENANT"; sesTenantOpaqueId: string | null }): EventSetOwnership {
  if (configurationSet === null) return "NO_SET";
  const set = classifyConfigurationSet(configurationSet);
  if (!set) return "UNKNOWN_SET";
  if (message.scope === "PLATFORM") return set.scope === "PLATFORM" ? "PLATFORM" : "SCOPE_MISMATCH";
  if (set.scope !== "TENANT") return "SCOPE_MISMATCH";
  return message.sesTenantOpaqueId !== null && set.tenantOpaqueId === message.sesTenantOpaqueId ? "OWN_TENANT" : "OTHER_TENANT";
}
