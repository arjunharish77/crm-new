'use client';

import { canUseApplications } from "@/lib/application-access";
import * as React from 'react';
import { usePathname } from 'next/navigation';
import Link from 'next/link';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import {
    Activity,
    BarChart3,
    BadgeDollarSign,
    BriefcaseBusiness,
    CheckSquare,
    ChevronDown,
    ChevronLeft,
    ChevronRight,
    ChevronUp,
    Database,
    Download,
    FileText,
    Inbox,
    LayoutDashboard,
    LayoutList,
    LifeBuoy,
    List,
    Megaphone,
    Package,
    Phone,
    Shield,
    ShieldCheck,
    SlidersHorizontal,
    Sparkles,
    Star,
    Trophy,
    Users,
    UsersRound,
    WandSparkles,
    AudioLines,
    AtSign,
    Globe,
    LayoutTemplate,
    ListTodo,
    Mail,
    MailSearch,
} from 'lucide-react';
import { useAuth } from '@/providers/auth-provider';
import { apiFetch } from '@/lib/api';
import { useCachedPersonalization } from '@/lib/personalization-cache';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useModuleEnabled } from '@/components/auth/feature-gate';
import { useModuleAccess } from '@/hooks/use-module-access';
import { voiceBotAccess } from '@/lib/voice-bot-access-level';
import { WorkspaceBrand } from '@/components/brand/tenant-brand';
import { useCommunicationsAccess } from '@/hooks/use-communications-access';
import { COMMUNICATIONS_SECTIONS, type CommunicationsSectionKey } from '@/lib/communications-navigation';

const drawerWidth = 240;
const railWidth = 64;
// Five task groups plus Settings (UI/UX plan decision 27). Exports moved into each list's
// Export menu; My points is reached from the Leaderboard.
const MAIN_NAV_GROUPS = [
    { title: "My work", paths: ["/dashboard", "/dashboard/tasks", "/dashboard/activities", "/dashboard/approvals"] },
    { title: "Sales", paths: ["/dashboard/leads", "/dashboard/opportunities", "/dashboard/applications", "/dashboard/lists", "/dashboard/views"] },
    { title: "Service", paths: ["/dashboard/cases", "/dashboard/call-center", "/dashboard/voice-bots"] },
    { title: "Marketing & automation", paths: ["/dashboard/marketing", "/dashboard/forms", "/dashboard/automations-v2"] },
    // Communications P3 WP-3O (P3-Q17): email campaigns, templates, senders, domains, reports and the
    // setup checklist. Journeys stay under Marketing.
    { title: "Communications", paths: COMMUNICATIONS_SECTIONS.map((section) => section.href) },
    { title: "Insights", paths: ["/dashboard/reports", "/dashboard/leaderboard", "/dashboard/payouts"] },
];

interface NavItem {
    name: string;
    href: string;
    icon: React.ReactNode;
    enabled?: boolean;
    adminOnly?: boolean;
}

