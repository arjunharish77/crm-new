// Communications P2 WP-M (P2_PLAN §7.9; spec §18 "Settings → Communications"; D16 shell): the guided
// "Email setup" checklist for one workspace. Pure and browser-safe: the server reads the facts
// (src/lib/server/comm-email-setup.ts) and this file turns them into items. Each item says what is
// missing and who fixes it: the workspace admin (client) or Unnatify (platform, Super Admin).
//
// Nothing here changes a setting. The checklist reads the same facts the send path and the WP-N
// routing readiness use, so it never says "done" for something the send path would refuse.

import type { CommunicationFeatureKey, CommunicationFeatureState } from "@/lib/communication-gates/registry";
import type { EmailRoutingState } from "@/lib/communication-routing/sources";
import type { SendingState } from "@/lib/communication-reputation/rules";

export type ChecklistStatus = "DONE" | "ACTION" | "WAITING" | "INFO" | "NOT_AVAILABLE";
export type ChecklistFixer = "CLIENT_ADMIN" | "PLATFORM" | "BOTH" | "NONE";
export type ChecklistKey = "features" | "domain" | "dmarc" | "configurationSets" | "sender" | "replyTo" | "postalAddress" | "credits" | "routing" | "reputation";

export type ChecklistItem = {
  key: ChecklistKey;
  label: string;
  status: ChecklistStatus;
  /** One sentence: what is in place, or what is missing. */
  summary: string;
  /** Stable codes for what is missing (empty when done). */
  missing: string[];
  fixedBy: ChecklistFixer;
  /** Where the workspace admin fixes it (null when only Unnatify can). */
  href: string | null;
  /** Required before Unnatify email can send for this workspace (Reply-To and routing are not). */
  required: boolean;
};

export type SenderCategoryKey = "TRANSACTIONAL" | "BUSINESS_COMMUNICATION" | "MARKETING";

export type EmailSetupFacts = {
  emergencyStop: boolean;
  tenantActive: boolean;
  features: Array<{ key: CommunicationFeatureKey; name: string; state: CommunicationFeatureState; trialEndsAt: string | null }>;
  sesTenant: { state: string; sendingStatus: string | null } | null;
  /** dmarc: what the last "Check now" on the domain found; UNKNOWN when nobody has checked, or the lookup failed. */
  domains: Array<{ displayDomain: string; state: string; lastErrorCode: string | null; dmarc?: "FOUND" | "MISSING" | "UNKNOWN" }>;
  configurationSets: { TX: string | null; MKT: string | null };
  senders: {
    active: number;
    /** Sender resolution for an automation per category: null = a usable default sender exists, else the refusal code. */
    byCategory: Record<SenderCategoryKey, string | null>;
  };
  replyTo: { sendersWithReplyTo: number; unusable: number; pendingConfirmations: number };
  /** supported=false: the workspace postal address field doesn't exist in this database yet. */
  postalAddress: { supported: boolean; set: boolean };
  credits: { account: boolean; price: boolean; availableNow: number | null; postpaidHeadroom: boolean };
  routing: { state: EmailRoutingState; canaryPercent: number; sesSince: string | null; legacyRollbackUntil: string | null };
  /** supported=false: the reputation tables don't exist in this database yet. */
  reputation: { supported: boolean; state: SendingState; observedState: SendingState; domainsNeedingAttention: number; mode: "OBSERVE" | "ENFORCE" };
};

const HREF = {
  // Communications › Domains / Senders (moved from Settings by P3 WP-3O; the old addresses redirect).
  domains: "/dashboard/communications/domains",
  senders: "/dashboard/communications/senders",
  preferences: "/dashboard/settings/messaging/email-preferences",
  credits: "/dashboard/settings/messaging/email-credits",
} as const;

const ON = new Set<CommunicationFeatureState>(["ON", "TRIAL"]);
const CATEGORY_LABEL: Record<SenderCategoryKey, string> = { TRANSACTIONAL: "transactional", BUSINESS_COMMUNICATION: "business", MARKETING: "marketing" };

