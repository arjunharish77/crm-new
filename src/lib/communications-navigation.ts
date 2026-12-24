// Communications P3 WP-3O (P3-Q17): the Communications section of the main navigation. Campaigns (every
// channel since owner decision Q3, 23 Dec 2026), Templates, Senders, Domains, Reports and the Email setup
// checklist; Journeys and campaign costs stay under Marketing & automation.
//
// Visibility follows the same rules the APIs enforce, read from GET /api/communications/entitlements
// (feature keys + this person's Communications actions, WP-A registry). A section shows when its action is
// allowed, or refused only because sending is paused or restricted right now (setup and reading stay
// possible then). A refusal for a missing right or a switched-off feature hides it. Pure: the hook in
// src/hooks/use-communications-access.ts fetches the facts; tests call these functions directly.

export const COMMUNICATIONS_BASE = "/dashboard/communications";
/** One home for every email setting (owner, 24 Dec 2026): the Email page in Settings › Messaging & AI. */
export const EMAIL_SETTINGS_HREF = "/dashboard/settings/messaging/email";

export type CommunicationsSectionKey = "campaigns" | "templates" | "senders" | "domains" | "reports" | "setup";

export type CommunicationsSection = {
  key: CommunicationsSectionKey;
  title: string;
  /** Names in the main navigation must be unique (they key the list), so these say "Email" where needed. */
  navName: string;
  href: string;
  description: string;
};

export const COMMUNICATIONS_SECTIONS: readonly CommunicationsSection[] = [
  { key: "campaigns", title: "Campaigns", navName: "Campaigns", href: `${COMMUNICATIONS_BASE}/campaigns`, description: "Every email, WhatsApp and SMS campaign: create, review, schedule, send and follow each send." },
  { key: "templates", title: "Templates", navName: "Email templates", href: `${COMMUNICATIONS_BASE}/templates`, description: "Email templates built with drag-and-drop blocks, rich text or custom HTML." },
  // For people who aren't workspace admins: the senders they may use and their own personal sender.
  // Admins manage senders, domains and the rest in one place, Settings › Messaging & AI › Email ("Email setup" below).
  { key: "senders", title: "Senders", navName: "Email senders", href: `${COMMUNICATIONS_BASE}/senders`, description: "The sender addresses you can use, and your own personal sender." },
  { key: "reports", title: "Reports", navName: "Email reports", href: `${COMMUNICATIONS_BASE}/reports`, description: "Email delivery, credits and suppression reports, and campaign analytics." },
  { key: "setup", title: "Email setup", navName: "Email setup", href: EMAIL_SETTINGS_HREF, description: "What this workspace needs before it can send email, and every email setting: domains, senders, routing, credits and alerts." },
];

export type CommunicationsActionEntry = { allowed: boolean; code?: string };
export type CommunicationsEntitlements = {
  paused?: boolean;
  features?: Array<{ key: string; state: string }>;
  actions?: Record<string, CommunicationsActionEntry | undefined>;
};

/** Refusals that are about sending right now, not about whether the person may use the page. */
const TEMPORARY_REFUSALS = new Set([
  "COMMUNICATIONS_PAUSED",
  "REPUTATION_PAUSED",
  "REPUTATION_RESTRICTED",
  "DOMAIN_REPUTATION_PAUSED",
  "DOMAIN_REPUTATION_RESTRICTED",
]);

export function actionUsable(entitlements: CommunicationsEntitlements | null | undefined, action: string): boolean {
  const entry = entitlements?.actions?.[action];
  if (!entry) return false;
  return entry.allowed === true || (!!entry.code && TEMPORARY_REFUSALS.has(entry.code));
}

export function featureOn(entitlements: CommunicationsEntitlements | null | undefined, key: string): boolean {
  const state = entitlements?.features?.find((feature) => feature.key === key)?.state;
  return state === "ON" || state === "TRIAL";
}

export type CommunicationsAccessContext = {
  isTenantAdmin: boolean;
  /** The MARKETING module (campaign routes require it, like the rest of marketing). */
  marketingEnabled: boolean;
};

export type CommunicationsAccess = Record<CommunicationsSectionKey, boolean> & {
  campaignManage: boolean;
  campaignApprove: boolean;
};

export const NO_COMMUNICATIONS_ACCESS: CommunicationsAccess = {
  campaigns: false, templates: false, senders: false, domains: false, reports: false, setup: false, campaignManage: false, campaignApprove: false,
};

export function communicationsAccess(entitlements: CommunicationsEntitlements | null | undefined, context: CommunicationsAccessContext): CommunicationsAccess {
  if (!entitlements) return NO_COMMUNICATIONS_ACCESS;
  const campaignManage = context.marketingEnabled && actionUsable(entitlements, "communication.campaign.manage");
  const campaignApprove = context.marketingEnabled && actionUsable(entitlements, "communication.campaign.approve");
  const campaigns = campaignManage || campaignApprove;
  const domainsOn = featureOn(entitlements, "COMMUNICATIONS_EMAIL_DOMAINS");
  const emailOn = featureOn(entitlements, "COMMUNICATIONS_EMAIL");
  return {
    campaigns,
    campaignManage,
    campaignApprove,
    templates: actionUsable(entitlements, "communication.template.manage"),
    // Anyone who may send email sees their usable and personal senders. The sender pages need
    // verified domains, so the domains feature must be on too.
    // In the main menu only for people who aren't admins (their own senders); admins open the Senders tab of Email setup.
    senders: !context.isTenantAdmin && domainsOn && (actionUsable(entitlements, "communication.sender.manage") || actionUsable(entitlements, "communication.send")),
    domains: actionUsable(entitlements, "communication.domain.manage"),
    // WP-M email reports (Reports read right) or WP-3L campaign analytics (an email campaign right).
    reports: actionUsable(entitlements, "communication.report.export") || campaigns,
    // The checklist is an admin page; shown once any email feature is on (before that it lives in Settings).
    setup: context.isTenantAdmin && (emailOn || domainsOn),
  };
}

export function visibleCommunicationsSections(access: CommunicationsAccess): CommunicationsSection[] {
  return COMMUNICATIONS_SECTIONS.filter((section) => access[section.key]);
}

/** The section a path belongs to (for the active tab), or null outside the Communications section. */
export function communicationsSectionFor(pathname: string): CommunicationsSection | null {
  return COMMUNICATIONS_SECTIONS.find((section) => pathname === section.href || pathname.startsWith(`${section.href}/`)) ?? null;
}
