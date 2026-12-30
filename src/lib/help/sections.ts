// The sections of the help centre, in menu order. An article lives in src/help/articles/<section>/<slug>.md.
// A long section is split into groups: a page belongs to the last group whose `from` isn't above its `order`.
export type HelpGroup = { title: string; from: number };
type HelpSection = { slug: string; title: string; summary: string; groups?: readonly HelpGroup[] };
export const HELP_SECTIONS = [
  { slug: "start", title: "Start here", summary: "Sign in, find your way around, and first-day guides for each role." },
  { slug: "my-work", title: "My work", summary: "Your dashboard, tasks, activities, approvals and notifications." },
  { slug: "sales", title: "Sales", summary: "Leads, opportunities, applications, lists, views and imports.", groups: [{ title: "Leads", from: 0 }, { title: "Opportunities", from: 100 }, { title: "Applications", from: 130 }, { title: "Lists, views and exports", from: 170 }] },
  { slug: "calls", title: "Calls", summary: "The call center, call outcomes, scripts, call campaigns and voice bots." },
  { slug: "messages", title: "Messages", summary: "Email, WhatsApp and SMS: one by one, with templates, or as a campaign.", groups: [{ title: "Email", from: 0 }, { title: "WhatsApp", from: 60 }, { title: "SMS and stopping messages", from: 100 }] },
  { slug: "service", title: "Service and portals", summary: "Cases, internal tickets, and portals where people apply, send requests and pay.", groups: [{ title: "Cases", from: 0 }, { title: "Internal tickets", from: 50 }, { title: "Portals", from: 100 }] },
  { slug: "marketing", title: "Marketing and automation", summary: "Forms, marketing campaigns and work the CRM does by itself." },
  { slug: "reports", title: "Reports", summary: "Ready-made reports, your own reports, scheduled emails and exports.", groups: [{ title: "The basics", from: 0 }, { title: "Ready-made reports", from: 30 }, { title: "Your own reports and files", from: 200 }] },
  { slug: "rewards", title: "Rewards", summary: "Points, badges, the leaderboard, commission and payouts." },
  { slug: "settings", title: "Settings for admins", summary: "Set up the workspace: people, data, calling, messages and security.", groups: [
    { title: "Workspace", from: 0 }, { title: "People and access", from: 100 }, { title: "Security and privacy", from: 200 }, { title: "Data and fields", from: 300 }, { title: "Calling", from: 400 },
    { title: "Messages and AI", from: 500 }, { title: "Assignment, tasks and cases", from: 600 }, { title: "Charts and reports", from: 700 }, { title: "Rewards and payouts", from: 800 },
  ] },
  { slug: "connect", title: "Connecting other apps", summary: "Webhooks, API keys, the marketplace, and AI apps such as Claude." },
] as const satisfies readonly HelpSection[];

export type HelpSectionSlug = (typeof HELP_SECTIONS)[number]["slug"];
export const helpSection = (slug: string): (HelpSection & { slug: HelpSectionSlug }) | null => HELP_SECTIONS.find((section) => section.slug === slug) ?? null;