function featureItem(f: EmailSetupFacts): ChecklistItem {
  const base = { key: "features" as const, label: "Email features", href: null, required: true };
  if (f.emergencyStop) return { ...base, status: "ACTION", summary: "Unnatify has paused all workspace email for now. Nothing is lost; sending continues when the pause ends.", missing: ["COMMUNICATIONS_PAUSED"], fixedBy: "PLATFORM" };
  if (!f.tenantActive) return { ...base, status: "ACTION", summary: "This workspace isn't active, so it can't send email.", missing: ["TENANT_INACTIVE"], fixedBy: "PLATFORM" };
  const state = (key: CommunicationFeatureKey) => f.features.find(item => item.key === key)?.state ?? "OFF";
  const missing: string[] = [];
  if (!ON.has(state("COMMUNICATIONS_EMAIL_DOMAINS"))) missing.push("FEATURE_OFF_COMMUNICATIONS_EMAIL_DOMAINS");
  if (!ON.has(state("COMMUNICATIONS_EMAIL"))) missing.push(state("COMMUNICATIONS_EMAIL") === "TRIAL_EXPIRED" ? "TRIAL_EXPIRED_COMMUNICATIONS_EMAIL" : "FEATURE_OFF_COMMUNICATIONS_EMAIL");
  if (missing.length) {
    return { ...base, status: "ACTION", summary: "Unnatify needs to switch on Email domains and Email through Unnatify for this workspace.", missing, fixedBy: "PLATFORM" };
  }
  const trial = f.features.find(item => item.key === "COMMUNICATIONS_EMAIL" && item.state === "TRIAL");
  const on = f.features.filter(item => ON.has(item.state)).map(item => item.name);
  return { ...base, status: "DONE", summary: `${trial ? `On as a trial${trial.trialEndsAt ? ` until ${trial.trialEndsAt.slice(0, 10)}` : ""}` : "On"}: ${on.join(", ")}.`, missing: [], fixedBy: "NONE" };
}

const DOMAIN_WAITING_PLATFORM = new Set(["REQUESTED", "PROVISIONING"]);
const DOMAIN_PLATFORM_FIX = new Set(["FAILED", "REVIEW_REQUIRED", "DRIFTED"]);

function domainItem(f: EmailSetupFacts): ChecklistItem {
  const base = { key: "domain" as const, label: "Sending domain verified", href: HREF.domains, required: true };
  const live = f.domains.filter(d => d.state !== "REMOVED" && d.state !== "REMOVAL_REQUESTED");
  const verified = live.filter(d => d.state === "VERIFIED");
  const domainsOn = ON.has(f.features.find(item => item.key === "COMMUNICATIONS_EMAIL_DOMAINS")?.state ?? "OFF");
  if (verified.length) {
    if (!f.sesTenant || f.sesTenant.state !== "ACTIVE" || f.sesTenant.sendingStatus !== "ENABLED") {
      return { ...base, status: "ACTION", summary: `${verified.map(d => d.displayDomain).join(", ")} is verified, but sending isn't switched on for this workspace at our email service yet.`, missing: ["SES_TENANT_NOT_ENABLED"], fixedBy: "PLATFORM", href: null };
    }
    return { ...base, status: "DONE", summary: `Verified: ${verified.map(d => d.displayDomain).join(", ")}.`, missing: [], fixedBy: "NONE" };
  }
  if (!live.length) {
    return domainsOn
      ? { ...base, status: "ACTION", summary: "Add the domain your emails will come from, then add the DNS records the wizard shows.", missing: ["NO_DOMAIN"], fixedBy: "CLIENT_ADMIN" }
      : { ...base, status: "ACTION", summary: "Unnatify needs to switch on Email domains before you can add a domain.", missing: ["FEATURE_OFF_COMMUNICATIONS_EMAIL_DOMAINS"], fixedBy: "PLATFORM", href: null };
  }
  const awaiting = live.filter(d => d.state === "AWAITING_DNS" || d.state === "VERIFICATION_TIMED_OUT");
  if (awaiting.length) {
    return { ...base, status: "ACTION", summary: `Add the DNS records for ${awaiting.map(d => d.displayDomain).join(", ")} at your DNS provider, then check again. DNS changes can take up to 72 hours.`, missing: awaiting.map(d => `DNS_PENDING:${d.state}`), fixedBy: "CLIENT_ADMIN" };
  }
  if (live.some(d => DOMAIN_PLATFORM_FIX.has(d.state))) {
    return { ...base, status: "ACTION", summary: "Setting up your domain at our email service needs attention from Unnatify.", missing: live.filter(d => DOMAIN_PLATFORM_FIX.has(d.state)).map(d => `DOMAIN_${d.state}${d.lastErrorCode ? `:${d.lastErrorCode}` : ""}`), fixedBy: "PLATFORM", href: null };
  }
  if (live.some(d => DOMAIN_WAITING_PLATFORM.has(d.state))) {
    return { ...base, status: "WAITING", summary: "Unnatify is setting up your domain at our email service. The DNS records appear in the wizard when this is done.", missing: ["DOMAIN_PROVISIONING"], fixedBy: "PLATFORM" };
  }
  return { ...base, status: "ACTION", summary: "No domain is verified yet.", missing: ["DOMAIN_UNVERIFIED"], fixedBy: "BOTH" };
}

