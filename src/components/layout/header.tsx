'use client';

import * as React from 'react';
import { useRouter, usePathname } from 'next/navigation';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuSeparator,
    DropdownMenuSub,
    DropdownMenuSubContent,
    DropdownMenuSubTrigger,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { CircleHelp, Keyboard, LogOut, Menu, Monitor, Moon, Palette, Plus, Search, Settings, Sun, UserRound } from 'lucide-react';
import { useTheme } from 'next-themes';
import { useAuth } from '@/providers/auth-provider';
import { NotificationBell } from './notification-bell';
import { HelpLink, useHelpAddress } from './help-link';
import { useHelpVisible } from '@/components/help/use-help-visible';
import { AgentAvailabilityToggle } from './agent-availability-toggle';
import { useRecordContext } from '@/hooks/use-record-context';
import { createMenuItems } from '@/lib/create-menu';
import { CreateTaskDialog } from '@/components/tasks/create-task-dialog';
import { lazyWindow, useOpenedOnce } from '@/components/common/lazy-window';
import { SearchOpening, SearchOpeningContext, whenIdle } from './search-opening';
import { useTicketAccess } from '@/components/internal-tickets/ticket-summary-provider';
import { useModuleEnabled } from '@/components/auth/feature-gate';
import { canUseApplications } from '@/lib/application-access';
import { useRegisterShortcut, useKeyboardShortcutsHelp, useShortcutLabel } from '@/lib/keyboard-shortcuts';
import { emitRecordsChanged } from '@/lib/records-events';
import { useModuleAccess } from '@/hooks/use-module-access';
import { useCanCreateAnyType, useRecordAccess } from '@/hooks/use-record-access';
import Link from "next/link";
import { WorkspaceBrand } from "@/components/brand/workspace-brand";

// The header is on every page of the app, so what it opens is downloaded when it is first opened
// (UI review 23 Dec 2026, S3): search, and the Create windows for a lead, opportunity, activity, case,
// internal ticket and application. The task window stays in the header's own script: closed, it still reports a task
// save that finished after its page was left (create-task-dialog).
const loadGlobalSearch = () => import('@/components/search/global-search').then((loaded) => loaded.GlobalSearch);
const loadCreateLead = () => import('@/app/dashboard/leads/create-lead-dialog').then((loaded) => loaded.CreateLeadDialog);
const loadCreateOpportunity = () => import('@/app/dashboard/opportunities/create-opportunity-dialog').then((loaded) => loaded.CreateOpportunityDialog);
const loadCreateActivity = () => import('@/app/dashboard/activities/create-activity-dialog').then((loaded) => loaded.CreateActivityDialog);
const loadCreateCase = () => import('@/components/cases/create-case-button').then((loaded) => loaded.CreateCaseButton);
const loadRaiseTicket = () => import('@/components/internal-tickets/raise-ticket-button').then((loaded) => loaded.RaiseTicketForPage);
const loadCreateApplication = () => import('@/components/applications/create-application-dialog').then((loaded) => loaded.CreateApplicationDialog);
// While search is on its way its own field stands in (search-opening), so typing is never lost.
const GlobalSearch = lazyWindow(loadGlobalSearch, { loading: SearchOpening });
const CreateLeadDialog = lazyWindow(loadCreateLead);
const CreateOpportunityDialog = lazyWindow(loadCreateOpportunity);
const CreateActivityDialog = lazyWindow(loadCreateActivity);
const CreateCaseButton = lazyWindow(loadCreateCase);
const RaiseTicketForPage = lazyWindow(loadRaiseTicket);
const CreateApplicationDialog = lazyWindow(loadCreateApplication);
// Downloads ahead of the click; a failure here is reported when the window is actually opened.
const preload = (...loaders: Array<() => Promise<unknown>>) => { for (const load of loaders) void load().catch(() => undefined); };
const CREATE_LOADERS = { lead: loadCreateLead, opportunity: loadCreateOpportunity, activity: loadCreateActivity, case: loadCreateCase, ticket: loadRaiseTicket, application: loadCreateApplication } as const;

