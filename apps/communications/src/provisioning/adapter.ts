import {
  classifyConfigurationSet,
  CONFIGURATION_SET_EVENT_DESTINATION_NAME,
  CONFIGURATION_SET_EVENT_TYPES,
  EVENTS_TOPIC_ARN,
  eventTypesMatch,
  TENANT_CONFIGURATION_SET_PROFILES,
  tenantConfigurationSetName,
  type TenantConfigurationSetProfile,
} from "../../../../packages/communication-contracts/src/configuration-sets";
import {
  DKIM_RESTARTABLE_STATUSES,
  isPlatformDomain,
  isPlatformSesName,
  PROVISIONING_REGION,
  SES_TENANT_NAME,
  type ConfigurationSetObservation,
  type DkimRestartMode,
  type ProvisioningTarget,
} from "../../../../packages/communication-contracts/src/provisioning";
import { checkDkimRecords, createSystemCnameResolver, type CnameResolver } from "./dkim-dns";
import { backoffMs, mapSesError, ProvisioningStepError } from "./errors";
import type { SesConfigurationSetView, SesEventDestinationView, SesIdentityView, SesProvisioningApi, SesTag, SesTenantView } from "./ses-client";

// P2 domain-setup slice (p2-1 §7.2, task 1.4; engineering choice E4): each provisioning step is an
// idempotent "ensure": read first, create only if absent, and reuse only what carries OUR tags for
// THIS workspace's opaque id. Anything else is REVIEW_REQUIRED and nothing is changed. A crash
// between a create and the report is safe: the next attempt reads first and reuses.
//
// Refused before any call: another region, a name outside unnatify-prod-tenant-<12>, any platform
// SES name, any domain at or under unnatify.com, a MAIL FROM name outside the domain, and an ARN in
// another account. There is no delete, send or untag anywhere in this module or its API.
//
// P2 WP-F (p2-1 task 1.5): the workspace's two configuration sets, unnatify-prod-tenant-<opaque>-tx
// and -mkt, each with reputation metrics on, sending enabled, our tags, ONE enabled event destination
// `crm-email-events` to the configured SNS topic with exactly the seven P1 event types, and an
// association with the workspace's SES tenant. Same "ensure" rules: read first, create only what is
// missing and only when the CRM asks for the first creation (claim `ensureConfigurationSets`), never
// adopt a set without our tags, never update or delete anything. A configuration-set problem is
// reported per set and never fails the domain's job.
//
// DKIM verification restart (owner approval 14 Dec 2026, G-W6): `restartDkimIfNeeded` reads the
// identity first and calls PutEmailIdentityDkimAttributes (SigningEnabled=true) only when SES shows
// DKIM FAILED or TEMPORARY_FAILURE on an identity with OUR tags, and, for a scheduled restart, only
// when every DKIM CNAME now resolves to SES's value. PENDING or SUCCESS: nothing is called. It never
// deletes or re-creates the identity; the CRM bounds how often it is asked (once per 6 h per domain).

export type StepResult = "CREATED" | "REUSED" | "UPDATED" | "SKIPPED" | "FAILED";
export type StepRecord = {
  step:
    | "ENSURE_TENANT"
    | "ENSURE_IDENTITY"
    | "ENSURE_MAIL_FROM"
    | "ENSURE_ASSOCIATION"
    | "READ_IDENTITY"
    | "REPAIR"
    | "ENSURE_CONFIGURATION_SET"
    | "ENSURE_EVENT_DESTINATION"
    | "ENSURE_CONFIGURATION_SET_ASSOCIATION"
    | "READ_CONFIGURATION_SET"
    | "RESTART_DKIM";
  result: StepResult;
  code?: string;
};

export type CallBudget = { take(): Promise<void> };