// Only for verified domains, and never required: sending works without it, but Gmail and Yahoo expect a
// DMARC record from senders of bulk email. The record is read when someone presses "Check now".
function dmarcItem(f: EmailSetupFacts): ChecklistItem | null {
  const verified = f.domains.filter(d => d.state === "VERIFIED");
  if (!verified.length) return null;
  const base = { key: "dmarc" as const, label: "DMARC record", href: HREF.domains, required: false };
  const names = (list: typeof verified) => list.map(d => d.displayDomain).join(", ");
  const without = verified.filter(d => d.dmarc === "MISSING");
  if (without.length) {
    return { ...base, status: "ACTION", summary: `${names(without)} had no DMARC record when last checked. Gmail and Yahoo expect one from senders of bulk email, so messages can land in spam. Ask whoever manages your DNS to add one, then open the domain and choose Check now.`, missing: ["DMARC_MISSING"], fixedBy: "CLIENT_ADMIN" };
  }
  const unknown = verified.filter(d => d.dmarc !== "FOUND");
  if (unknown.length) return { ...base, status: "INFO", summary: `Not checked yet for ${names(unknown)}. Open the domain and choose Check now.`, missing: [], fixedBy: "CLIENT_ADMIN" };
  return { ...base, status: "DONE", summary: `Found for ${names(verified)}.`, missing: [], fixedBy: "NONE" };
}

function configurationSetItem(f: EmailSetupFacts): ChecklistItem {
  const base = { key: "configurationSets" as const, label: "Delivery tracking ready", href: null, required: true };
  const { TX, MKT } = f.configurationSets;
  if (TX === "READY" && MKT === "READY") return { ...base, status: "DONE", summary: "Delivery and bounce tracking is set up for transactional and marketing email.", missing: [], fixedBy: "NONE" };
  const missing = ([["TX", TX], ["MKT", MKT]] as const).filter(([, state]) => state !== "READY").map(([profile, state]) => `CONFIGURATION_SET_${profile}_${state ?? "MISSING"}`);
  const broken = [TX, MKT].some(state => state === "DRIFTED" || state === "REVIEW_REQUIRED" || state === "FAILED");
  if (broken) return { ...base, status: "ACTION", summary: "Delivery tracking at our email service needs attention from Unnatify.", missing, fixedBy: "PLATFORM" };
  return { ...base, status: "WAITING", summary: f.sesTenant ? "Unnatify is setting up delivery tracking for this workspace." : "Unnatify sets up delivery tracking after your domain is added.", missing, fixedBy: "PLATFORM" };
}

