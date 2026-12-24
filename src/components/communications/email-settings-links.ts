// Settings › Messaging & AI › Email (owner, 24 Dec 2026): every email setting is a tab of one page.
// The tab ids are the page's ?section= values, so anything that links to a tab reads them from here.

export const EMAIL_SETTINGS_PATH = "/dashboard/settings/messaging/email";

export type EmailSettingsTab = "setup" | "domains" | "senders" | "routing" | "approvals" | "preferences" | "suppressions" | "credits" | "alerts" | "own-server";

export function emailSettingsHref(tab: EmailSettingsTab = "setup"): string {
  return tab === "setup" ? EMAIL_SETTINGS_PATH : `${EMAIL_SETTINGS_PATH}?section=${tab}`;
}

// The addresses these parts had as pages of their own. The setup checklist (built on the server) still
// names them; they also redirect (src/lib/legacy-routes.ts), this only saves the extra hop.
const MOVED: Record<string, EmailSettingsTab> = {
  "/dashboard/communications/setup": "setup",
  "/dashboard/communications/domains": "domains",
  "/dashboard/communications/senders": "senders",
  "/dashboard/settings/messaging/email-routing": "routing",
  "/dashboard/settings/messaging/email-approvals": "approvals",
  "/dashboard/settings/messaging/email-preferences": "preferences",
  "/dashboard/settings/messaging/email-credits": "credits",
  "/dashboard/settings/messaging/email-alerts": "alerts",
};

/** An email settings link as it is today: an old page address becomes its tab, anything else is unchanged. */
export function currentEmailSettingsHref(href: string): string {
  const tab = MOVED[href.split(/[?#]/)[0]];
  return tab ? emailSettingsHref(tab) : href;
}
