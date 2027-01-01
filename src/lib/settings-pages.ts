import type { LucideIcon } from "lucide-react";
import { Mail, MessageCircle, MessageSquareText } from "lucide-react"; // Messaging & AI: Email, WhatsApp, SMS
import { PanelLeft, Trash2 } from "lucide-react"; // Record details (22 Dec 2026)
import { FileDown, LogIn } from "lucide-react"; // Sign-in activity, Export activity (25 Dec 2026)
import { Hourglass } from "lucide-react"; // Held messages & calls (1 Jan 2027)
import { UserSearch } from "lucide-react"; // Access check (25 Dec 2026)
import { BotMessageSquare } from "lucide-react"; // AI apps and agents (26 Dec 2026)
import { Signpost } from "lucide-react"; // Sources (1 Jan 2027)
import { Target } from "lucide-react"; // Targets (27 Dec 2026)
import { Combine } from "lucide-react"; // Capture rules (31 Dec 2026)
import { CalendarClock, PhoneForwarded } from "lucide-react"; // Booking pages, first calls (31 Dec 2026)
import { CreditCard, TicketCheck } from "lucide-react"; // Portal payments (30 Dec 2026), internal tickets (29 Dec 2026)
import {
    AudioLines, Bot, Boxes, Briefcase, Building2, ClipboardCheck, Compass, Copy, FileText, Fingerprint, GitBranch, GraduationCap, Handshake,
    ImageUp, KeyRound, Layers, LayoutTemplate, LifeBuoy, ListChecks, Magnet, Megaphone, Network, Palette, Percent, PhoneCall, PlugZap, ScrollText, ShieldAlert,
    ShieldCheck, Sparkles, Store, Headset, Gauge, TextQuote, MessagesSquare, StickyNote, BookOpen, FileLock, Table2, Tags, TimerReset, Trophy, UserCheck, UserCog, Users, UsersRound, Wallet,
} from "lucide-react";

// Every Settings page, in its group (UI/UX plan decisions 22 and 28, §11.5). The Settings menu,
// the Settings home, global search and the breadcrumb all read this list, so a page is added in
// one place. Old URLs redirect from src/lib/legacy-routes.ts.
export type SettingsGate = { module?: string; feature?: string };
export type SettingsPage = {
    title: string;
    href: string;
    group: SettingsGroupKey;
    icon: LucideIcon;
    description: string;
    keywords?: string[];
    gate?: SettingsGate;
    // A sub-heading inside the group on the Settings home (X-06, owner 21 Dec 2026: Messaging & AI).
    subgroup?: string;
    // The page's main home when it isn't Settings (UI review 23 Dec 2026, N4): Appearance is a personal
    // choice. Its Settings address keeps working; the menu leaves it out and the home links to it.
    homeHref?: string;
};

export type SettingsGroupKey = "workspace" | "access" | "security" | "data" | "automation" | "calling" | "service" | "messaging" | "integrations" | "analytics" | "rewards";

export const SETTINGS_GROUPS: Array<{ key: SettingsGroupKey; title: string; description: string; icon: LucideIcon }> = [
    { key: "workspace", title: "Workspace", description: "Company name, time zone, logo and the modules in your plan.", icon: Building2 },
    { key: "access", title: "Users & access", description: "People, teams, roles, partners and what each can see.", icon: Users },
    { key: "security", title: "Security & compliance", description: "Approvals, audit log, privacy requests, API keys and sign-in networks.", icon: ShieldCheck },
    { key: "data", title: "Data model", description: "Fields, sources, lead statuses, opportunity stages, activity types, duplicates and the recycle bin.", icon: Table2 },
    { key: "automation", title: "Sales automation", description: "Who gets new records, scoring, playbooks and task deadlines.", icon: GitBranch },
    { key: "calling", title: "Calling", description: "Phone system, call outcomes, scripts and calling campaigns.", icon: Headset },
    { key: "service", title: "Service desk", description: "Cases, the knowledge base, tickets between staff and payments on portals.", icon: LifeBuoy },
    { key: "messaging", title: "Messaging & AI", description: "Email, WhatsApp and SMS, sending limits, snippets and the AI assistant.", icon: MessagesSquare },
    { key: "integrations", title: "Integrations", description: "Webhooks, lead capture, imports and installed apps.", icon: PlugZap },
    { key: "analytics", title: "Analytics", description: "Notes on report charts and the fields reports can use.", icon: BookOpen },
    { key: "rewards", title: "Rewards & payouts", description: "Targets, payout and commission rules, points and badges.", icon: Trophy },
];