function senderItem(f: EmailSetupFacts): ChecklistItem {
  const base = { key: "sender" as const, label: "A sender exists", href: HREF.senders, required: true, fixedBy: "CLIENT_ADMIN" as const };
  if (f.senders.active === 0) return { ...base, status: "ACTION", summary: "Add a sender address on your verified domain (for example news@ or support@) and make it the default.", missing: ["NO_SENDER"] };
  const categories = Object.keys(CATEGORY_LABEL) as SenderCategoryKey[];
  const missing = categories.filter(category => f.senders.byCategory[category] !== null);
  if (!missing.length) return { ...base, status: "DONE", summary: `${f.senders.active} active sender${f.senders.active === 1 ? "" : "s"}, with a usable default for every kind of email.`, missing: [], fixedBy: "NONE" };
  return {
    ...base,
    status: "ACTION",
    summary: `No usable default sender for ${missing.map(category => CATEGORY_LABEL[category]).join(", ")} email. Set a default sender for each kind of email and allow automations to use it.`,
    missing: missing.map(category => `${category}:${f.senders.byCategory[category]}`),
  };
}

function replyToItem(f: EmailSetupFacts): ChecklistItem {
  const base = { key: "replyTo" as const, label: "Reply-To", href: HREF.senders, required: false };
  if (f.replyTo.unusable > 0) {
    return { ...base, status: "ACTION", summary: `${f.replyTo.unusable} sender${f.replyTo.unusable === 1 ? " has" : "s have"} a Reply-To mailbox that isn't confirmed; those senders can't send until it is confirmed or removed.`, missing: ["REPLY_TO_UNVERIFIED"], fixedBy: "CLIENT_ADMIN" };
  }
  if (f.replyTo.pendingConfirmations > 0) {
    return { ...base, status: "WAITING", summary: `${f.replyTo.pendingConfirmations} Reply-To mailbox${f.replyTo.pendingConfirmations === 1 ? " is" : "es are"} waiting for its confirmation link to be opened.`, missing: ["REPLY_TO_PENDING"], fixedBy: "CLIENT_ADMIN" };
  }
  if (f.replyTo.sendersWithReplyTo === 0) return { ...base, status: "INFO", summary: "Optional. Without a Reply-To, replies go to the sender address.", missing: [], fixedBy: "NONE" };
  return { ...base, status: "DONE", summary: `Set and usable on ${f.replyTo.sendersWithReplyTo} sender${f.replyTo.sendersWithReplyTo === 1 ? "" : "s"}.`, missing: [], fixedBy: "NONE" };
}

function postalItem(f: EmailSetupFacts): ChecklistItem {
  const base = { key: "postalAddress" as const, label: "Postal address for marketing email", href: HREF.preferences, required: true };
  if (!f.postalAddress.supported) return { ...base, status: "NOT_AVAILABLE", summary: "Pending: the postal address setting isn't available in this workspace yet.", missing: ["POSTAL_ADDRESS_FIELD_PENDING"], fixedBy: "PLATFORM", href: null };
  if (!f.postalAddress.set) return { ...base, status: "ACTION", summary: "Add your organisation's postal address. Marketing emails print it in the footer and can't be sent without it.", missing: ["POSTAL_ADDRESS_REQUIRED"], fixedBy: "CLIENT_ADMIN" };
  return { ...base, status: "DONE", summary: "Set.", missing: [], fixedBy: "NONE" };
}

function creditItem(f: EmailSetupFacts): ChecklistItem {
  const base = { key: "credits" as const, label: "Credits and price", href: HREF.credits, required: true, fixedBy: "PLATFORM" as const };
  if (!f.credits.account) return { ...base, status: "ACTION", summary: "Unnatify needs to set up email credits for this workspace.", missing: ["CREDIT_ACCOUNT_MISSING"] };
  if (!f.credits.price) return { ...base, status: "ACTION", summary: "Unnatify needs to set the email price for this workspace.", missing: ["PRICE_NOT_CONFIGURED"] };
  if ((f.credits.availableNow ?? 0) < 1 && !f.credits.postpaidHeadroom) return { ...base, status: "ACTION", summary: "No email credits are available. Contact Unnatify to add credits.", missing: ["NO_CREDITS_AVAILABLE"] };
  return { ...base, status: "DONE", summary: `${(f.credits.availableNow ?? 0).toLocaleString("en-IN")} credits available now${f.credits.postpaidHeadroom ? ", plus postpaid" : ""}.`, missing: [], fixedBy: "NONE" };
}

