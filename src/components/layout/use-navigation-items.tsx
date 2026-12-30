"use client";

import * as React from "react";
import {
    Activity, AtSign, AudioLines, BadgeDollarSign, BarChart3, BriefcaseBusiness, CheckSquare, Download, FileText, Globe, Inbox, LayoutDashboard,
    LayoutList, LayoutTemplate, LifeBuoy, List, PanelsTopLeft, ListTodo, MailSearch, Megaphone, MessageCircle, MessagesSquare, Phone, Route, SlidersHorizontal, Sparkles, Star, TicketCheck, Trophy, Users, WandSparkles,
    type LucideIcon,
} from "lucide-react";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { useTicketAccess, useTicketSummary } from "@/components/internal-tickets/ticket-summary-provider";
import { useWhatsAppChat } from "@/components/whatsapp/chat-provider";
import { useAiRequests } from "@/hooks/use-ai-requests";
import { useCommunicationsAccess } from "@/hooks/use-communications-access";
import { useModuleAccess } from "@/hooks/use-module-access";
import { apiFetch } from "@/lib/api";
import { canUseApplications } from "@/lib/application-access";
import { COMMUNICATIONS_SECTIONS, type CommunicationsSectionKey } from "@/lib/communications-navigation";
import { campaignAreaAccess, canSeeApprovals, canSeeJourneys, canUseMessageCampaigns, isPartnerUser, isWorkspaceAdmin, marketingAreaTitle } from "@/lib/navigation-access";
import { voiceBotAccess } from "@/lib/voice-bot-access-level";
import { INBOX_PATH } from "@/lib/whatsapp/inbox";
import { WHATSAPP_LOG_PATH } from "@/lib/whatsapp/reports";
import { useAuth } from "@/providers/auth-provider";

// The pages this person can open, in menu order. The main menu and the search ("Go to") both read
// this list, so a page has one name and one rule everywhere (UI review 23 Dec 2026, N2 and B5).
export type NavigationItem = { name: string; href: string; icon: LucideIcon; keywords?: string[]; count?: number; /** What the count is of, for screen readers; "waiting" when left out. */ countWord?: string };
export type NavigationGroup = { title: string | null; items: NavigationItem[] };

const COMMUNICATIONS_ICONS: Record<CommunicationsSectionKey, LucideIcon> = {
    campaigns: Megaphone, templates: LayoutTemplate, senders: AtSign, domains: Globe, reports: MailSearch, setup: ListTodo,
};

// `searchOnly`: found with the search, not listed in the menu.
type Entry = NavigationItem & { enabled?: boolean; searchOnly?: boolean };

