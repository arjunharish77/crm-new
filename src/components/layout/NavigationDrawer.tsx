'use client';

import * as React from 'react';
import { usePathname } from 'next/navigation';
import Link from 'next/link';
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, ShieldCheck } from 'lucide-react';
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { useAuth } from '@/providers/auth-provider';
import { useCachedPersonalization } from '@/lib/personalization-cache';
import { activeNavigationHref } from '@/lib/navigation-access';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { WorkspaceBrand } from '@/components/brand/workspace-brand';
import { TabCount } from '@/components/ui/tabs';
import { useNavigationItems, type NavigationItem } from './use-navigation-items';

// 224 px; a little wider when the browser's text is set larger, so the names stay readable and the page keeps its room.
const drawerWidth = "clamp(224px, 14rem, 22vw)";
const railWidth = 64;
const ALWAYS_OPEN = ["My work", "Sales"];

// The main menu. What it lists, and for whom, is in use-navigation-items.tsx (search uses it too).
export function NavigationDrawer({ open, isMobile, toggleDrawer }: { open: boolean; isMobile: boolean; toggleDrawer: () => void }) {
    const pathname = usePathname();
    const { user } = useAuth();
    const { groups, settings } = useNavigationItems();
    const items = groups.flatMap((group) => group.items);

    // Super Admins get one way into the platform area; its own menu lists its pages.
    const platform: NavigationItem | null = user?.isPlatformAdmin ? { name: 'Platform admin', href: '/platform-admin', icon: ShieldCheck } : null;
    const activeHref = activeNavigationHref(pathname, [...items, settings, platform].filter((item) => !!item).map((item) => item.href));

    const [closedGroups, setClosedGroups] = React.useState<string[]>([]);
    const [openedGroups, setOpenedGroups] = React.useState<string[]>(ALWAYS_OPEN);
    const activeGroup = groups.find((group) => group.items.some((item) => item.href === activeHref))?.title ?? null;
    // The group holding the current page is open (also on the server render) until you close it, and
    // stays open when you move on.
    React.useEffect(() => {
        if (!activeGroup) return;
        setOpenedGroups((current) => current.includes(activeGroup) ? current : [...current, activeGroup]);
        setClosedGroups((current) => current.filter((title) => title !== activeGroup));
    }, [activeGroup, pathname]);
    const isGroupOpen = (title: string) => !closedGroups.includes(title) && (openedGroups.includes(title) || title === activeGroup);
    const toggleGroup = (title: string) => {
        if (isGroupOpen(title)) setClosedGroups((current) => [...current, title]);
        else {
            setClosedGroups((current) => current.filter((item) => item !== title));
            setOpenedGroups((current) => current.includes(title) ? current : [...current, title]);
        }
    };
    const [pinnedOpen, setPinnedOpen] = React.useState(true);
    // "Pinned modules": read from the personalization cache GeneralSettingsProvider fills (no second
    // fetch), and updated live when they change in My account › Preferences.
    const personalization = useCachedPersonalization();
    const pinnedModules = React.useMemo<string[]>(() => {
        const pinned = personalization?.pinnedModules;
        return Array.isArray(pinned) ? pinned.filter((href): href is string => typeof href === 'string') : [];
    }, [personalization]);

    const renderNavItem = (item: NavigationItem) => {
        const active = item.href === activeHref;
        const Icon = item.icon;
        const labelVisible = open || isMobile;

        const button = (
            <Link
                href={item.href}
                aria-label={item.count ? `${item.name}, ${item.count} ${item.countWord ?? "waiting"}` : item.name}
                aria-current={active ? "page" : undefined}
                onClick={() => { if (isMobile) toggleDrawer(); }}
                // Quiet navigation (UI/UX plan decision 24): the active item is a light grey fill
                // with a 2px accent bar and medium-weight text; nothing else is coloured.
                className={cn(
                    "group relative flex min-h-8 w-full items-center rounded-md px-3 text-sm font-medium max-md:min-h-10 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    labelVisible ? "justify-start gap-3" : "mx-auto size-10 justify-center px-0",
                    active
                        ? "bg-muted text-foreground before:absolute before:inset-y-1.5 before:left-0 before:w-0.5 before:rounded-full before:bg-primary"
                        : "text-muted-foreground hover:bg-muted hover:text-foreground"
                )}
            >
                <span className="flex size-6 shrink-0 items-center justify-center text-current [&>svg]:size-[18px]">
                    <Icon aria-hidden />
                </span>
                {labelVisible ? (
                    <span className="min-w-0 flex-1 truncate">{item.name}</span>
                ) : item.count ? <span aria-hidden className="absolute right-1 top-1 size-2 rounded-full bg-primary" /> : null}
                {labelVisible && item.count ? <TabCount aria-hidden>{item.count}</TabCount> : null}
            </Link>
        );

        return (
            <li key={item.href}>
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
        items: NavigationItem[],
        isOpen: boolean,
        onToggle: () => void,
    ) => {
        if (items.length === 0) return null;

        const labelVisible = open || isMobile;

        if (!labelVisible) {
            return (
                <div className="relative mb-2">
                    <ul className="space-y-0.5 px-2">{items.map(renderNavItem)}</ul>
                </div>
            );
        }

        return (
            <div className="mb-2">
                <button
                    type="button"
                    onClick={onToggle}
                    aria-expanded={isOpen}
                    className="mb-0.5 flex min-h-7 w-full items-center justify-between rounded-md px-3 text-xs max-md:min-h-9 font-medium text-subtle-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                    <span>{title}</span>
                    {isOpen ? <ChevronUp className="size-4" /> : <ChevronDown className="size-4" />}
                </button>
                {isOpen ? <ul className="space-y-0.5 px-2">{items.map(renderNavItem)}</ul> : null}
            </div>
        );
    };

    const pinnedItems = [...items, ...(settings ? [settings] : [])].filter((item) => pinnedModules.includes(item.href));

    const drawerContent = (
        <>
            <div className="flex min-h-12 items-center justify-between px-3">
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
                {pinnedItems.length > 0 ? (
                    <>
                        {renderSection('Pinned', pinnedItems, pinnedOpen, () => setPinnedOpen(!pinnedOpen))}
                        <div className="mx-3 my-2 h-px bg-border" />
                    </>
                ) : null}

                {groups.map((group, index) => {
                    const rest = group.items.filter((item) => !pinnedModules.includes(item.href));
                    if (!rest.length) return null;
                    if (!group.title) return <ul key="main" className="space-y-1 px-2">{rest.map(renderNavItem)}</ul>;
                    return (
                        <React.Fragment key={group.title}>
                            {/* On the icon rail a thin line stands in for the group's name. */}
                            {!(open || isMobile) && index > 0 ? <div className="mx-4 mb-2 h-px bg-border" aria-hidden /> : null}
                            {renderSection(group.title, rest, isGroupOpen(group.title), () => toggleGroup(group.title!))}
                        </React.Fragment>
                    );
                })}

                {settings || platform ? (
                    <>
                        <div className="mx-3 my-2 h-px bg-border" />
                        <ul className="space-y-0.5 px-2">{[settings, platform].filter((item) => !!item).map(renderNavItem)}</ul>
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