function routingItem(f: EmailSetupFacts): ChecklistItem {
  const base = { key: "routing" as const, label: "Email route", href: null, required: false, fixedBy: "PLATFORM" as const, missing: [] as string[] };
  switch (f.routing.state) {
    case "SES_CANARY":
      return { ...base, status: "INFO", summary: `Trial: ${f.routing.canaryPercent}% of email (and any chosen users or sources) goes through Unnatify email; the rest uses your own connector.` };
    case "SES":
      return { ...base, status: "DONE", summary: `All email goes through Unnatify email${f.routing.legacyRollbackUntil ? `; Unnatify can move back to your own connector until ${f.routing.legacyRollbackUntil.slice(0, 10)}` : ""}.`, fixedBy: "NONE" };
    case "BLOCKED":
      return { ...base, status: "DONE", summary: "All email goes through Unnatify email. Your own email connector is switched off.", fixedBy: "NONE" };
    default:
      return { ...base, status: "INFO", summary: "Email still goes through your own connector (legacy). Unnatify moves the workspace to Unnatify email once the items above are done." };
  }
}

const REPUTATION_TEXT: Record<SendingState, string> = {
  NORMAL: "Bounce and complaint rates are within the limits.",
  WARNED: "Bounce or complaint rates are close to the limit. Remove addresses that bounce and only email people who asked for it.",
  RESTRICTED: "Marketing email is held because of high bounce or complaint rates. Transactional and business email continue. Only Unnatify can lift this.",
  PAUSED: "All email is paused because of high bounce or complaint rates. Only Unnatify can lift this.",
};

function reputationItem(f: EmailSetupFacts): ChecklistItem {
  const base = { key: "reputation" as const, label: "Sending reputation", href: null, required: true };
  if (!f.reputation.supported) return { ...base, status: "NOT_AVAILABLE", summary: "Reputation tracking isn't available in this workspace yet.", missing: [], fixedBy: "NONE" };
  const domainNote = f.reputation.domainsNeedingAttention ? ` ${f.reputation.domainsNeedingAttention} sending domain${f.reputation.domainsNeedingAttention === 1 ? " needs" : "s need"} attention.` : "";
  const state = f.reputation.state;
  if (state === "NORMAL") {
    // Observe mode: say what enforcement would do only as a warning, never "you were paused" (WP-3K rule).
    if (f.reputation.observedState !== "NORMAL" || f.reputation.domainsNeedingAttention) {
      return { ...base, status: "ACTION", summary: `${REPUTATION_TEXT.WARNED}${domainNote}`, missing: ["REPUTATION_WARNING"], fixedBy: "CLIENT_ADMIN" };
    }
    return { ...base, status: "DONE", summary: REPUTATION_TEXT.NORMAL, missing: [], fixedBy: "NONE" };
  }
  if (state === "WARNED") return { ...base, status: "ACTION", summary: `${REPUTATION_TEXT.WARNED}${domainNote}`, missing: ["REPUTATION_WARNED"], fixedBy: "CLIENT_ADMIN" };
  return { ...base, status: "ACTION", summary: `${REPUTATION_TEXT[state]}${domainNote}`, missing: [`REPUTATION_${state}`], fixedBy: "BOTH" };
}

export function evaluateEmailSetupChecklist(facts: EmailSetupFacts): { items: ChecklistItem[]; progress: { done: number; required: number }; readyToSend: boolean } {
  const items = [
    featureItem(facts),
    domainItem(facts),
    dmarcItem(facts),
    configurationSetItem(facts),
    senderItem(facts),
    replyToItem(facts),
    postalItem(facts),
    creditItem(facts),
    reputationItem(facts),
    routingItem(facts),
  ].filter((item): item is ChecklistItem => item !== null);
  const required = items.filter(item => item.required);
  const done = required.filter(item => item.status === "DONE").length;
  // NOT_AVAILABLE postal address: the send path can't refuse what doesn't exist yet, so it doesn't block.
  const readyToSend = required.every(item => item.status === "DONE" || (item.key === "postalAddress" && item.status === "NOT_AVAILABLE") || (item.key === "reputation" && item.status === "NOT_AVAILABLE"));
  return { items, progress: { done, required: required.length }, readyToSend };
}
