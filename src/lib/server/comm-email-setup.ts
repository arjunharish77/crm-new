import { withTransaction, type TransactionClient } from "@/lib/db/transaction";
import { COMMUNICATION_FEATURES, featureStateFromSnapshot } from "@/lib/communication-gates/registry";
import { evaluateReadiness } from "@/lib/communication-routing/email-routing";
import { normalizeSendingState } from "@/lib/communication-reputation/rules";
import { replyToUsable } from "@/lib/communication-senders/resolve";
import { evaluateEmailSetupChecklist, type EmailSetupFacts } from "@/lib/communication-reports/setup-checklist";
import { loadTenantCommunicationGateSnapshot } from "@/lib/server/comm-gates";
import { loadEmailRoutingReadinessFacts } from "@/lib/server/comm-email-routing";
import { readEmailRouting } from "@/lib/server/comm-email-routing-read";
import { loadSenderSnapshot } from "@/lib/server/comm-senders";
import { getAvailableCreditsNow } from "@/lib/server/comm-credit-admin";
import { reputationMode } from "@/lib/server/comm-reputation";

// Communications P2 WP-M (P2_PLAN §7.9; spec §18; D16 shell): the facts behind Settings › Messaging ›
// Email setup, the guided checklist (rules: src/lib/communication-reports/setup-checklist.ts).
//
// Tenant Admins only (the route checks; checked again here). The workspace always comes from the
// session. Read only: one tenant transaction (app.tenant_id; the restricted login under
// ENFORCE_TENANT_RLS). The routing readiness is the WP-N function itself, so the checklist and the
// Super Admin "move to SES" button can't disagree. Tables a later migration adds (the postal address,
// the reputation state) are read only when they exist; otherwise the item says "pending".
// Never returned: sender or Reply-To addresses of other people, tokens, internal error text.

export type EmailSetupActor = { id: string; tenantId: string | null; roleId?: string | null; isTenantAdmin?: boolean | null; isPlatformAdmin?: boolean | null; isPartner?: boolean | null };

export class EmailSetupError extends Error {
  constructor(readonly code: "FORBIDDEN" | "TENANT_REQUIRED") {
    super(code);
    this.name = "EmailSetupError";
  }
}

const iso = (value: unknown) => (value ? new Date(value as string).toISOString() : null);

async function relationExists(tx: TransactionClient, name: string) {
  return (await tx.query<{ ok: boolean }>(`select to_regclass($1) is not null as ok`, [name])).rows[0]?.ok === true;
}

async function columnExists(tx: TransactionClient, table: string, column: string) {
  return (await tx.query<{ ok: boolean }>(
    `select exists (select 1 from pg_attribute where attrelid = to_regclass($1) and attname = $2 and not attisdropped) as ok`, [`public."${table}"`, column])).rows[0]?.ok === true;
}