export function useNavigationItems(): { groups: NavigationGroup[]; items: NavigationItem[]; settings: NavigationItem | null } {
    const { user } = useAuth();
    const isPartner = isPartnerUser(user as any);
    // Role module permissions, the same rule the server enforces (lib/module-access.ts).
    const can = useModuleAccess();
    const admin = isWorkspaceAdmin(user as any);
    const serviceDeskEnabled = useModuleEnabled("SERVICE_DESK");
    const telephonyEnabled = useModuleEnabled("TELEPHONY");
    // Voice bots (voice bot plan wave B): the builder is for people who manage bots.
    const voiceBotsEnabled = useModuleEnabled("VOICE_BOT") && telephonyEnabled && voiceBotAccess(user as any) === "manage";
    const applicationsEnabled = useModuleEnabled("PRODUCT_CATALOG");
    const portalsEnabled = useModuleEnabled("PORTALS");
    const marketingEnabled = useModuleEnabled("MARKETING");
    const journeysEnabled = useModuleEnabled("JOURNEY_ORCHESTRATION");
    const { access: communications } = useCommunicationsAccess();
    // The WhatsApp inbox shows to whoever has the chat button: WhatsApp on for the workspace, and a role that may read chats.
    const { enabled: whatsAppInbox } = useWhatsAppChat();
    // What AI apps asked this person to confirm; shown to whoever can get such requests.
    const aiRequests = useAiRequests();
    const { open: ticketsOpen } = useTicketAccess();
    const unreadTickets = useTicketSummary().summary?.unread ?? 0;
    const [partnerPayouts, setPartnerPayouts] = React.useState(true);

    React.useEffect(() => {
        if (!isPartner) return;
        apiFetch<{ canAccess: boolean }>("/partners/me/payout-access")
            .then((data) => setPartnerPayouts(data.canAccess !== false))
            .catch(() => setPartnerPayouts(false));
    }, [isPartner]);

    return React.useMemo(() => {
        const features = (user as any)?.features ?? {};
        const visible = (entries: Entry[]): NavigationItem[] => entries.filter((entry) => entry.enabled !== false).map((entry) => ({ name: entry.name, href: entry.href, icon: entry.icon, ...(entry.keywords ? { keywords: entry.keywords } : {}), ...(entry.count ? { count: entry.count, ...(entry.countWord ? { countWord: entry.countWord } : {}) } : {}) }));

        if (isPartner) {
            const items = visible([
                { name: "Dashboard", href: "/dashboard", icon: LayoutDashboard },
                { name: "My leads", href: "/dashboard/leads", icon: Users },
                { name: "My opportunities", href: "/dashboard/opportunities", icon: BriefcaseBusiness, enabled: features.opportunityEnabled !== false },
                { name: "My activities", href: "/dashboard/activities", icon: Activity },
                { name: "My tasks", href: "/dashboard/tasks", icon: CheckSquare },
                { name: "WhatsApp inbox", href: INBOX_PATH, icon: MessageCircle, enabled: whatsAppInbox, keywords: ["chats", "messages"] },
                { name: "WhatsApp log", href: WHATSAPP_LOG_PATH, icon: MessagesSquare, enabled: whatsAppInbox, keywords: ["message log", "delivery"] },
                { name: "Views", href: "/dashboard/views", icon: LayoutList, enabled: can("views") },
                { name: "Exports", href: "/dashboard/exports", icon: Download, keywords: ["csv", "download"] },
                { name: "My payouts", href: "/dashboard/payouts", icon: BadgeDollarSign, enabled: partnerPayouts && features.payoutsEnabled !== false },
                { name: "My points", href: "/dashboard/my-points", icon: Star, enabled: features.gamificationEnabled !== false },
            ]);
            return { groups: [{ title: null, items }], items, settings: null };
        }

        const campaigns = campaignAreaAccess(user as any, { marketingEnabled, email: communications });
        const marketing = marketingAreaTitle({ journeys: canSeeJourneys(user as any, journeysEnabled), messages: canUseMessageCampaigns(user as any, marketingEnabled) });
        // Five task groups plus Settings (UI/UX plan decision 27).
        const groups: Array<{ title: string; items: Entry[] }> = [
            { title: "My work", items: [
                { name: "Dashboard", href: "/dashboard", icon: LayoutDashboard, keywords: ["home", "my day"] },
                { name: "Tasks", href: "/dashboard/tasks", icon: CheckSquare, enabled: can("tasks") },
                { name: "Activities", href: "/dashboard/activities", icon: Activity, enabled: can("activities") },
                { name: "Approvals", href: "/dashboard/approvals", icon: Inbox, enabled: canSeeApprovals(user as any) },
                { name: "AI requests", href: "/dashboard/ai-requests", icon: Sparkles, enabled: aiRequests.show, count: aiRequests.waiting, keywords: ["claude", "chatgpt", "ai apps", "confirm"] },
            ] },
            { title: "Sales", items: [
                { name: "Leads", href: "/dashboard/leads", icon: Users, enabled: can("leads") },
                { name: "Opportunities", href: "/dashboard/opportunities", icon: BriefcaseBusiness, enabled: features.opportunityEnabled !== false && can("opportunities") },
                { name: "Applications", href: "/dashboard/applications", icon: FileText, enabled: applicationsEnabled && canUseApplications(user as any, "read") },
                { name: "Lists", href: "/dashboard/lists", icon: List, enabled: can("leads"), keywords: ["lead lists"] },
                { name: "Views", href: "/dashboard/views", icon: LayoutList, enabled: can("views"), keywords: ["smart views"] },
            ] },
            { title: "Service", items: [
                { name: "Cases", href: "/dashboard/cases", icon: LifeBuoy, enabled: serviceDeskEnabled },
                { name: "Internal tickets", href: "/dashboard/internal-tickets", icon: TicketCheck, enabled: ticketsOpen, count: unreadTickets, countWord: "unread", keywords: ["raise ticket", "staff tickets", "help from a colleague"] },
                { name: "Call center", href: "/dashboard/call-center", icon: Phone, enabled: telephonyEnabled },
                { name: "Voice bots", href: "/dashboard/voice-bots", icon: AudioLines, enabled: voiceBotsEnabled },
            ] },
            { title: "Marketing & automation", items: [
                { name: marketing ?? "Journeys", href: "/dashboard/marketing", icon: Route, enabled: !!marketing, keywords: ["journeys", "costs", "roi", "opt-outs"] },
                { name: "Forms", href: "/dashboard/forms", icon: FileText, enabled: features.formBuilderEnabled !== false && can("forms") },
                { name: "Portals", href: "/dashboard/portals", icon: PanelsTopLeft, enabled: portalsEnabled && can("portals"), keywords: ["website", "application portal", "student portal", "landing page", "online application", "submissions", "fees"] },
                { name: "Automations", href: "/dashboard/automations-v2", icon: WandSparkles, enabled: features.automationEnabled !== false && can("automations"), keywords: ["workflow"] },
            ] },
            // One Campaigns entry for every channel (owner decision Q3, 23 Dec 2026), then the email pages.
            { title: "Communications", items: [
                { name: "WhatsApp inbox", href: INBOX_PATH, icon: MessageCircle, enabled: whatsAppInbox, keywords: ["chats", "messages", "team inbox", "whatsapp chats"] },
                // Every message in and out, for looking things up (owner decision W17). Shown to whoever has the inbox.
                { name: "WhatsApp log", href: WHATSAPP_LOG_PATH, icon: MessagesSquare, enabled: whatsAppInbox, keywords: ["message log", "whatsapp messages", "delivery", "failed messages", "sent messages"] },
                ...COMMUNICATIONS_SECTIONS.map((section) => ({
                    name: section.navName, href: section.href, icon: COMMUNICATIONS_ICONS[section.key],
                    enabled: section.key === "campaigns" ? campaigns.view : communications[section.key],
                    // Its page is in Settings already (owner, 27 Dec 2026).
                    searchOnly: section.key === "setup",
                    ...(section.key === "campaigns" ? { keywords: ["email campaigns", "whatsapp", "sms", "broadcast"] } : {}),
                })),
            ] },
            { title: "Insights", items: [
                { name: "Reports", href: "/dashboard/reports", icon: BarChart3, enabled: features.advancedReporting !== false && can("reports") },
                // Files made with any list's or report's Export button (UI review 23 Dec 2026: staff had no way back to them).
                { name: "Exports", href: "/dashboard/exports", icon: Download, keywords: ["csv", "excel", "download", "files"] },
                { name: "Leaderboard", href: "/dashboard/leaderboard", icon: Trophy, enabled: features.gamificationEnabled !== false },
                // Payouts for internal users is the admin workspace (decision 32).
                { name: "Payouts", href: "/dashboard/payouts", icon: BadgeDollarSign, enabled: admin && (features.payoutsEnabled !== false || features.gamificationEnabled !== false) },
            ] },
        ];
        const shown = groups.map((group) => ({ title: group.title, items: visible(group.items.filter((item) => !item.searchOnly)) })).filter((group) => group.items.length > 0);
        return {
            groups: shown,
            items: visible(groups.flatMap((group) => group.items)),
            // Settings is for admins (decision 8); everyone has My account in the account menu.
            settings: admin ? { name: "Settings", href: "/dashboard/settings", icon: SlidersHorizontal } : null,
        };
    }, [user, isPartner, can, admin, serviceDeskEnabled, telephonyEnabled, voiceBotsEnabled, applicationsEnabled, portalsEnabled, marketingEnabled, journeysEnabled, communications, partnerPayouts, whatsAppInbox, aiRequests, ticketsOpen, unreadTickets]);
}
