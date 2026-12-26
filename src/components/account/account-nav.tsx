"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Bell, Bot, History, KeyRound, SlidersHorizontal, UserRound } from "lucide-react";
import { useMyAiApps } from "@/hooks/use-my-ai-apps";
import { cn } from "@/lib/utils";

const PAGES = [
    { title: "Profile", href: "/dashboard/account", icon: UserRound },
    { title: "Preferences", href: "/dashboard/account/preferences", icon: SlidersHorizontal },
    { title: "Notifications", href: "/dashboard/account/notifications", icon: Bell },
    { title: "Sign-in & security", href: "/dashboard/account/security", icon: KeyRound },
    { title: "My activity", href: "/dashboard/account/activity", icon: History },
] as const;
// Only for a person whose workspace has AI apps and opened them for them (docs/crm/modules/mcp.md).
const PAGES_WITH_AI_APPS = [...PAGES, { title: "AI apps", href: "/dashboard/account/ai-apps", icon: Bot }] as const;

/** The pages of My account this person has: the menu here and the search box show the same. */
export function useAccountPages(when = true) {
    return useMyAiApps(when) ? PAGES_WITH_AI_APPS : PAGES;
}

// My account's menu (UI/UX plan decision 8): the same quiet style as the Settings menu.
export function AccountNav() {
    const pathname = usePathname();
    const pages = useAccountPages();
    return (
        <nav aria-label="My account" className="min-w-0 self-start lg:sticky lg:top-[calc(var(--app-header-offset,56px)+16px)]">
            <ul className="flex gap-1 overflow-x-auto [scrollbar-width:none] lg:flex-col lg:overflow-visible">
                {pages.map((page) => {
                    const active = pathname === page.href;
                    const Icon = page.icon;
                    return (
                        <li key={page.href} className="shrink-0">
                            <Link
                                href={page.href}
                                aria-current={active ? "page" : undefined}
                                className={cn(
                                    "relative flex min-h-9 items-center gap-2 rounded-md px-2 py-1.5 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                                    active ? "bg-muted text-foreground lg:before:absolute lg:before:inset-y-1.5 lg:before:left-0 lg:before:w-0.5 lg:before:rounded-full lg:before:bg-primary" : "text-muted-foreground hover:bg-muted hover:text-foreground",
                                )}
                            >
                                <Icon className="size-4 shrink-0" aria-hidden />
                                <span className="whitespace-nowrap">{page.title}</span>
                            </Link>
                        </li>
                    );
                })}
            </ul>
        </nav>
    );
}
