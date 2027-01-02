"use client";

import { HoverLink } from "@/components/common/hover-link";
import { PageHeader } from "@/components/layout/page-header";
import { SETTINGS_GROUPS, settingsSections } from "@/lib/settings-pages";
import { useSettingsMenuPages } from "./components/sidebar-nav";

// Settings home: one compact card per group that lists its pages, so every page is one click away.
// Cards flow down columns, which packs short and long groups without gaps. Pages whose home is
// elsewhere are linked below.
export default function SettingsHomePage() {
    const { home, elsewhere } = useSettingsMenuPages();
    return (
        <div className="min-w-0">
            <PageHeader title="Settings" description="Set up the workspace for everyone. Your own profile, password and preferences are in My account." />
            <div className="gap-3 sm:columns-2 lg:columns-3 min-[1700px]:columns-4">
                {SETTINGS_GROUPS.map((group) => {
                    const sections = settingsSections(group.key, home.filter((page) => page.group === group.key));
                    if (!sections.length) return null;
                    const Icon = group.icon;
                    const headingId = `settings-group-${group.key}`;
                    return (
                        <section key={group.key} aria-labelledby={headingId} className="mb-3 break-inside-avoid rounded-xl border bg-card px-3 py-2.5">
                            <h2 id={headingId} className="flex items-center gap-2 text-sm font-semibold" title={group.description}>
                                <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                                {group.title}
                            </h2>
                            {sections.map((section) => (
                                <div key={section.title ?? "pages"} className="mt-1 pl-6">
                                    {section.title ? <p className="pt-1 text-[11px] leading-4 text-muted-foreground/80">{section.title}</p> : null}
                                    <ul>
                                        {section.pages.map((page) => (
                                            <li key={page.href}>
                                                <HoverLink href={page.href} title={page.description} className="-mx-1.5 block rounded-md px-1.5 py-0.5 text-sm leading-5 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:py-2">{page.title}</HoverLink>
                                            </li>
                                        ))}
                                    </ul>
                                </div>
                            ))}
                        </section>
                    );
                })}
            </div>
            {elsewhere.length ? (
                <section aria-labelledby="settings-elsewhere" className="mt-1 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm">
                    <h2 id="settings-elsewhere" className="font-semibold">Managed in other places</h2>
                    <ul className="flex flex-wrap gap-x-4 gap-y-1">
                        {elsewhere.map((page) => <li key={page.href}><HoverLink href={page.homeHref ?? page.href} className="text-primary hover:underline">{page.title}</HoverLink></li>)}
                    </ul>
                </section>
            ) : null}
        </div>
    );
}
