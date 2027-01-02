"use client";

import { useEffect, useId, useRef, useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { HoverLink } from "@/components/common/hover-link";
import { ChevronDown, LayoutGrid, Menu, Search } from "lucide-react";
import { Input } from "@/components/ui/input";
import { useNavigationItems } from "@/components/layout/use-navigation-items";
import { cn } from "@/lib/utils";
import { orderedSettingsPages, SETTINGS_GROUPS, SETTINGS_HOME, settingsPageFor, settingsPageLivesElsewhere, settingsPageMatches, settingsSections, type SettingsGroupKey, type SettingsPage } from "@/lib/settings-pages";
import { useVisibleSettingsPages } from "@/hooks/use-settings-pages";

export { useVisibleSettingsPages };

// The pages this person can open, split into the ones whose home is Settings and the ones that live
// elsewhere (Appearance, Voice bots, the Communications pages), so each has one place in the menus.
export function useSettingsMenuPages(): { pages: SettingsPage[]; home: SettingsPage[]; elsewhere: SettingsPage[] } {
    const pages = useVisibleSettingsPages();
    const { items } = useNavigationItems();
    const mainMenu = items.map((item) => item.href);
    return {
        pages,
        home: pages.filter((page) => !settingsPageLivesElsewhere(page, mainMenu)),
        elsewhere: pages.filter((page) => settingsPageLivesElsewhere(page, mainMenu)),
    };
}

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";

// The Settings menu: "Find a setting" on top, then the groups. One group is open at a time (the
// current page's group on arrival; opening another closes it), so the menu stays short whatever a
// group holds. Sub-groups show as small labels. If a group is still taller than the window, the
// list scrolls inside itself and keeps the current page in view; the page behind never grows.
// On narrow screens the same menu sits behind a button.
export function SettingsSidebar() {
    const pathname = usePathname();
    const searchParams = useSearchParams();
    const menuId = useId();
    const listRef = useRef<HTMLDivElement>(null);
    const { pages, home } = useSettingsMenuPages();
    const active = settingsPageFor(pathname, searchParams.toString());
    const activeKey = active?.group ?? null;
    const activeHref = active?.href ?? pathname;
    const [search, setSearch] = useState("");
    const [menuOpen, setMenuOpen] = useState(false);
    // This person's own choice lasts while they stay on the page; another page opens its own group.
    const [choice, setChoice] = useState<{ at: string; open: SettingsGroupKey | null } | null>(null);
    const openKey = choice && choice.at === activeHref ? choice.open : activeKey;

    const searching = search.trim().length > 0;
    // Search also finds the pages that live elsewhere; the page you are on is always listed.
    const listed = searching ? pages.filter((page) => settingsPageMatches(page, search)) : pages.filter((page) => home.includes(page) || page.href === active?.href);
    const onHome = pathname === SETTINGS_HOME;

    // Keep what matters inside the list's own scroll area: the current page on arrival, and the
    // pages of a group that was just opened. Only the list moves, never the page.
    useEffect(() => {
        const list = listRef.current;
        if (!list || list.scrollHeight <= list.clientHeight) return;
        const frame = list.getBoundingClientRect();
        const reveal = (element: Element | null, lead?: Element | null) => {
            if (!element) return;
            const box = element.getBoundingClientRect();
            if (box.bottom > frame.bottom) {
                const room = lead ? lead.getBoundingClientRect().top - frame.top : box.top - frame.top;
                list.scrollTop += Math.min(box.bottom - frame.bottom + 8, Math.max(room, 0));
            } else if (box.top < frame.top) list.scrollTop -= frame.top - box.top + 8;
        };
        const current = list.querySelector('[aria-current="page"]');
        if (current && (!choice || choice.at !== activeHref)) reveal(current);
        else if (openKey) reveal(list.querySelector(`[data-group-panel="${openKey}"]`), list.querySelector(`[data-group-button="${openKey}"]`));
    }, [activeHref, openKey, choice, listed.length]);

    function afterOpening() {
        setMenuOpen(false);
        setSearch("");
        setChoice(null);
    }

    const pageLink = (page: SettingsPage) => {
        const current = active?.href === page.href;
        return (
            <li key={page.href}>
                <HoverLink
                    href={page.href}
                    onClick={afterOpening}
                    aria-current={current ? "page" : undefined}
                    className={cn(
                        "relative flex min-h-[1.625rem] items-center rounded-md px-2 py-0.5 text-[0.8125rem] leading-5 transition-colors duration-150 max-xl:min-h-9",
                        FOCUS,
                        current
                            ? "bg-primary/10 font-medium text-foreground before:absolute before:inset-y-1 before:left-0 before:w-0.5 before:rounded-full before:bg-primary"
                            : "text-muted-foreground hover:bg-muted hover:text-foreground",
                    )}
                >
                    {page.title}
                </HoverLink>
            </li>
        );
    };

    return (
        <nav aria-label="Settings sections" className="min-w-0 self-start xl:sticky xl:top-[calc(var(--app-header-offset)+12px)]">
            <button
                type="button"
                aria-expanded={menuOpen}
                aria-controls={menuId}
                onClick={() => setMenuOpen((open) => !open)}
                className="flex h-10 w-full items-center gap-2 rounded-lg border bg-card px-3 text-left text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring xl:hidden"
            >
                <Menu className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="min-w-0 flex-1 truncate">{active?.title ?? "All settings"}</span>
                <ChevronDown className={cn("size-4 shrink-0 text-muted-foreground transition-transform", menuOpen && "rotate-180")} aria-hidden />
            </button>
            {/* As high as the window allows (the page's own padding taken off; more of it where the chat button sits). */}
            <div id={menuId} className={cn("xl:flex xl:max-h-[calc(100dvh-var(--app-header-offset)-24px)] xl:flex-col xl:in-data-[chat-button=on]:max-h-[calc(100dvh-var(--app-header-offset)-76px)]", menuOpen ? "mt-2 rounded-lg border bg-card p-3 xl:mt-0 xl:rounded-none xl:border-0 xl:bg-transparent xl:p-0" : "hidden")}>
                <div className="relative mb-1.5 shrink-0">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
                    <Input aria-label="Search settings" placeholder="Find a setting" value={search} onChange={(event) => setSearch(event.target.value)} className="pl-8" />
                </div>
                <div ref={listRef} className="min-h-0 xl:flex-1 xl:overflow-y-auto xl:overscroll-contain xl:pr-1">
                    {!searching ? (
                        <HoverLink
                            href={SETTINGS_HOME}
                            onClick={afterOpening}
                            aria-current={onHome ? "page" : undefined}
                            className={cn("flex h-7 items-center gap-2 rounded-md px-2 text-[0.8125rem] font-medium max-xl:h-9", FOCUS, onHome ? "bg-primary/10 text-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground")}
                        >
                            <LayoutGrid className="size-4 shrink-0" aria-hidden />
                            All settings
                        </HoverLink>
                    ) : null}
                    {SETTINGS_GROUPS.map((group) => {
                        const items = orderedSettingsPages(group.key, listed.filter((page) => page.group === group.key));
                        if (!items.length) return null;
                        const open = searching || openKey === group.key;
                        const panelId = `${menuId}-${group.key}`;
                        const GroupIcon = group.icon;
                        const holdsCurrent = activeKey === group.key;
                        return (
                            <div key={group.key}>
                                <button
                                    type="button"
                                    aria-expanded={open}
                                    aria-controls={panelId}
                                    disabled={searching}
                                    data-group-button={group.key}
                                    onClick={() => setChoice({ at: activeHref, open: open ? null : group.key })}
                                    className={cn(
                                        "flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-[0.8125rem] font-medium hover:bg-muted disabled:hover:bg-transparent max-xl:h-9",
                                        FOCUS,
                                        holdsCurrent || open ? "text-foreground" : "text-foreground/80",
                                    )}
                                >
                                    <GroupIcon className={cn("size-4 shrink-0", holdsCurrent ? "text-primary" : "text-muted-foreground")} aria-hidden />
                                    <span className="min-w-0 flex-1 truncate">{group.title}</span>
                                    {!searching ? <ChevronDown className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", !open && "-rotate-90")} aria-hidden /> : null}
                                </button>
                                <div id={panelId} hidden={!open} data-group-panel={group.key} className="mb-1 ml-4 border-l pl-1.5">
                                    {/* Sub-groups are labels, not rows to click. A search lists the matches without them. */}
                                    {(searching ? [{ title: null, pages: items }] : settingsSections(group.key, items)).map((section) => {
                                        const labelId = section.title ? `${panelId}-${section.title.replace(/\W+/g, "-").toLowerCase()}` : undefined;
                                        return (
                                            <div key={section.title ?? "pages"} role={section.title ? "group" : undefined} aria-labelledby={labelId}>
                                                {section.title ? <p id={labelId} className="px-2 pb-0.5 pt-1.5 text-[0.6875rem] leading-4 text-muted-foreground/80">{section.title}</p> : null}
                                                <ul>{section.pages.map(pageLink)}</ul>
                                            </div>
                                        );
                                    })}
                                </div>
                            </div>
                        );
                    })}
                    {!listed.length ? <p className="px-2 py-3 text-sm text-muted-foreground">No settings match. Your own password, two-factor and preferences are in <HoverLink href="/dashboard/account" className="text-primary hover:underline">My account</HoverLink>.</p> : null}
                </div>
            </div>
        </nav>
    );
}