export type AdapterOptions = {
  api: SesProvisioningApi;
  expectedAccountId: string;
  budget?: CallBudget;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** Tries per call for transient errors (default 3), each after a jittered backoff. */
  attempts?: number;
  /**
   * WP-F: the SNS topic the tenant configuration sets publish to. Null/absent: configuration sets are
   * neither read nor created (COMM_TENANT_CONFIGURATION_SETS_ENABLED=false).
   */
  configurationSets?: { topicArn: string } | null;
  /** DKIM restart: the CNAME resolver for the scheduled (IF_DKIM_RECORDS_FOUND) check. Default: system DNS. */
  dkimResolver?: CnameResolver;
};

export function expectedTags(target: Pick<ProvisioningTarget, "tenantOpaqueId">): SesTag[] {
  // Never a CRM tenant id, slug, name or address (p2-1 task 1.4).
  return [
    { key: "Project", value: "Unnatify" },
    { key: "Environment", value: "prod" },
    { key: "ManagedBy", value: "communications" },
    { key: "CrmTenant", value: target.tenantOpaqueId },
  ];
}

export function tagsMatch(actual: readonly SesTag[], expected: readonly SesTag[]) {
  return expected.every(tag => actual.some(candidate => candidate.key === tag.key && candidate.value === tag.value));
}

export function arnAccount(arn: string | null): string | null {
  const match = arn ? /^arn:aws:ses:([a-z0-9-]+):([0-9]{12}):/.exec(arn) : null;
  return match ? match[2] : null;
}

export function arnRegion(arn: string | null): string | null {
  const match = arn ? /^arn:aws:ses:([a-z0-9-]+):([0-9]{12}):/.exec(arn) : null;
  return match ? match[1] : null;
}

export function identityArnFor(target: Pick<ProvisioningTarget, "domain">, accountId: string) {
  return `arn:aws:ses:${PROVISIONING_REGION}:${accountId}:identity/${target.domain}`;
}

export function configurationSetArnFor(name: string, accountId: string) {
  return `arn:aws:ses:${PROVISIONING_REGION}:${accountId}:configuration-set/${name}`;
}

/** The workspace's own set name for a profile; refuses anything that is not exactly that tenant's set. */
export function tenantSetNameFor(target: Pick<ProvisioningTarget, "tenantOpaqueId">, profile: TenantConfigurationSetProfile): string {
  const name = tenantConfigurationSetName(target.tenantOpaqueId, profile);
  const scope = classifyConfigurationSet(name);
  if (!scope || scope.scope !== "TENANT" || scope.tenantOpaqueId !== target.tenantOpaqueId || isPlatformSesName(name)) {
    throw new ProvisioningStepError("PLATFORM_RESOURCE_REFUSED", "FAILED");
  }
  return name;
}

/** The topic must be an SNS topic in ap-south-1 in the expected account. Throws on anything else. */
export function assertEventsTopic(topicArn: string, expectedAccountId: string) {
  const match = EVENTS_TOPIC_ARN.exec(topicArn);
  if (!match || match[1] !== expectedAccountId) throw new Error("EVENTS_TOPIC_NOT_ALLOWED");
}

/** Every refusal that must happen before any AWS call. Throws FAILED with a stable code. */
export function refuseUnsafeTarget(target: ProvisioningTarget, expectedAccountId: string) {
  const fail = (code: string) => {
    throw new ProvisioningStepError(code, "FAILED");
  };
  if (target.region !== PROVISIONING_REGION) fail("REGION_NOT_ALLOWED");
  if (!/^[0-9]{12}$/.test(expectedAccountId) || target.awsAccountId !== expectedAccountId) fail("ACCOUNT_MISMATCH");
  if (!SES_TENANT_NAME.test(target.sesTenantName) || isPlatformSesName(target.sesTenantName)) fail("PLATFORM_RESOURCE_REFUSED");
  if (isPlatformDomain(target.domain) || isPlatformDomain(target.mailFromDomain)) fail("PLATFORM_DOMAIN_REFUSED");
  if (!target.mailFromDomain.endsWith(`.${target.domain}`)) fail("MAIL_FROM_OUTSIDE_DOMAIN");
  if (target.identityArn && (arnAccount(target.identityArn) !== expectedAccountId || arnRegion(target.identityArn) !== PROVISIONING_REGION)) fail("ACCOUNT_MISMATCH");
}

