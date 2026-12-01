"use client";

import Image from "next/image";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  ArrowLeft, BadgeCheck, BookOpen, Building2, FileText, GraduationCap, Inbox, LogOut, Mail, Menu, RefreshCw, Search, Signpost, Siren, Waypoints, X, type LucideIcon,
} from "lucide-react";
import type { AdminSession } from "@/lib/admin-auth";

type NavItem = { label: string; href: string; icon: LucideIcon; countKey?: string };

// Plan Q10: grouped navigation. The six overlapping catalog screens are merged into Courses and
// Universities; "Needs attention" is the home screen.
const NAV_GROUPS: Array<{ label: string | null; items: NavItem[] }> = [
  { label: null, items: [{ label: "Needs attention", href: "/admin", icon: Siren, countKey: "attention" }] },
  { label: "Catalog", items: [
    { label: "Courses", href: "/admin/courses", icon: GraduationCap, countKey: "courses" },
    { label: "Universities", href: "/admin/universities", icon: Building2, countKey: "universities" },
    { label: "Fees & eligibility", href: "/admin/facts", icon: BadgeCheck },
  ] },
  { label: "Content", items: [
    { label: "Articles", href: "/admin/articles", icon: FileText },
    { label: "Guides", href: "/admin/guides", icon: BookOpen },
  ] },
  { label: "Leads", items: [{ label: "Leads", href: "/admin/leads", icon: Inbox, countKey: "leads" }] },
  { label: "Site", items: [
    { label: "SEO pages", href: "/admin/programmatic-seo", icon: Waypoints },
    { label: "Redirects", href: "/admin/redirects", icon: Signpost },
    { label: "Newsletter", href: "/admin/newsletter", icon: Mail },
    { label: "CRM sync", href: "/admin/crm-sync", icon: RefreshCw },
  ] },
];
const NAV_ITEMS = NAV_GROUPS.flatMap(group => group.items);
// Pages reached from a list keep that list highlighted.
const SECTION_ALIASES: Array<[string, string]> = [["/admin/source-imports", "/admin/facts"], ["/admin/search", "/admin"]];

type AdminSidebarProps = { session: AdminSession; counts: Record<string, number>; children: ReactNode };

export function AdminSidebar(props: AdminSidebarProps) {
  const pathname = usePathname();
  return <AdminSidebarContent key={pathname} pathname={pathname} {...props} />;
}

function AdminSidebarContent({ session, counts, children, pathname }: AdminSidebarProps & { pathname: string }) {
  const [openPath, setOpenPath] = useState<string | null>(null);
  const navigationOpen = openPath === pathname;
  const toggle = useRef<HTMLButtonElement>(null);
  const setNavigationOpen = (open: boolean) => setOpenPath(open ? pathname : null);
  const sectionPath = SECTION_ALIASES.find(([from]) => pathname === from || pathname.startsWith(`${from}/`))?.[1] || pathname;
  const currentSection = NAV_ITEMS.find(item => item.href !== "/admin" && (sectionPath === item.href || sectionPath.startsWith(`${item.href}/`))) || NAV_ITEMS[0];
  const nested = pathname !== currentSection.href;
  const nestedLabel = pathname.endsWith("/new") ? "New" : pathname.startsWith("/admin/search") ? "Search" : pathname.endsWith("/history") ? "History" : pathname.endsWith("/mappings") ? "Field mappings" : pathname.startsWith("/admin/source-imports") ? "Weekly check evidence" : "Details";
  useEffect(() => {
    const media = window.matchMedia("(max-width: 850px)");
    const close = () => setOpenPath(null);
    media.addEventListener("change", close);
    return () => media.removeEventListener("change", close);
  }, []);
  const isActive = (href: string) => (href === "/admin" ? pathname === "/admin" : sectionPath === href || sectionPath.startsWith(`${href}/`));

  async function logout() {
    await fetch("/api/admin/logout", { method: "POST" }).catch(() => null);
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- A full page load after sign-out drops the client router cache, so no admin page rendered for the old session can be shown again.
    window.location.assign("/admin/login");
  }

  return (
    <div className="cms-layout">
      <aside onKeyDown={event => { if (event.key === "Escape" && navigationOpen) { event.preventDefault(); setNavigationOpen(false); toggle.current?.focus(); } }} className="cms-sidebar" data-open={navigationOpen}>
        <div className="cms-sidebar-brand">
          <Link href="/admin" className="cms-brand-link">
            <Image src="/brand/unnatividya-logo-white.svg" alt="Unnati Vidya" width={148} height={24} className="cms-brand-logo" />
            <span className="cms-brand-tag">CMS</span>
          </Link>
          <button ref={toggle} type="button" className="cms-navigation-toggle" aria-expanded={navigationOpen} aria-controls="cms-navigation" onClick={()=>setNavigationOpen(!navigationOpen)}>
            {navigationOpen ? <X size={18} aria-hidden="true" /> : <Menu size={18} aria-hidden="true" />}
            {navigationOpen ? "Close menu" : "Menu"}
          </button>
        </div>
        <nav id="cms-navigation" aria-label="CMS navigation" className="cms-nav">
          <form action="/admin/search" method="get" role="search" className="cms-search" onSubmit={() => setNavigationOpen(false)}>
            <label htmlFor="cms-search-input" className="sr-only">Search the CMS</label>
            <Search size={16} aria-hidden="true" className="cms-search-icon" />
            <input id="cms-search-input" name="q" type="search" placeholder="Search everything" maxLength={200} />
          </form>
          {NAV_GROUPS.map((group, index) => <div className="cms-nav-group" key={group.label || index} role="group" aria-label={group.label || "Home"}>
            {group.label ? <p className="cms-nav-heading" aria-hidden="true">{group.label}</p> : null}
            {group.items.map((item) => {
              const count = item.countKey ? counts[item.countKey] : undefined;
              const active = isActive(item.href);
              const Icon = item.icon;
              return (
                <Link
                  onClick={()=>setNavigationOpen(false)}
                  aria-current={active ? (pathname === item.href ? "page" : "location") : undefined}
                  key={item.href}
                  href={item.href}
                  className="cms-nav-link"
                >
                  <Icon size={18} aria-hidden="true" className="cms-nav-icon" />
                  <span className="cms-nav-label">{item.label}</span>
                  {typeof count === "number" && (item.countKey !== "attention" || count > 0) ? <span className={`cms-nav-count${item.countKey === "attention" ? " is-alert" : ""}`} aria-label={item.countKey === "attention" ? `${count} items need attention` : undefined}>{count}</span> : null}
                </Link>
              );
            })}
          </div>)}
        </nav>
        <div className="cms-account">
          <div className="cms-account-email">{session.email}</div>
          <div className="cms-account-role">Administrator</div>
          <div className="cms-account-actions">
            <Link href="/"><ArrowLeft size={14} aria-hidden="true" />Back to site</Link>
            <button type="button" onClick={logout}><LogOut size={14} aria-hidden="true" />Sign out</button>
          </div>
        </div>
      </aside>

      <div className="cms-main">
        <div className="cms-toolbar">
          <nav aria-label="CMS breadcrumb" className="cms-breadcrumb">
            {pathname === "/admin" ? <span aria-current="page">Needs attention</span> : <>
              <Link href="/admin">Home</Link><span aria-hidden="true">/</span>
              {nested ? <><Link href={currentSection.href}>{currentSection.label}</Link><span aria-hidden="true">/</span><span aria-current="page">{nestedLabel}</span></> : <span aria-current="page">{currentSection.label}</span>}
            </>}
          </nav>
        </div>
        <div className="cms-content">{children}</div>
      </div>
    </div>
  );
}
