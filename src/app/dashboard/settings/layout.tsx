"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { Fragment, Suspense } from "react";
import { ChevronRight } from "lucide-react";
import { PAGE_WIDE } from "@/components/layout/page-width";
import { cn } from "@/lib/utils";
import { SettingsSidebar } from "./components/sidebar-nav";
import { RoleGuard } from "@/components/auth/role-guard";
import { SETTINGS_HOME, settingsBreadcrumb, settingsPageFor } from "@/lib/settings-pages";

// Settings is for admins (decision 8); everyone's own pages are in My account. The breadcrumb
// reads "Settings › Group › Page" (§11.5), without the group when it has the page's name.
export default function SettingsLayout({ children }: { children: React.ReactNode }) {
    return <RoleGuard requiredRole="Tenant Admin" fallbackRoute="/dashboard/account">
        {/* useSearchParams (the open section picks the active menu item) needs a Suspense boundary. */}
        <Suspense fallback={null}>
            <SettingsShell>{children}</SettingsShell>
        </Suspense>
    </RoleGuard>;
}

function SettingsShell({ children }: { children: React.ReactNode }) {
    const pathname = usePathname();
    const searchParams = useSearchParams();
    const page = settingsPageFor(pathname, searchParams.toString());
    const onHome = pathname === SETTINGS_HOME;
    return (
        <div className={cn("mx-auto grid min-w-0 grid-cols-1 gap-x-5 gap-y-2 xl:grid-cols-[clamp(224px,14rem,26vw)_minmax(0,1fr)]", PAGE_WIDE)}>
            {/* The menu starts at the top of the page, beside the breadcrumb, so it has the whole height. */}
            <SettingsSidebar />
            <div className="min-w-0" data-slot="settings-content">
                {!onHome ? (
                    <nav aria-label="Breadcrumb" className="mb-2 text-sm text-muted-foreground">
                        <ol className="flex flex-wrap items-center gap-1">
                            <li><Link href={SETTINGS_HOME} className="rounded-sm hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">Settings</Link></li>
                            {page ? settingsBreadcrumb(page).map((part, index, parts) => (
                                <Fragment key={part}>
                                    <li aria-hidden><ChevronRight className="size-3.5" /></li>
                                    <li>{index < parts.length - 1 ? part : pathname === page.href.split("?")[0]
                                        ? <span aria-current="page" className="text-foreground">{part}</span>
                                        : <Link href={page.href} className="rounded-sm hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{part}</Link>}</li>
                                </Fragment>
                            )) : null}
                        </ol>
                    </nav>
                ) : null}
                {children}
            </div>
        </div>
    );
}