export function Header({ onToggleNavigation, navigationOpen, helpOpen, onToggleHelp }: { onToggleNavigation: () => void; navigationOpen: boolean; helpOpen: boolean; onToggleHelp: () => void }) {
    const { user, logout } = useAuth();
    const { theme, setTheme } = useTheme();
    const router = useRouter();
    const pathname = usePathname();
    const { openHelp } = useKeyboardShortcutsHelp();
    const helpAddress = useHelpAddress();
    const helpVisible = useHelpVisible();
    const searchShortcut = useShortcutLabel({ key: 'k', meta: true });

    // Dialog Control States
    const [createLeadOpen, setCreateLeadOpen] = React.useState(false);
    const [createTaskOpen, setCreateTaskOpen] = React.useState(false);
    const [createOpportunityOpen, setCreateOpportunityOpen] = React.useState(false);
    const [createActivityOpen, setCreateActivityOpen] = React.useState(false);
    const [createCaseOpen, setCreateCaseOpen] = React.useState(false);
    const [raiseTicketOpen, setRaiseTicketOpen] = React.useState(false);
    const [createApplicationOpen, setCreateApplicationOpen] = React.useState(false);
    const [searchOpen, setSearchOpen] = React.useState(false);
    const [createMenuOpen, setCreateMenuOpen] = React.useState(false);

    // The record on screen (lead, opportunity, case or application) and what it implies.
    const { record: contextRecord, defaults: contextDefaults } = useRecordContext(pathname, createMenuOpen || searchOpen);
    const serviceDeskEnabled = useModuleEnabled('SERVICE_DESK');
    const { canRaise: canRaiseTicket } = useTicketAccess();
    const catalogEnabled = useModuleEnabled('PRODUCT_CATALOG');

    // Create needs "write" on the module -- the rule the server enforces (lib/module-access.ts).
    // Leads, opportunities and activities also need Create in the permission template (21 Dec 2026).
    const can = useModuleAccess();
    const { can: canRecord } = useRecordAccess();
    const canCreateOpportunityType = useCanCreateAnyType('opportunities');
    const canCreateActivityType = useCanCreateAnyType('activities');
    const canAccessModule = (key: string) => can(key, 'write')
        && (key === 'leads' ? canRecord('leads', 'create') : key === 'opportunities' ? canCreateOpportunityType : key === 'activities' ? canCreateActivityType : true);

    const menuItems = createMenuItems({
        canWrite: canAccessModule,
        opportunityEnabled: user?.features?.opportunityEnabled !== false,
        serviceDeskEnabled,
        ticketsAllowed: canRaiseTicket,
        applicationsAllowed: catalogEnabled && canUseApplications(user as any, 'create'),
    });

    // Cmd/Ctrl+K opens global search / command palette from anywhere in the dashboard shell --
    // now registered through the shared keyboard-shortcut system (gap checklist Module 10) so it
    // participates in the enablement toggle, conflict handling, and the discoverable help
    // overlay, instead of a standalone listener only this one shortcut had.
    useRegisterShortcut({
        id: 'open-search',
        combo: { key: 'k', meta: true },
        description: 'Open search / command palette',
        group: 'Global',
        handler: () => setSearchOpen((current) => !current),
    });
    useRegisterShortcut({
        id: 'open-create-menu',
        combo: { key: 'c' },
        description: 'Open the Create menu',
        group: 'Global',
        handler: () => setCreateMenuOpen(true),
    });

    // Search is fetched as soon as the browser is idle after the page loads. Ctrl/Cmd+K is followed by
    // typing straight away: until the code is there, SearchOpening holds the same field and keeps what
    // is typed (`typedAhead`), which search then starts with. The Create windows are fetched when the
    // Create menu opens, which is before one of them is picked.
    React.useEffect(() => whenIdle(() => preload(loadGlobalSearch)), []);
    const [typedAhead, setTypedAhead] = React.useState('');
    const searchOpening = React.useMemo(() => ({ open: searchOpen, text: typedAhead, onText: setTypedAhead, onClose: () => setSearchOpen(false) }), [searchOpen, typedAhead]);
    const menuKey = menuItems.join(',');
    React.useEffect(() => {
        if (!createMenuOpen) return;
        const offered = menuKey.split(',');
        preload(...Object.entries(CREATE_LOADERS).filter(([kind]) => offered.includes(kind)).map(([, load]) => load));
    }, [createMenuOpen, menuKey]);
    // Each is mounted the first time it is opened and stays mounted, as it was before.
    const searchOpened = useOpenedOnce(searchOpen);
    const createLeadOpened = useOpenedOnce(createLeadOpen);
    const createOpportunityOpened = useOpenedOnce(createOpportunityOpen);
    const createActivityOpened = useOpenedOnce(createActivityOpen);
    const createCaseOpened = useOpenedOnce(createCaseOpen);
    const raiseTicketOpened = useOpenedOnce(raiseTicketOpen);

    // The person's name, not an email prefix (UI/UX plan §11.6 M).
    const displayName = user?.name?.trim() || user?.email?.split('@')[0] || 'Account';
    const initials = (user?.name?.trim()
        ? user.name.trim().split(/\s+/).slice(0, 2).map((part: string) => part.charAt(0)).join('')
        : user?.email?.substring(0, 2) || 'U').toUpperCase();

    return (
        <header className="border-b bg-card text-foreground">
            <div className="flex min-h-12 min-w-0 flex-wrap items-center justify-between gap-2 px-3 py-1.5 md:px-5">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                    <Button id="mobile-navigation-trigger" variant="ghost" size="icon" className="shrink-0 md:hidden" aria-label="Open navigation" aria-expanded={navigationOpen} onClick={onToggleNavigation}>
                        <Menu className="size-5" />
                    </Button>
                    {/* The menu holds the full logo; on phones, where it's closed, the mark stands in. */}
                    <Link href="/dashboard" aria-label="Workspace home" className="shrink-0 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:hidden">
                        <WorkspaceBrand compact className="size-7" />
                    </Link>

                    {/* Global Search */}
                    <div className="flex min-w-0 flex-1 md:mr-4">
                        <button
                            type="button"
                            aria-label="Search or run a command"
                            onClick={() => setSearchOpen(true)}
                            onPointerEnter={() => preload(loadGlobalSearch)}
                            onFocus={() => preload(loadGlobalSearch)}
                            className="flex h-8 min-w-0 w-full max-w-[600px] items-center rounded-lg border border-transparent bg-muted px-3 py-1 max-md:h-10 text-left transition-colors hover:bg-surface-container-highest focus-visible:border-primary focus-visible:bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20"
                        >
                            <Search className="size-5 shrink-0 text-muted-foreground sm:mr-2" />
                            <span className="hidden min-w-0 flex-1 truncate text-sm text-muted-foreground sm:block">
                                Search or run a command…
                            </span>
                            {searchShortcut ? <span className="hidden shrink-0 rounded-md border bg-background px-1.5 py-0.5 text-xs font-medium text-muted-foreground sm:inline-block">{searchShortcut}</span> : null}
                        </button>
                    </div>
                </div>

                <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
                    {/* Quick Create */}
                    <DropdownMenu open={createMenuOpen} onOpenChange={setCreateMenuOpen}>
                        <DropdownMenuTrigger asChild>
                            <Button size="sm" className="px-2 sm:px-3" aria-label="Create record">
                                <Plus className="size-4" />
                                <span className="hidden sm:inline">Create</span>
                            </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                            {/* Record creates only (UI/UX plan §11.6 M); lists, reports, campaigns and
                                automations are created from their own pages. */}
                            {menuItems.includes('lead') && <DropdownMenuItem onSelect={() => setCreateLeadOpen(true)}>Lead</DropdownMenuItem>}
                            {menuItems.includes('opportunity') && <DropdownMenuItem onSelect={() => setCreateOpportunityOpen(true)}>Opportunity</DropdownMenuItem>}
                            {menuItems.includes('task') && <DropdownMenuItem onSelect={() => setCreateTaskOpen(true)}>Task</DropdownMenuItem>}
                            {menuItems.includes('activity') && <DropdownMenuItem onSelect={() => setCreateActivityOpen(true)}>Activity</DropdownMenuItem>}
                            {menuItems.includes('case') && <DropdownMenuItem onSelect={() => setCreateCaseOpen(true)}>Case</DropdownMenuItem>}
                            {menuItems.includes('ticket') && <DropdownMenuItem onSelect={() => setRaiseTicketOpen(true)}>Internal ticket</DropdownMenuItem>}
                            {menuItems.includes('application') && <DropdownMenuItem onSelect={() => setCreateApplicationOpen(true)}>Application</DropdownMenuItem>}
                        </DropdownMenuContent>
                    </DropdownMenu>

                    <AgentAvailabilityToggle />

                    <NotificationBell />

                    <HelpLink open={helpOpen} onToggle={onToggleHelp} />

                    <div className="mx-1 hidden h-8 w-px bg-border md:block" />

                    <div className="ml-1 flex items-center gap-3">
                        <div className="hidden max-w-44 text-right xl:block">
                            <div className="truncate text-sm font-medium">{displayName}</div>
                            {user?.tenantName ? <div className="truncate text-xs text-muted-foreground">{user.tenantName}</div> : null}
                        </div>

                        <DropdownMenu>
                            <Tooltip>
                                <TooltipTrigger asChild>
                                    <DropdownMenuTrigger asChild>
                                        <button aria-label="Account menu" className="rounded-full p-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20">
                                            <Avatar className="size-9">
                                                <AvatarFallback className="bg-primary text-primary-foreground text-sm font-semibold">
                                                    {initials}
                                                </AvatarFallback>
                                            </Avatar>
                                        </button>
                                    </DropdownMenuTrigger>
                                </TooltipTrigger>
                                <TooltipContent>Profile</TooltipContent>
                            </Tooltip>
                            <DropdownMenuContent align="end" className="min-w-[220px]">
                                <DropdownMenuLabel>
                                    <div className="truncate text-sm font-medium">{displayName}</div>
                                    <div className="truncate text-xs font-normal text-muted-foreground">{user?.email}</div>
                                    {user?.tenantName ? <div className="truncate text-xs font-normal text-muted-foreground">{user.tenantName}</div> : null}
                                </DropdownMenuLabel>
                                <DropdownMenuSeparator />
                                {helpVisible ? (
                                    <DropdownMenuItem asChild>
                                        <a href={helpAddress} target="_blank" rel="noopener">
                                            <CircleHelp className="size-4" />
                                            Help centre
                                        </a>
                                    </DropdownMenuItem>
                                ) : null}
                                <DropdownMenuItem onSelect={openHelp}>
                                    <Keyboard className="size-4" />
                                    Keyboard shortcuts
                                    <span className="ml-auto text-xs text-muted-foreground">Shift ?</span>
                                </DropdownMenuItem>
                                <DropdownMenuItem onSelect={() => router.push('/dashboard/account')}>
                                    <UserRound className="size-4" />
                                    My account
                                </DropdownMenuItem>
                                {/* Light/dark right here; the accent colour is in My account › Preferences. */}
                                <DropdownMenuSub>
                                    <DropdownMenuSubTrigger>
                                        <Palette className="size-4" />
                                        Theme
                                    </DropdownMenuSubTrigger>
                                    <DropdownMenuSubContent>
                                        <DropdownMenuRadioGroup value={theme ?? 'system'} onValueChange={setTheme}>
                                            <DropdownMenuRadioItem value="light"><Sun className="size-4" />Light</DropdownMenuRadioItem>
                                            <DropdownMenuRadioItem value="dark"><Moon className="size-4" />Dark</DropdownMenuRadioItem>
                                            <DropdownMenuRadioItem value="system"><Monitor className="size-4" />Same as device</DropdownMenuRadioItem>
                                        </DropdownMenuRadioGroup>
                                        <DropdownMenuSeparator />
                                        <DropdownMenuItem onSelect={() => router.push('/dashboard/account/preferences')}>Accent colour…</DropdownMenuItem>
                                    </DropdownMenuSubContent>
                                </DropdownMenuSub>
                                {user?.isTenantAdmin || user?.isPlatformAdmin ? (
                                    <DropdownMenuItem onSelect={() => router.push('/dashboard/settings')}>
                                        <Settings className="size-4" />
                                        Settings
                                    </DropdownMenuItem>
                                ) : null}
                                <DropdownMenuItem onSelect={logout}>
                                    <LogOut className="size-4" />
                                    Log out
                                </DropdownMenuItem>
                            </DropdownMenuContent>
                        </DropdownMenu>
                    </div>
                </div>

                {/* Global Dialogs */}
                {searchOpened ? (
                    <SearchOpeningContext.Provider value={searchOpening}>
                    <GlobalSearch
                        open={searchOpen}
                        onOpenChange={setSearchOpen}
                        initialQuery={typedAhead}
                        onCreateLead={menuItems.includes('lead') ? () => setCreateLeadOpen(true) : undefined}
                        onCreateOpportunity={menuItems.includes('opportunity') ? () => setCreateOpportunityOpen(true) : undefined}
                        onCreateActivity={menuItems.includes('activity') ? () => setCreateActivityOpen(true) : undefined}
                        onCreateTask={menuItems.includes('task') ? () => setCreateTaskOpen(true) : undefined}
                    />
                    </SearchOpeningContext.Provider>
                ) : null}
                <CreateTaskDialog
                    open={createTaskOpen}
                    onClose={() => setCreateTaskOpen(false)}
                    onCreated={() => emitRecordsChanged('task')}
                    leadId={contextDefaults.leadId}
                    opportunityId={contextDefaults.opportunityId}
                />
                {createLeadOpened ? (
                    <CreateLeadDialog
                        open={createLeadOpen}
                        onOpenChange={setCreateLeadOpen}
                        onSuccess={() => emitRecordsChanged('lead')}
                        trigger={<span hidden />}
                    />
                ) : null}
                {createOpportunityOpened ? (
                    <CreateOpportunityDialog
                        open={createOpportunityOpen}
                        onOpenChange={setCreateOpportunityOpen}
                        onSuccess={() => emitRecordsChanged('opportunity')}
                        trigger={<span hidden />}
                        defaultLeadId={contextDefaults.leadId}
                    />
                ) : null}
                {createActivityOpened ? (
                    <CreateActivityDialog
                        open={createActivityOpen}
                        onOpenChange={setCreateActivityOpen}
                        onSuccess={() => emitRecordsChanged('activity')}
                        trigger={<span hidden />}
                        defaultLeadId={contextDefaults.leadId}
                        defaultOpportunityId={contextDefaults.opportunityId}
                    />
                ) : null}
                {serviceDeskEnabled && createCaseOpened ? (
                    <CreateCaseButton open={createCaseOpen} onOpenChange={setCreateCaseOpen} relatedLeadId={contextDefaults.leadId} relatedOpportunityId={contextDefaults.opportunityId} requesterName={contextDefaults.requesterName} requesterEmail={contextDefaults.requesterEmail} requesterPhone={contextDefaults.requesterPhone} />
                ) : null}
                {canRaiseTicket && raiseTicketOpened ? <RaiseTicketForPage open={raiseTicketOpen} onOpenChange={setRaiseTicketOpen} record={contextRecord} /> : null}
                {createApplicationOpen ? <CreateApplicationDialog open onClose={() => setCreateApplicationOpen(false)} defaults={{ leadId: contextDefaults.leadId, opportunityId: contextDefaults.opportunityId }} /> : null}
            </div>
        </header>
    );
}
