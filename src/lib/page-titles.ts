import { humanizeEnum } from "@/lib/display/status";
import { settingsPageFor } from "@/lib/settings-pages";
import { PLATFORM_NAV_GROUPS } from "@/components/layout/platform-nav";

// Browser tab titles (UI/UX plan G2, WCAG 2.4.2): "Aarav Rao · Leads · Unnatify". Built from the
// route; record pages add the record's name through useRecordTitle.

const APP = "Unnatify";

const SECTIONS: Record<string, string> = {
  activities: "Activities",
  "ai-requests": "AI requests",
  applications: "Applications",
  approvals: "Approvals",
  "automations-v2": "Automations",
  "call-center": "Call center",
  cases: "Cases",
  exports: "Exports",
  forms: "Forms",
  "internal-tickets": "Internal tickets",
  leaderboard: "Leaderboard",
  leads: "Leads",
  lists: "Lists",
  marketing: "Marketing & automation",
  "my-points": "My points",
  notifications: "Notifications",
  opportunities: "Opportunities",
  payouts: "Payouts",
  portals: "Portals",
  reports: "Reports",
  settings: "Settings",
  admin: "Settings",
  account: "My account",
  tasks: "Tasks",
  views: "Views",
};

// Singular names for a record page before its name has loaded.
const RECORD_NOUNS: Record<string, string> = {
  leads: "Lead",
  opportunities: "Opportunity",
  applications: "Application",
  cases: "Case",
  "internal-tickets": "Internal ticket",
  portals: "Portal",
  lists: "List",
  forms: "Form",
  "automations-v2": "Automation",
  partners: "Partner",
  teams: "Team",
  tenants: "Workspace",
  campaigns: "Campaign",
};

const PAGE_NAMES: Record<string, string> = {
  "api-keys": "API keys",
  "ai-assistant": "AI assistant",
  "ai-apps": "AI apps",
  mfa: "Two-step verification",
  scim: "SCIM provisioning",
  gdpr: "Data privacy requests",
  "audit-logs": "Audit log",
  "task-sla-policies": "Task SLA policies",
  "next-best-action": "Next best action",
  "privileged-actions": "Privileged actions",
  "impersonation-review": "Impersonation review",
  "schema-status": "Schema",
  "module-health": "Module health",
  "module-bundles": "Module bundles",
  dedupe: "Duplicate merge",
  "agent-availability": "Agent availability",
  queues: "Task queues",
  // Communications › WhatsApp inbox (the settings page of the same address segment is named by the Settings registry).
  whatsapp: "WhatsApp inbox",
  "whatsapp-log": "WhatsApp log",
  // My account
  preferences: "Preferences",
  security: "Sign-in & security",
  activity: "My activity",
};

const isId = (segment: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-|^[0-9a-z]{20,}$|^\d+$|^fx-/i.test(segment) || segment.length >= 24;

function pageName(segment: string) {
  return PAGE_NAMES[segment] ?? humanizeEnum(segment.replace(/-/g, "_"));
}

// Super Admin pages are named by their menu, so the tab says what the menu says ("Workspaces", never
// "Tenants"; "Email health", not "Communications" for all seven email pages). Longest address first.
const PLATFORM_PAGES = PLATFORM_NAV_GROUPS.flatMap((group) => group.items)
  .filter((item) => item.href !== "/platform-admin")
  .sort((a, b) => b.href.length - a.href.length);

function platformPageName(path: string) {
  return PLATFORM_PAGES.find((item) => path === item.href || path.startsWith(`${item.href}/`))?.label ?? null;
}

export function titleForPath(pathname: string, recordName?: string | null): string {
  const segments = pathname.split("?")[0].split("/").filter(Boolean);
  const parts: string[] = [];
  if (segments[0] === "platform-admin") {
    const rest = segments.slice(1);
    const page = rest.find((segment) => !isId(segment));
    const idIndex = rest.findIndex(isId);
    if (idIndex >= 0) parts.push(recordName || RECORD_NOUNS[rest[idIndex - 1]] || "Details");
    const named = platformPageName(`/${segments.join("/")}`);
    if (named) parts.push(named);
    else if (page) parts.push(pageName(page));
    parts.push("Platform admin");
  } else if (segments[0] === "dashboard") {
    const [section, ...rest] = segments.slice(1);
    // Settings pages are named by the Settings registry (the menu's names).
    const settingsPage = section === "settings" && rest.length ? settingsPageFor(`/${segments.join("/")}`) : null;
    if (!section) {
      parts.push("Dashboard");
    } else if (settingsPage) {
      const idIndex = rest.findIndex(isId);
      if (idIndex >= 0) parts.push(recordName || RECORD_NOUNS[rest[idIndex - 1]] || "Details");
      parts.push(settingsPage.title, "Settings");
    } else {
      const sectionName = SECTIONS[section] ?? pageName(section);
      const idIndex = rest.findIndex(isId);
      if (idIndex >= 0) {
        const parent = idIndex === 0 ? section : rest[idIndex - 1];
        parts.push(recordName || RECORD_NOUNS[parent] || "Details");
        const after = rest.slice(idIndex + 1).filter((segment) => !isId(segment));
        if (after.length) parts.unshift(pageName(after[after.length - 1]));
        if (idIndex > 0) parts.push(pageName(rest[idIndex - 1]));
      } else if (rest.length) {
        parts.push(pageName(rest[rest.length - 1]));
      }
      parts.push(sectionName);
    }
  } else if (recordName) {
    parts.push(recordName);
  }
  return [...parts, APP].filter((part, index, all) => part && all.indexOf(part) === index).join(" · ");
}