export function NavigationDrawer({ open, isMobile, toggleDrawer }: { open: boolean; isMobile: boolean; toggleDrawer: () => void }) {
    const pathname = usePathname();
    const { user } = useAuth();

    // The group holding the current page starts open too (also on the server render), not only after the effect.
    const [openGroups, setOpenGroups] = React.useState<string[]>(() => {
        const activeGroup = MAIN_NAV_GROUPS.find(group => group.paths.some(path => pathname === path || (path !== "/dashboard" && pathname?.startsWith(path + "/"))));
        return activeGroup && !["My work", "Sales"].includes(activeGroup.title) ? ["My work", "Sales", activeGroup.title] : ["My work", "Sales"];
    });
    React.useEffect(() => {
        const activeGroup = MAIN_NAV_GROUPS.find(group => group.paths.some(path => pathname === path || (path !== "/dashboard" && pathname.startsWith(path + "/"))));
        if (activeGroup) setOpenGroups(current => current.includes(activeGroup.title) ? current : [...current, activeGroup.title]);
    }, [pathname]);
    const [platformOpen, setPlatformOpen] = React.useState(true);
    const [pinnedOpen, setPinnedOpen] = React.useState(true);
    const [canAccessPayouts, setCanAccessPayouts] = React.useState(true);
    // "Pinned modules" (gap checklist Module 10's user workspace personalization item).
    // Read from the personalization cache GeneralSettingsProvider fills (no second fetch), and
    // updated live when they change in My account › Preferences.
    const personalization = useCachedPersonalization();
    const pinnedModules = React.useMemo<string[]>(() => {
        const pinned = personalization?.pinnedModules;
        return Array.isArray(pinned) ? pinned.filter((href): href is string => typeof href === 'string') : [];
    }, [personalization]);

    const isPartner = !!(user?.role as any)?.permissions?.isPartnerRole;
    // Role module permissions, the same rule the server enforces (lib/module-access.ts).
    const can = useModuleAccess();
    // Payouts for internal users is the admin workspace (decision 32): every payout and
    // redemption review endpoint is admin-only, so only admins see the entry.
    const canSeePayouts = !!user?.isTenantAdmin || !!user?.isPlatformAdmin;
    const serviceDeskEnabled = useModuleEnabled('SERVICE_DESK');
    const telephonyEnabled = useModuleEnabled('TELEPHONY');
    // Voice bots (voice bot plan wave B): the builder is for people who manage bots.
    const voiceBotsEnabled = useModuleEnabled('VOICE_BOT') && telephonyEnabled && voiceBotAccess(user as any) === 'manage';
    const applicationsEnabled = useModuleEnabled('PRODUCT_CATALOG');
    // Journeys live as a tab on the same /dashboard/marketing page and work independently of
    // Marketing Communications (its own module) -- keep the nav entry reachable if either is
    // enabled, since the page itself already gates each tab set separately.
    const marketingEnabled = useModuleEnabled('MARKETING');
    const journeyOrchestrationEnabled = useModuleEnabled('JOURNEY_ORCHESTRATION');
    // Communications P3 WP-3O: each section follows the feature keys and this person's Communications
    // actions (GET /api/communications/entitlements), the same rules the APIs enforce.
    const { access: communicationsAccess } = useCommunicationsAccess();
    const communicationsIcons: Record<CommunicationsSectionKey, React.ReactNode> = {
        campaigns: <Mail className="size-5" />,
        templates: <LayoutTemplate className="size-5" />,
        senders: <AtSign className="size-5" />,
        domains: <Globe className="size-5" />,
        reports: <MailSearch className="size-5" />,
        setup: <ListTodo className="size-5" />,
    };
    const communicationsNavigation: NavItem[] = isPartner ? [] : COMMUNICATIONS_SECTIONS.map((section) => ({
        name: section.navName, href: section.href, icon: communicationsIcons[section.key], enabled: communicationsAccess[section.key],
    }));

    React.useEffect(() => {
        if (!isPartner) return;
        apiFetch<{ canAccess: boolean }>('/partners/me/payout-access')
            .then((data) => setCanAccessPayouts(data.canAccess !== false))
            .catch(() => setCanAccessPayouts(false));
    }, [isPartner]);

    const navigation: NavItem[] = isPartner
        ? [
            { name: 'Dashboard', href: '/dashboard', icon: <LayoutDashboard className="size-5" /> },
            { name: 'My Leads', href: '/dashboard/leads', icon: <Users className="size-5" /> },
            { name: 'My Opportunities', href: '/dashboard/opportunities', icon: <BriefcaseBusiness className="size-5" />, enabled: user?.features?.opportunityEnabled !== false },
            { name: 'My Activities', href: '/dashboard/activities', icon: <Activity className="size-5" /> },
            { name: 'My Tasks', href: '/dashboard/tasks', icon: <CheckSquare className="size-5" /> },
            { name: 'Views', href: '/dashboard/views', icon: <LayoutList className="size-5" /> },
            { name: 'Exports', href: '/dashboard/exports', icon: <Download className="size-5" /> },
            { name: 'My Payouts', href: '/dashboard/payouts', icon: <BadgeDollarSign className="size-5" />, enabled: canAccessPayouts && user?.features?.payoutsEnabled !== false },
            { name: 'My Points', href: '/dashboard/my-points', icon: <Star className="size-5" />, enabled: user?.features?.gamificationEnabled !== false },
        ]
        : [
            { name: 'Dashboard', href: '/dashboard', icon: <LayoutDashboard className="size-5" /> },
            { name: 'Tasks', href: '/dashboard/tasks', icon: <CheckSquare className="size-5" />, enabled: can('tasks') },
            { name: 'Activities', href: '/dashboard/activities', icon: <Activity className="size-5" />, enabled: can('activities') },
            { name: 'Approvals', href: '/dashboard/approvals', icon: <Inbox className="size-5" /> },
            { name: 'Leads', href: '/dashboard/leads', icon: <Users className="size-5" />, enabled: can('leads') },
            { name: 'Opportunities', href: '/dashboard/opportunities', icon: <BriefcaseBusiness className="size-5" />, enabled: user?.features?.opportunityEnabled !== false && can('opportunities') },
            { name: 'Applications', href: '/dashboard/applications', icon: <FileText className="size-5" />, enabled: applicationsEnabled && canUseApplications(user, 'read') },
            { name: 'Lists', href: '/dashboard/lists', icon: <List className="size-5" />, enabled: can('leads') },
            { name: 'Views', href: '/dashboard/views', icon: <LayoutList className="size-5" />, enabled: can('views') },
            { name: 'Cases', href: '/dashboard/cases', icon: <LifeBuoy className="size-5" />, enabled: serviceDeskEnabled },
            { name: 'Call center', href: '/dashboard/call-center', icon: <Phone className="size-5" />, enabled: telephonyEnabled },
            { name: 'Voice bots', href: '/dashboard/voice-bots', icon: <AudioLines className="size-5" />, enabled: voiceBotsEnabled },
            { name: 'Campaigns', href: '/dashboard/marketing', icon: <Megaphone className="size-5" />, enabled: marketingEnabled || journeyOrchestrationEnabled },
            { name: 'Forms', href: '/dashboard/forms', icon: <FileText className="size-5" />, enabled: user?.features?.formBuilderEnabled !== false && can('forms') },
            { name: 'Automations', href: '/dashboard/automations-v2', icon: <WandSparkles className="size-5" />, enabled: user?.features?.automationEnabled !== false && can('automations') },
            { name: 'Reports', href: '/dashboard/reports', icon: <BarChart3 className="size-5" />, enabled: user?.features?.advancedReporting !== false && can('reports') },
            { name: 'Leaderboard', href: '/dashboard/leaderboard', icon: <Trophy className="size-5" />, enabled: user?.features?.gamificationEnabled !== false },
            { name: 'Payouts', href: '/dashboard/payouts', icon: <BadgeDollarSign className="size-5" />, enabled: canSeePayouts && (user?.features?.payoutsEnabled !== false || user?.features?.gamificationEnabled !== false) },
            ...communicationsNavigation,
        ];

    // Settings is for admins (decision 8); everyone has My account in the account menu.
    const isWorkspaceAdmin = !!user?.isTenantAdmin || !!user?.isPlatformAdmin;
    const adminNavigation: NavItem[] = isWorkspaceAdmin
        ? [{ name: 'Settings', href: '/dashboard/settings', icon: <SlidersHorizontal className="size-5" /> }]
        : [];

    const platformNavigation: NavItem[] = [
        { name: 'Platform overview', href: '/platform-admin', icon: <ShieldCheck className="size-5" />, adminOnly: true },
        { name: 'Audit Logs', href: '/platform-admin/audit-logs', icon: <Shield className="size-5" />, adminOnly: true },
        { name: 'Schema Status', href: '/platform-admin/schema-status', icon: <Database className="size-5" />, adminOnly: true },
        { name: 'Marketplace', href: '/platform-admin/marketplace', icon: <Package className="size-5" />, adminOnly: true },
    ];

    const renderNavItem = (item: NavItem) => {
        const isRoot = item.href === '/dashboard';
        const active = isRoot ? pathname === '/dashboard' : (pathname === item.href || pathname.startsWith(item.href + '/'));
        const labelVisible = open || isMobile;

        const button = (
            <Link
                href={item.href}
                aria-label={item.name}
                aria-current={active ? "page" : undefined}
                onClick={() => { if (isMobile) toggleDrawer(); }}
                // Quiet navigation (UI/UX plan decision 24): the active item is a light grey fill
                // with a 2px accent bar and medium-weight text; nothing else is coloured.
                className={cn(
                    "group relative flex min-h-9 w-full items-center rounded-md px-3 text-sm font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    labelVisible ? "justify-start gap-3" : "mx-auto size-10 justify-center px-0",
                    active
                        ? "bg-muted text-foreground before:absolute before:inset-y-1.5 before:left-0 before:w-0.5 before:rounded-full before:bg-primary"
                        : "text-muted-foreground hover:bg-muted hover:text-foreground"
                )}
            >
                <span className="flex size-6 shrink-0 items-center justify-center text-current [&>svg]:size-[18px]">
                    {item.icon}
                </span>
                {labelVisible ? (
                    <span className="truncate">{item.name}</span>
                ) : null}
            </Link>
        );

        return (
            <li key={item.name}>
                {!labelVisible ? (
                    <Tooltip>
                        <TooltipTrigger asChild>{button}</TooltipTrigger>
                        <TooltipContent side="right">{item.name}</TooltipContent>
                    </Tooltip>
                ) : button}
            </li>
        );
    };

    const renderSection = (
        title: string,
        items: NavItem[],
        isOpen: boolean,
        onToggle: () => void,
    ) => {
        const filtered = items.filter(item => item.enabled !== false && (!item.adminOnly || user?.isPlatformAdmin));
        if (filtered.length === 0) return null;

        const labelVisible = open || isMobile;

        if (!labelVisible) {
            return (
                <div className="relative mb-2">
                    <ul className="space-y-0.5 px-2">{filtered.map(renderNavItem)}</ul>
                </div>
            );
        }

        return (
            <div className="mb-2">
                <button
                    type="button"
                    onClick={onToggle}
                    aria-expanded={isOpen}
                    className="mb-0.5 flex min-h-8 w-full items-center justify-between rounded-md px-3 text-xs font-medium text-subtle-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                    <span>{title}</span>
                    {isOpen ? <ChevronUp className="size-4" /> : <ChevronDown className="size-4" />}
                </button>
                {isOpen ? <ul className="space-y-0.5 px-2">{filtered.map(renderNavItem)}</ul> : null}
            </div>
        );
    };

    const drawerContent = (
        <>
            <div className="flex min-h-14 items-center justify-between px-3">
                {(open || isMobile) ? (
                    <>
                        <Link href="/dashboard" className="flex min-w-0 flex-1 items-center rounded-md px-1 py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                            <WorkspaceBrand className="h-7" />
                        </Link>
                        <Button variant="ghost" size="icon-sm" onClick={toggleDrawer} aria-label="Collapse navigation">
                            <ChevronLeft className="size-5" />
                        </Button>
                    </>
                ) : (
                    <div className="flex w-full justify-center">
                        {/* The mark; on hover or focus it turns into the expand arrow. */}
                        <Button variant="ghost" size="icon" onClick={toggleDrawer} aria-label="Expand navigation" className="group">
                            <WorkspaceBrand compact className="size-7 group-hover:hidden group-focus-visible:hidden" />
                            <ChevronRight className="hidden size-5 group-hover:block group-focus-visible:block" />
                        </Button>
                    </div>
                )}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1">
                {pinnedModules.length > 0 ? (() => {
                    const pinnedItems = [...navigation, ...adminNavigation].filter(
                        (item) => item.enabled !== false && pinnedModules.includes(item.href),
                    );
                    if (pinnedItems.length === 0) return null;
                    return (
                        <>
                            {renderSection('Pinned', pinnedItems, pinnedOpen, () => setPinnedOpen(!pinnedOpen))}
                            {(open || isMobile) ? <div className="mx-3 my-2 h-px bg-border" /> : null}
                        </>
                    );
                })() : null}

                {isPartner ? <ul className="space-y-1 px-2">
                    {navigation.filter(item => item.enabled !== false && !pinnedModules.includes(item.href)).map(renderNavItem)}
                </ul> : MAIN_NAV_GROUPS.map(group => {
                    const items = navigation.filter(item => group.paths.includes(item.href) && !pinnedModules.includes(item.href));
                    return <React.Fragment key={group.title}>{renderSection(group.title, items,
                        openGroups.includes(group.title),
                        () => setOpenGroups(current => current.includes(group.title) ? current.filter(title => title !== group.title) : [...current, group.title]))}</React.Fragment>;
                })}

                {!isPartner && (open || isMobile) ? <div className="mx-3 my-2 h-px bg-border" /> : null}
                {!isPartner ? <ul className="space-y-0.5 px-2">{adminNavigation.map(renderNavItem)}</ul> : null}

                {user?.isPlatformAdmin ? (
                    <>
                        {(open || isMobile) ? <div className="mx-3 my-2 h-px bg-border" /> : null}
                        {renderSection('Platform', platformNavigation, platformOpen, () => setPlatformOpen(!platformOpen))}
                    </>
                ) : null}
            </div>
        </>
    );

    if (isMobile) {
        return (
            <Sheet open={open} onOpenChange={(next) => { if (next !== open) toggleDrawer(); }}>
                <SheetContent side="left" showCloseButton={false} className="w-[min(280px,calc(100dvw-32px))] gap-0 bg-sidebar p-0" aria-describedby={undefined}
                    onCloseAutoFocus={(event) => {
                        event.preventDefault();
                        document.getElementById("mobile-navigation-trigger")?.focus();
                    }}>
                    <SheetTitle className="sr-only">Main navigation</SheetTitle>
                    {drawerContent}
                </SheetContent>
            </Sheet>
        );
    }

    return (
        <aside
            aria-label="Main navigation"
            className="sticky top-0 hidden h-dvh shrink-0 flex-col self-start border-r border-sidebar-border bg-sidebar transition-[width] duration-200 ease-in-out motion-reduce:transition-none md:flex"
            style={{ width: open ? drawerWidth : railWidth }}
        >
            {drawerContent}
        </aside>
    );
}