const base = "/dashboard/settings";

export const SETTINGS_PAGES: SettingsPage[] = [
    { group: "workspace", title: "Workspace profile", href: `${base}/workspace`, icon: Building2, description: "Company name, time zone, currency and language.", keywords: ["company", "organization", "localization", "timezone", "currency", "language", "general"] },
    { group: "workspace", title: "Branding & domain", href: `${base}/workspace/branding`, icon: ImageUp, description: "Workspace logo, branded sign-in link and custom CRM subdomain.", keywords: ["logo", "branding", "custom domain", "subdomain", "DNS", "login", "white label"] },
    { group: "workspace", title: "Modules", href: `${base}/workspace/modules`, icon: Boxes, description: "The modules in your plan, what each needs, and usage.", keywords: ["plan", "features", "usage", "limits"] },
    // Theme is personal (decision 8: My account), but people look for it here, so Settings has the
    // same controls on its own page, inside Settings (it used to jump to My account and lose the menu).
    { group: "workspace", title: "Appearance", href: `${base}/workspace/appearance`, homeHref: "/dashboard/account/preferences", icon: Palette, description: "Light or dark mode and the accent colour. Your own choice, on this browser.", keywords: ["theme", "dark", "light", "dark mode", "colour", "color", "accent", "palette"] },

    { group: "access", title: "Users", href: `${base}/access/users`, icon: Users, description: "Invite people, change their role and team, and turn off accounts.", keywords: ["invite", "people", "members", "deactivate", "manager"] },
    { group: "access", title: "Teams", href: `${base}/access/teams`, icon: UsersRound, description: "Who works together: what they can see, their queues and their reports. Each person has one main team and can also be added to others.", keywords: ["queue", "members"] },
    { group: "access", title: "Roles & permissions", href: `${base}/access/roles`, icon: ShieldCheck, description: "Module access, record access and field permissions.", keywords: ["role", "permission templates", "field permissions", "access"] },
    { group: "access", title: "Access check", href: `${base}/access/review`, icon: UserSearch, description: "What one person can see and do, and which role, template or setting decides it.", keywords: ["effective permissions", "permission review", "who can see", "what can they see", "why can't", "access review", "hidden fields"] },
    { group: "access", title: "Sales groups", href: `${base}/access/sales-groups`, icon: Layers, description: "Extra groupings across teams, for assignment rules, permission templates and reports." },
    { group: "access", title: "Partners", href: `${base}/access/partners`, icon: Handshake, description: "Partner organisations and their sign-ins.", gate: { module: "PARTNERS" } },
    { group: "access", title: "User provisioning (SCIM)", href: `${base}/access/provisioning`, icon: UserCog, description: "Create and remove users from your identity provider.", keywords: ["scim", "sso", "okta", "azure"], gate: { feature: "apiAccessEnabled" } },

    { group: "security", title: "Admin approvals", href: `${base}/security/approvals`, icon: ShieldAlert, description: "Sensitive admin changes waiting for a second admin. Payouts, campaigns and exports wait in My work › Approvals.", keywords: ["privileged actions", "four eyes", "approvals"] },
    { group: "security", title: "Audit log", href: `${base}/security/audit-log`, icon: ScrollText, description: "Who changed what, and when.", keywords: ["audit", "history", "legal hold"] },
    { group: "security", title: "Sign-in activity", href: `${base}/security/sign-in-activity`, icon: LogIn, description: "Failed sign-ins, lockouts and sign-ins from new addresses.", keywords: ["login", "log in", "login failures", "failed login", "lockout", "locked out", "password reset", "two-factor", "sessions"] },
    { group: "security", title: "Export activity", href: `${base}/security/export-activity`, icon: FileDown, description: "Who exported or downloaded data, how much, and who approved it.", keywords: ["exports", "downloads", "who exported", "export log", "data taken out"] },
    { group: "security", title: "Data privacy requests", href: `${base}/security/privacy-requests`, icon: Fingerprint, description: "Export or erase a person's data on request.", keywords: ["gdpr", "dpdp", "erasure", "export"] },
    { group: "security", title: "Export rules", href: `${base}/security/export-rules`, icon: FileLock, description: "Fields that make an export wait for an admin's approval.", keywords: ["sensitive fields", "exports", "approval"] },
    { group: "security", title: "API keys", href: `${base}/security/api-keys`, icon: KeyRound, description: "Keys for the developer API.", keywords: ["token", "developer"], gate: { feature: "apiAccessEnabled" } },
    { group: "security", title: "Sign-in networks", href: `${base}/security/networks`, icon: Network, description: "Only allow sign-in from your organisation's networks.", keywords: ["ip", "ip address", "allowlist", "whitelist", "ip restrictions", "cidr", "vpn", "office network"] },
    { group: "security", title: "Held messages & calls", href: `${base}/security/held-contact`, icon: Hourglass, description: "What public forms and portals set off above your daily limits.", keywords: ["public entries", "daily limit", "spam", "bots", "flood", "release", "on hold", "waiting", "verification code countries"] },

    { group: "data", title: "Objects & fields", href: `${base}/data/fields`, icon: Table2, description: "Custom fields on leads, opportunities and activities, and fields per type.", keywords: ["custom fields", "fields", "validation rules", "dependent dropdown", "dependent picklist"] },
    { group: "data", title: "Sources", href: `${base}/data/sources`, icon: Signpost, description: "Where leads come from: add, hide or join sources.", keywords: ["lead source", "source of leads", "source list", "join sources", "merge sources", "rename source", "hide source"] },
    { group: "data", title: "Record details", href: `${base}/data/record-details`, icon: PanelLeft, description: "Which fields the Lead Details and Opportunity Details boxes show on record pages.", keywords: ["key facts", "lead details", "opportunity details", "summary", "layout"] },
    { group: "data", title: "Lead statuses", href: `${base}/data/lead-statuses`, icon: Tags, description: "The statuses a lead moves through, and which count as converted or lost." },
    { group: "data", title: "Opportunity types & stages", href: `${base}/data/opportunity-types`, icon: Briefcase, description: "Opportunity types, their stages and win probability.", keywords: ["pipeline", "stages"] },
    { group: "data", title: "Activity types", href: `${base}/data/activity-types`, icon: ClipboardCheck, description: "Calls, meetings and the other activities people log." },
    { group: "data", title: "Product catalog", href: `${base}/data/catalog`, icon: GraduationCap, description: "Products and programs you sell.", gate: { module: "PRODUCT_CATALOG" } },
    { group: "data", title: "Duplicates", href: `${base}/data/duplicates`, icon: Copy, description: "Duplicate rules, and duplicates to review and merge.", keywords: ["dedupe", "merge", "duplicate rules"] },
    { group: "data", title: "Recycle bin", href: `${base}/data/recycle-bin`, icon: Trash2, description: "Deleted leads and opportunities, kept for 30 days so an admin can restore them.", keywords: ["trash", "deleted", "restore", "undelete", "undo delete", "bin"] },

    { group: "automation", title: "Assignment rules", href: `${base}/automation/assignment-rules`, icon: GitBranch, description: "Who new leads and opportunities go to.", keywords: ["routing", "round robin", "distribution"] },
    { group: "automation", title: "Lead scoring", href: `${base}/automation/lead-scoring`, icon: Sparkles, description: "Scoring rules for leads." },
    { group: "automation", title: "Recommended actions", href: `${base}/automation/recommended-actions`, icon: Compass, description: "What the app suggests doing next on a record.", keywords: ["next best action", "nba"], gate: { module: "NEXT_BEST_ACTION" } },
    { group: "automation", title: "Task playbooks", href: `${base}/automation/task-playbooks`, icon: ListChecks, description: "Sets of tasks to add to a record in one go." },
    { group: "automation", title: "Task deadlines", href: `${base}/automation/service-levels`, icon: TimerReset, description: "How quickly tasks must be done, by priority.", keywords: ["sla", "task sla", "service levels"] },

    { group: "calling", title: "Phone system", href: `${base}/integrations?section=phone-system`, icon: Headset, description: "Connect your telephony provider, numbers, recording and do-not-call list.", keywords: ["telephony", "plivo", "custom connector", "dialler", "click to call", "call updates", "recording", "do not call", "blocked numbers", "suppression", "agent panel"], gate: { module: "TELEPHONY" } },
    { group: "calling", title: "Call outcomes", href: `${base}/calling/outcomes`, icon: PhoneCall, description: "Outcomes and dispositions agents choose after a call.", keywords: ["dispositions"], gate: { module: "TELEPHONY" } },
    { group: "calling", title: "Call scripts", href: `${base}/calling/scripts`, icon: FileText, description: "Scripts shown to agents during a call.", gate: { module: "TELEPHONY" } },
    { group: "calling", title: "Call campaigns", href: `${base}/calling/campaigns`, icon: Megaphone, description: "Outbound calling campaigns and their lists.", gate: { module: "TELEPHONY" } },
    { group: "calling", title: "Voice bots", href: "/dashboard/voice-bots", icon: AudioLines, description: "AI voice bots that call leads and answer calls: bots, numbers, holidays and AI/voice providers.", keywords: ["ai", "bot", "voice agent", "ivr", "claude", "groq"], gate: { module: "VOICE_BOT" } },
    { group: "calling", title: "Agent capacity", href: `${base}/calling/agent-capacity`, icon: UserCheck, description: "Availability and how many calls each agent takes.", keywords: ["availability"], gate: { module: "TELEPHONY" } },
    { group: "calling", title: "First calls", href: `${base}/calling/first-call`, icon: PhoneForwarded, description: "Who calls a new lead, how fast, and what happens when nobody answers.", keywords: ["new lead", "speed to lead", "first contact", "countdown", "accept", "missed call", "call back", "ring", "away"], gate: { module: "TELEPHONY" } },
    { group: "calling", title: "Booking pages", href: `${base}/calling/booking-pages`, icon: CalendarClock, description: "Pages where students book a phone call or an online meeting, for a person or a team.", keywords: ["booking", "appointment", "calendar", "meeting link", "days off", "free times"], gate: { module: "TELEPHONY" } },

    { group: "service", title: "Service desk", href: `${base}/service/desk`, icon: LifeBuoy, description: "Case types, statuses, queues, service levels, macros and the knowledge base.", keywords: ["cases", "queues", "macros", "knowledge base", "case sla"], gate: { module: "SERVICE_DESK" } },
    { group: "service", title: "Internal tickets", href: `${base}/service/internal-tickets`, icon: TicketCheck, description: "Categories of staff tickets: who works on them, who sees them, approval, deadlines, questions and working hours.", keywords: ["staff tickets", "ticket categories", "raise ticket", "ticket approval", "working hours", "holidays", "private tickets", "team notes"], gate: { module: "INTERNAL_TICKETS" } },
    { group: "service", title: "Portal payments", href: `${base}/service/portal-payments`, icon: CreditCard, description: "Payment gateways for your portals, who approves refunds, and receipts and tax invoices.", keywords: ["razorpay", "cashfree", "payu", "stripe", "juspay", "gateway", "fees", "refunds", "receipts", "gst", "tax invoice", "gstin", "student portal"], gate: { module: "PORTALS" } },

    // Messaging & AI (owner, 24 Dec 2026): one page per channel, each with its parts as tabs (?section=),
    // instead of fourteen entries that named email and WhatsApp several times. The old addresses
    // redirect to the right tab (src/lib/legacy-routes.ts).
    { group: "messaging", title: "Email", href: `${base}/messaging/email`, icon: Mail, description: "Setup, sending domain, senders, routing, approvals, the unsubscribe page, suppressed addresses, credits and alerts.", keywords: ["email setup", "checklist", "email domains", "dkim", "spf", "dns", "verify", "email senders", "from", "reply-to", "personal sender", "shared sender", "email routing", "routing rules", "default sender", "email campaign approvals", "approval rules", "email preferences", "unsubscribe", "opt out", "postal address", "suppression", "bounce", "complaint", "email credits", "quota", "balance", "email alerts", "low credits", "smtp", "mail server", "plain-text templates", "provider", "connector", "channels", "email, sms & whatsapp"] },
    // No module gate: the provider that sends WhatsApp campaigns is for every workspace. The chat's own
    // parts (accounts, templates, chat rules) are tabs the page shows only with COMMUNICATIONS_WHATSAPP.
    { group: "messaging", title: "WhatsApp", href: `${base}/messaging/whatsapp`, icon: MessageCircle, description: "Your WhatsApp Business accounts and numbers, templates, messages from unknown numbers, and the provider for campaigns.", keywords: ["blocked numbers", "stop", "opt out", "whatsapp", "meta", "chat", "templates", "waba", "unknown numbers", "partner logins", "chat rules", "webhook", "connection log", "meta events", "connection health", "provider", "campaigns", "connector", "channels", "email, sms & whatsapp"] },
    { group: "messaging", title: "SMS", href: `${base}/messaging/sms`, icon: MessageSquareText, description: "The provider that sends your SMS, and its message templates.", keywords: ["blocked numbers", "stop", "do not sms", "opt out", "sms", "text message", "provider", "templates", "sender id", "connector", "channels", "email, sms & whatsapp"] },
    { group: "messaging", title: "Sending limits", href: `${base}/messaging/sending-limits`, icon: Gauge, description: "How many Marketing campaign, journey and automation messages one person can get, and no-marketing dates. Communications email campaigns aren't limited here.", keywords: ["frequency limits", "fatigue", "caps", "frequency", "quiet dates", "blackout", "exclusion"], gate: { module: "MARKETING" } },
    { group: "messaging", title: "Snippets", href: `${base}/messaging/snippets`, icon: TextQuote, description: "Reusable text, such as a signature or footer, for message templates.", keywords: ["message snippets", "snippets", "signature", "footer", "templates", "email", "sms", "whatsapp"] },
    { group: "messaging", title: "AI assistant", href: `${base}/messaging/ai-assistant`, icon: Bot, description: "What the AI assistant can do and which model it uses.", gate: { module: "AI_COPILOT" } },
    // Email templates are content, so their home is the main menu (Communications). Listed here only so
    // the Settings search and the "Managed in other places" line still find them.
    { group: "messaging", title: "Email templates", href: "/dashboard/communications/templates", homeHref: "/dashboard/communications/templates", icon: LayoutTemplate, description: "In Communications: design email templates with drag-and-drop blocks, rich text or custom HTML, with a safe preview.", keywords: ["email builder", "drag and drop", "template", "newsletter", "html email", "rich text", "design"] },

    { group: "integrations", title: "Integrations", href: `${base}/integrations`, icon: PlugZap, description: "Webhooks, lead capture, imports, external push and connection health.", keywords: ["webhooks", "import", "csv", "lead capture", "external push", "health"] },
    { group: "integrations", title: "Lead sources", href: `${base}/integrations/lead-sources`, icon: Magnet, description: "Leads from Facebook, Instagram, Google Ads and agencies: what each one sends and what it costs.", keywords: ["meta", "facebook", "instagram", "google ads", "lead ads", "lead form", "agency", "campaign", "cost per lead", "spend", "upload leads", "lead capture"] },
    { group: "integrations", title: "Capture rules", href: `${base}/integrations/capture-rules`, icon: Combine, description: "What happens when a lead or opportunity comes in again: update, overwrite or keep each field.", keywords: ["lead capture", "duplicate", "overwrite", "update if empty", "field rules", "api answer", "already exists", "opportunity capture"] },
    { group: "integrations", title: "Marketplace", href: `${base}/integrations/marketplace`, icon: Store, description: "Apps you can install, and apps you build.", keywords: ["apps"], gate: { module: "MARKETPLACE" } },
    { group: "integrations", title: "AI apps and agents", href: `${base}/integrations/ai-apps`, icon: BotMessageSquare, description: "Who may use the CRM from Claude or ChatGPT, which apps, and what they did.", keywords: ["claude", "chatgpt", "ai", "mcp", "assistant", "openai", "anthropic", "agent", "connections"], gate: { module: "MCP" } },

    { group: "analytics", title: "Annotations", href: `${base}/analytics/annotations`, icon: StickyNote, description: "Notes on report charts at a date, such as a campaign launch.", keywords: ["reports", "events"] },
    { group: "analytics", title: "Data catalog", href: `${base}/analytics/data-catalog`, icon: BookOpen, description: "The objects and fields reports can use.", keywords: ["reports", "fields", "schema"] },

    { group: "rewards", title: "Targets", href: `${base}/rewards/targets`, icon: Target, description: "Weekly and monthly numbers for people and teams.", keywords: ["goals", "quota", "kpi", "sales target", "monthly target", "weekly target"] },
    { group: "rewards", title: "Payout rules", href: `${base}/rewards/payout-cycles`, icon: Wallet, description: "Cycle length, tax and invoices, approvals and who sees payouts.", keywords: ["payout cycles", "gst", "invoice"], gate: { feature: "payoutsEnabled" } },
    { group: "rewards", title: "Commission rules", href: `${base}/rewards/commission-rules`, icon: Percent, description: "How commission is worked out.", gate: { feature: "payoutsEnabled" } },
    { group: "rewards", title: "Gamification", href: `${base}/rewards/gamification`, icon: Trophy, description: "Points, badges and rewards.", keywords: ["points", "badges", "leaderboard"], gate: { feature: "gamificationEnabled" } },
];