export function createProvisioningAdapter(options: AdapterOptions) {
  const { api, expectedAccountId } = options;
  const topicArn = options.configurationSets?.topicArn ?? null;
  if (topicArn !== null) assertEventsTopic(topicArn, expectedAccountId);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const random = options.random ?? Math.random;
  const attempts = Math.max(1, options.attempts ?? 3);

  /** One SES call under the budget, retried on transient errors; NotFound/AlreadyExists pass through. */
  async function call<T>(work: () => Promise<T>): Promise<T> {
    let lastCode = "SES_UNKNOWN_ERROR";
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) await sleep(backoffMs(attempt, random));
      await options.budget?.take();
      try {
        return await work();
      } catch (error) {
        const mapped = mapSesError(error);
        if (mapped.kind === "NOT_FOUND" || mapped.kind === "ALREADY_EXISTS") throw error;
        if (mapped.kind === "PERMANENT") throw new ProvisioningStepError(mapped.code, "FAILED");
        lastCode = mapped.code;
      }
    }
    throw new ProvisioningStepError(lastCode, "TRANSIENT", 60);
  }

  function checkTenantAccount(tenant: SesTenantView) {
    if (tenant.arn && (arnAccount(tenant.arn) !== expectedAccountId || arnRegion(tenant.arn) !== PROVISIONING_REGION)) {
      throw new ProvisioningStepError("ACCOUNT_MISMATCH", "FAILED");
    }
  }

  async function ensureTenant(target: ProvisioningTarget): Promise<{ tenant: SesTenantView; step: StepRecord }> {
    const tags = expectedTags(target);
    const reuse = (tenant: SesTenantView): { tenant: SesTenantView; step: StepRecord } => {
      if (!tagsMatch(tenant.tags, tags)) throw new ProvisioningStepError("SES_TENANT_NOT_OURS", "REVIEW_REQUIRED");
      checkTenantAccount(tenant);
      return { tenant, step: { step: "ENSURE_TENANT", result: "REUSED" } };
    };
    const existing = await call(() => api.getTenant(target.sesTenantName));
    if (existing) return reuse(existing);
    try {
      const created = await call(() => api.createTenant(target.sesTenantName, tags));
      checkTenantAccount(created);
      return { tenant: created, step: { step: "ENSURE_TENANT", result: "CREATED" } };
    } catch (error) {
      if (mapSesError(error).kind !== "ALREADY_EXISTS") throw error;
      const raced = await call(() => api.getTenant(target.sesTenantName));
      if (!raced) throw new ProvisioningStepError("SES_TENANT_NOT_VISIBLE", "TRANSIENT", 30);
      return reuse(raced);
    }
  }

  async function ensureIdentity(target: ProvisioningTarget): Promise<{ identity: SesIdentityView; step: StepRecord }> {
    const tags = expectedTags(target);
    const reuse = (identity: SesIdentityView, result: StepResult): { identity: SesIdentityView; step: StepRecord } => {
      // Never adopt an identity that isn't in the registry with our tags (P2_PLAN §6).
      if (!tagsMatch(identity.tags, tags)) throw new ProvisioningStepError("IDENTITY_NOT_OURS", "REVIEW_REQUIRED");
      return { identity, step: { step: "ENSURE_IDENTITY", result } };
    };
    const existing = await call(() => api.getEmailIdentity(target.domain));
    if (existing) return reuse(existing, "REUSED");
    let raced = false;
    try {
      await call(() => api.createEmailIdentity(target.domain, tags));
    } catch (error) {
      if (mapSesError(error).kind !== "ALREADY_EXISTS") throw error;
      raced = true;
    }
    const created = await call(() => api.getEmailIdentity(target.domain));
    if (!created) throw new ProvisioningStepError("IDENTITY_NOT_VISIBLE", "TRANSIENT", 30);
    return reuse(created, raced ? "REUSED" : "CREATED");
  }

  async function ensureMailFrom(target: ProvisioningTarget, identity: SesIdentityView): Promise<StepRecord> {
    if (identity.mailFromDomain === target.mailFromDomain && identity.behaviorOnMxFailure === "USE_DEFAULT_VALUE") {
      return { step: "ENSURE_MAIL_FROM", result: "SKIPPED" };
    }
    await call(() => api.putMailFrom(target.domain, target.mailFromDomain));
    return { step: "ENSURE_MAIL_FROM", result: "UPDATED" };
  }

  async function associationPresent(target: ProvisioningTarget, identityArn: string) {
    const arns = await call(() => api.listTenantResourceArns(target.sesTenantName));
    return arns.includes(identityArn);
  }

  async function ensureAssociation(target: ProvisioningTarget, identityArn: string): Promise<StepRecord> {
    if (await associationPresent(target, identityArn)) return { step: "ENSURE_ASSOCIATION", result: "REUSED" };
    try {
      await call(() => api.createTenantResourceAssociation(target.sesTenantName, identityArn));
    } catch (error) {
      if (mapSesError(error).kind !== "ALREADY_EXISTS") throw error;
    }
    // "Already associated" counts only after the list confirms it.
    if (!(await associationPresent(target, identityArn))) throw new ProvisioningStepError("ASSOCIATION_NOT_CONFIRMED", "TRANSIENT", 30);
    return { step: "ENSURE_ASSOCIATION", result: "CREATED" };
  }

  // ---------------------------------------------------------------- WP-F: configuration sets

  /** A per-set failure as a stable code; never thrown to the job. */
  function setFailure(error: unknown): { outcome: ConfigurationSetObservation["outcome"]; code: string } {
    if (error instanceof ProvisioningStepError) return { outcome: error.outcome, code: error.code };
    const mapped = mapSesError(error);
    return { outcome: mapped.kind === "PERMANENT" ? "FAILED" : "TRANSIENT", code: mapped.code };
  }

  /**
   * Reads (and, when `ensure`, creates what is missing of) the workspace's two configuration sets.
   * Returns null when configuration sets are disabled for this provisioner. Never throws for SES
   * errors: each set carries its own outcome and code, so the domain's job result is unaffected.
   */
  async function observeConfigurationSets(
    target: ProvisioningTarget,
    input: { tenant: SesTenantView | null; ensure: boolean },
  ): Promise<{ observations: ConfigurationSetObservation[]; steps: StepRecord[] } | null> {
    if (topicArn === null) return null;
    const steps: StepRecord[] = [];
    const observations: ConfigurationSetObservation[] = [];
    const tags = expectedTags(target);
    // Creating anything needs a SES tenant that is ours (tags) in our account.
    const tenantOurs = !!input.tenant && tagsMatch(input.tenant.tags, tags) && (!input.tenant.arn || (arnAccount(input.tenant.arn) === expectedAccountId && arnRegion(input.tenant.arn) === PROVISIONING_REGION));
    const mayCreate = input.ensure && tenantOurs;
    let associated: string[] | null = null;
    const listAssociations = async () => {
      associated = input.tenant ? await call(() => api.listTenantResourceArns(target.sesTenantName)) : null;
      return associated;
    };

    for (const profile of TENANT_CONFIGURATION_SET_PROFILES) {
      const name = tenantSetNameFor(target, profile);
      const arn = configurationSetArnFor(name, expectedAccountId);
      const observation: ConfigurationSetObservation = {
        name, profile, exists: false, tagsOk: false, sendingEnabled: null, reputationMetricsEnabled: null,
        eventDestination: null, associationPresent: null, errorCode: null, outcome: "OK",
      };
      try {
        // 1. The set.
        let view: SesConfigurationSetView | null = await call(() => api.getConfigurationSet(name));
        if (!view && mayCreate) {
          let raced = false;
          try {
            await call(() => api.createConfigurationSet(name, tags));
          } catch (error) {
            if (mapSesError(error).kind !== "ALREADY_EXISTS") throw error;
            raced = true;
          }
          view = await call(() => api.getConfigurationSet(name));
          if (!view) throw new ProvisioningStepError("CONFIGURATION_SET_NOT_VISIBLE", "TRANSIENT", 30);
          steps.push({ step: "ENSURE_CONFIGURATION_SET", result: raced ? "REUSED" : "CREATED" });
        } else if (input.ensure) {
          steps.push({ step: "ENSURE_CONFIGURATION_SET", result: view ? "REUSED" : "SKIPPED", ...(view ? {} : { code: tenantOurs ? "CONFIGURATION_SET_MISSING" : "SES_TENANT_NOT_READY" }) });
        } else {
          steps.push({ step: "READ_CONFIGURATION_SET", result: view ? "REUSED" : "FAILED", ...(view ? {} : { code: "CONFIGURATION_SET_MISSING" }) });
        }
        if (!view) {
          if (input.ensure && !tenantOurs) {
            observation.outcome = "SKIPPED";
            observation.errorCode = "SES_TENANT_NOT_READY";
          }
          observations.push(observation);
          continue;
        }
        observation.exists = true;
        observation.tagsOk = tagsMatch(view.tags, tags);
        observation.sendingEnabled = view.sendingEnabled;
        observation.reputationMetricsEnabled = view.reputationMetricsEnabled;
        // Never adopt or change a set without our tags (E4); it is still read for the drift report.
        const ours = observation.tagsOk;
        if (!ours) {
          observation.outcome = "REVIEW_REQUIRED";
          observation.errorCode = "CONFIGURATION_SET_NOT_OURS";
        }

        // 2. The event destination.
        let destinations: SesEventDestinationView[] = (await call(() => api.getConfigurationSetEventDestinations(name))) ?? [];
        let destination = destinations.find(entry => entry.name === CONFIGURATION_SET_EVENT_DESTINATION_NAME);
        if (!destination && mayCreate && ours) {
          let raced = false;
          try {
            await call(() => api.createConfigurationSetEventDestination(name, CONFIGURATION_SET_EVENT_DESTINATION_NAME, topicArn, CONFIGURATION_SET_EVENT_TYPES));
          } catch (error) {
            if (mapSesError(error).kind !== "ALREADY_EXISTS") throw error;
            raced = true;
          }
          destinations = (await call(() => api.getConfigurationSetEventDestinations(name))) ?? [];
          destination = destinations.find(entry => entry.name === CONFIGURATION_SET_EVENT_DESTINATION_NAME);
          if (!destination) throw new ProvisioningStepError("EVENT_DESTINATION_NOT_VISIBLE", "TRANSIENT", 30);
          steps.push({ step: "ENSURE_EVENT_DESTINATION", result: raced ? "REUSED" : "CREATED" });
        } else if (input.ensure) {
          steps.push({ step: "ENSURE_EVENT_DESTINATION", result: destination ? "REUSED" : "SKIPPED" });
        }
        observation.eventDestination = {
          present: !!destination,
          enabled: destination?.enabled === true,
          topicMatches: destination?.snsTopicArn === topicArn,
          eventTypesMatch: destination ? eventTypesMatch(destination.eventTypes) : false,
          otherDestinations: Math.min(20, destinations.filter(entry => entry.name !== CONFIGURATION_SET_EVENT_DESTINATION_NAME).length),
        };

        // 3. The association with the workspace's SES tenant (confirmed by the list, as for identities).
        if (input.tenant) {
          const arns: string[] = associated ?? (await listAssociations()) ?? [];
          let present = arns.includes(arn);
          if (!present && mayCreate && ours) {
            try {
              await call(() => api.createTenantResourceAssociation(target.sesTenantName, arn));
            } catch (error) {
              if (mapSesError(error).kind !== "ALREADY_EXISTS") throw error;
            }
            present = ((await listAssociations()) ?? []).includes(arn);
            if (!present) throw new ProvisioningStepError("ASSOCIATION_NOT_CONFIRMED", "TRANSIENT", 30);
            steps.push({ step: "ENSURE_CONFIGURATION_SET_ASSOCIATION", result: "CREATED" });
          } else if (input.ensure) {
            steps.push({ step: "ENSURE_CONFIGURATION_SET_ASSOCIATION", result: present ? "REUSED" : "SKIPPED" });
          }
          observation.associationPresent = present;
        }
      } catch (error) {
        const failure = setFailure(error);
        observation.outcome = failure.outcome === "OK" ? "FAILED" : failure.outcome;
        observation.errorCode = failure.code;
      }
      observations.push(observation);
    }
    return { observations, steps };
  }

  // ---------------------------------------------------------------- DKIM verification restart

  let dkimResolver: CnameResolver | null = options.dkimResolver ?? null;

  /**
   * Restarts DKIM verification when (and only when) SES shows FAILED / TEMPORARY_FAILURE on our own
   * identity; for IF_DKIM_RECORDS_FOUND the DKIM CNAMEs must also resolve to SES's values. Returns the
   * RESTART_DKIM step (UPDATED = PutEmailIdentityDkimAttributes was called; SKIPPED + code otherwise).
   * An SES error on the restart call itself propagates like any other step error.
   */
  async function restartDkimIfNeeded(target: ProvisioningTarget, mode: DkimRestartMode): Promise<StepRecord> {
    const skipped = (code: string): StepRecord => ({ step: "RESTART_DKIM", result: "SKIPPED", code });
    const current = await call(() => api.getEmailIdentity(target.domain));
    if (!current) return skipped("IDENTITY_MISSING");
    if (!tagsMatch(current.tags, expectedTags(target))) return skipped("IDENTITY_NOT_OURS");
    if (!current.dkimStatus || !DKIM_RESTARTABLE_STATUSES.includes(current.dkimStatus)) {
      return skipped(current.dkimStatus === "SUCCESS" ? "DKIM_ALREADY_VERIFIED" : "DKIM_NOT_FAILED");
    }
    if (mode === "IF_DKIM_RECORDS_FOUND") {
      dkimResolver ??= createSystemCnameResolver();
      const dns = await checkDkimRecords({ domain: target.domain, tokens: current.dkimTokens, signingHostedZone: current.signingHostedZone, resolver: dkimResolver });
      if (dns !== "FOUND") return skipped(dns === "NOT_FOUND" ? "DKIM_RECORDS_NOT_FOUND" : "DKIM_DNS_LOOKUP_FAILED");
    }
    await call(() => api.restartDkimVerification(target.domain));
    return { step: "RESTART_DKIM", result: "UPDATED" };
  }

  return {
    refuse: (target: ProvisioningTarget) => refuseUnsafeTarget(target, expectedAccountId),
    restartDkimIfNeeded,
    configurationSetsEnabled: topicArn !== null,
    observeConfigurationSets,
    ensureTenant,
    ensureIdentity,
    ensureMailFrom,
    ensureAssociation,
    associationPresent,
    readTenant: (target: ProvisioningTarget) => call(() => api.getTenant(target.sesTenantName)),
    readIdentity: (target: ProvisioningTarget) => call(() => api.getEmailIdentity(target.domain)),
    putMailFrom: (target: ProvisioningTarget) => call(() => api.putMailFrom(target.domain, target.mailFromDomain)),
    tagsOk: (identity: SesIdentityView, target: ProvisioningTarget) => tagsMatch(identity.tags, expectedTags(target)),
    identityArn: (target: ProvisioningTarget) => target.identityArn ?? identityArnFor(target, expectedAccountId),
  };
}

export type ProvisioningAdapter = ReturnType<typeof createProvisioningAdapter>;

/** A simple token budget: at most `perSecond` management calls each second (p2-1 §7.2). */
export function createCallBudget(perSecond: number, clock: () => number = Date.now, sleep: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms))): CallBudget {
  const interval = 1000 / Math.max(1, perSecond);
  let next = 0;
  return {
    async take() {
      const now = clock();
      const at = Math.max(now, next);
      next = at + interval;
      if (at > now) await sleep(at - now);
    },
  };
}