/** All checklist facts for one workspace, on the caller's tenant-scoped transaction. */
export async function loadEmailSetupFacts(tx: TransactionClient, tenantId: string, now: Date): Promise<{ facts: EmailSetupFacts; readiness: ReturnType<typeof evaluateReadiness> }> {
  const snapshot = await loadTenantCommunicationGateSnapshot(tx, tenantId);
  const readinessFacts = await loadEmailRoutingReadinessFacts(tx, tenantId, now);
  const sesTenant = (await tx.query<{ state: string; sendingStatus: string | null }>(
    `select state, "sendingStatus" from "CommunicationSesTenant" where "tenantId" = $1 order by "createdAt" desc limit 1`, [tenantId])).rows[0] ?? null;
  const domains = (await tx.query<{ displayDomain: string; state: string; lastErrorCode: string | null; dmarc: "FOUND" | "MISSING" | "UNKNOWN" }>(
    `select "displayDomain", state, "lastErrorCode",
            case "dnsAdvisory" -> 'dmarc' ->> 'found' when 'true' then 'FOUND' when 'false' then 'MISSING' else 'UNKNOWN' end as dmarc from "CommunicationDomain" where "tenantId" = $1 and state <> 'REMOVED' order by "createdAt" asc limit 50`, [tenantId])).rows;

  const senders = await loadSenderSnapshot(tx, tenantId);
  const active = senders.senders.filter(sender => sender.status === "ACTIVE");
  const withReplyTo = active.filter(sender => !!sender.replyToAddress);
  const unusable = withReplyTo.filter(sender => !replyToUsable(sender.replyToAddress, senders as never)).length;
  const pendingConfirmations = (await tx.query<{ n: number }>(
    `select count(*)::int as n from "CommunicationReplyToAddress" where "tenantId" = $1 and state = 'PENDING' and "tokenExpiresAt" > now()`, [tenantId])).rows[0]?.n ?? 0;

  // The postal address field (owner decision 14 Dec 2026, migration 0197). Read it if it exists.
  const postalSupported = await columnExists(tx, "CommunicationPreferenceSettings", "postalAddress");
  const postalSet = postalSupported
    ? ((await tx.query<{ set: boolean }>(
      `select coalesce(btrim("postalAddress"), '') <> '' as set from "CommunicationPreferenceSettings" where "tenantId" = $1`, [tenantId])).rows[0]?.set === true)
    : false;

  const routing = await readEmailRouting(tx, tenantId);
  const availableNow = readinessFacts.credits.account ? await getAvailableCreditsNow(tx, tenantId) : null;

  const reputationSupported = await relationExists(tx, 'public."CommunicationSendingState"');
  let reputation: EmailSetupFacts["reputation"] = { supported: false, state: "NORMAL", observedState: "NORMAL", domainsNeedingAttention: 0, mode: reputationMode() };
  if (reputationSupported) {
    const rows = (await tx.query<{ scope: string; state: string; observedState: string }>(
      `select scope, state, "observedState" from "CommunicationSendingState" where "tenantId" = $1`, [tenantId])).rows;
    const tenantRow = rows.find(row => row.scope === "TENANT");
    reputation = {
      supported: true,
      state: normalizeSendingState(tenantRow?.state ?? "NORMAL"),
      observedState: normalizeSendingState(tenantRow?.observedState ?? "NORMAL"),
      domainsNeedingAttention: rows.filter(row => row.scope === "DOMAIN" && (row.state !== "NORMAL" || row.observedState !== "NORMAL")).length,
      mode: reputationMode(),
    };
  }

  const facts: EmailSetupFacts = {
    emergencyStop: snapshot.emergencyStop,
    tenantActive: snapshot.tenantStatus === null ? false : snapshot.tenantStatus === "ACTIVE",
    features: COMMUNICATION_FEATURES.map(feature => {
      const row = feature.storage === "MODULE" ? snapshot.entitlements[feature.key] : null;
      return {
        key: feature.key,
        name: feature.name,
        state: featureStateFromSnapshot(snapshot, feature.key, now),
        trialEndsAt: row?.status === "TRIAL" && row.trialEndsAt ? iso(row.trialEndsAt) : null,
      };
    }),
    sesTenant,
    domains,
    configurationSets: readinessFacts.configurationSets,
    senders: { active: active.length, byCategory: readinessFacts.senders },
    replyTo: { sendersWithReplyTo: withReplyTo.length, unusable, pendingConfirmations },
    postalAddress: { supported: postalSupported, set: postalSet },
    credits: { account: readinessFacts.credits.account, price: readinessFacts.credits.price, availableNow, postpaidHeadroom: readinessFacts.credits.postpaidHeadroom },
    routing: { state: routing.state, canaryPercent: routing.canaryPercent, sesSince: iso(routing.sesSince), legacyRollbackUntil: iso(routing.legacyRollbackUntil) },
    reputation,
  };
  return { facts, readiness: evaluateReadiness(readinessFacts) };
}

export async function getEmailSetupForTenant(actor: EmailSetupActor) {
  if (!actor?.tenantId) throw new EmailSetupError("TENANT_REQUIRED");
  if (actor.isPartner || !(actor.isTenantAdmin || actor.isPlatformAdmin)) throw new EmailSetupError("FORBIDDEN");
  const tenantId = actor.tenantId;
  return withTransaction({ id: actor.id, tenantId, roleId: actor.roleId ?? null }, async tx => {
    const now = (await tx.query<{ now: Date }>("select now() as now")).rows[0].now;
    const { facts, readiness } = await loadEmailSetupFacts(tx, tenantId, now);
    const checklist = evaluateEmailSetupChecklist(facts);
    return {
      generatedAt: now.toISOString(),
      ...checklist,
      // What Unnatify still needs before it can move this workspace's email to Unnatify email (WP-N).
      routingReadiness: { ready: readiness.ready, blockers: readiness.blockers, warnings: readiness.warnings },
    };
  });
}