export const SETTINGS_HOME = base;

// Sub-heading order inside a group (X-06). Entries without a sub-heading come first, untitled.
// No group has sub-headings now: Messaging & AI went from fourteen entries to six (24 Dec 2026).
const SUBGROUP_ORDER: Partial<Record<SettingsGroupKey, string[]>> = {};

// A group's pages split under their sub-headings, in the set order (one untitled section when the
// group has none). The Settings menu uses the same order without the headings.
export function settingsSections(group: SettingsGroupKey, pages: SettingsPage[]): Array<{ title: string | null; pages: SettingsPage[] }> {
    const order = SUBGROUP_ORDER[group] ?? [];
    const untitled = pages.filter((page) => !page.subgroup || !order.includes(page.subgroup));
    const sections = [
        ...(untitled.length ? [{ title: null as string | null, pages: untitled }] : []),
        ...order.map((title) => ({ title: title as string | null, pages: pages.filter((page) => page.subgroup === title) })).filter((section) => section.pages.length),
    ];
    return sections;
}

export function orderedSettingsPages(group: SettingsGroupKey, pages: SettingsPage[]): SettingsPage[] {
    return settingsSections(group, pages).flatMap((section) => section.pages);
}

// True when the page's home is somewhere else and this person can open it there (UI review 23 Dec 2026,
// N4): a personal page, or one in their main menu (Voice bots, the Communications pages). Until it is
// in their main menu (email not switched on yet) it stays in the Settings menu.
export function settingsPageLivesElsewhere(page: SettingsPage, mainMenuHrefs: readonly string[]): boolean {
    return !!page.homeHref || (!page.href.startsWith(`${base}/`) && page.href !== base && mainMenuHrefs.includes(page.href));
}

// The breadcrumb's parts after "Settings": the group is left out when the page has the same name.
export function settingsBreadcrumb(page: SettingsPage): string[] {
    const group = settingsGroupTitle(page.group);
    return group === page.title ? [page.title] : [group, page.title];
}

// The page for a URL, for the breadcrumb and the active item: an entry that points at a section
// (…?section=phone-system) wins when that section is open, otherwise the longest matching path.
export function settingsPageFor(pathname: string, search: string = "") {
    const params = new URLSearchParams(search);
    const withQuery = SETTINGS_PAGES.find((page) => {
        const [path, query] = page.href.split("?");
        if (!query || path !== pathname) return false;
        return [...new URLSearchParams(query)].every(([key, value]) => params.get(key) === value);
    });
    if (withQuery) return withQuery;
    return [...SETTINGS_PAGES].filter((page) => !page.href.includes("?")).sort((a, b) => b.href.length - a.href.length).find((page) => pathname === page.href || pathname.startsWith(page.href + "/")) ?? null;
}

export function settingsGroupTitle(key: SettingsGroupKey) {
    return SETTINGS_GROUPS.find((group) => group.key === key)?.title ?? "";
}

// Matches a search term against a page's title, keywords, group and description.
export function settingsPageMatches(page: SettingsPage, term: string) {
    const needle = term.trim().toLowerCase();
    if (!needle) return true;
    return [page.title, settingsGroupTitle(page.group), page.description, ...(page.keywords ?? [])].some((text) => text.toLowerCase().includes(needle));
}

