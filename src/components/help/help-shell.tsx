"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import { ChevronRight, Menu, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { TenantBrand, usePublicTenantBranding } from "@/components/brand/tenant-brand";
import type { HelpMenu } from "@/lib/help/content";
import { cn } from "@/lib/utils";
import { HelpSearch } from "./help-search";

export function HelpShell({ menu, children }: { menu: HelpMenu; children: React.ReactNode }) {
  const brand = usePublicTenantBranding("help-workspace");
  const pathname = usePathname() ?? "/help";
  const [menuOpen, setMenuOpen] = useState(false);
  const [, , here] = pathname.split("/");
  // The first page lists every topic itself, so the menu beside it would say everything twice.
  const home = pathname === "/help";
  return (
    <div className="min-h-screen bg-background text-foreground">
      <a href="#help-content" className="sr-only z-50 rounded-md bg-card px-3 py-2 text-sm focus:not-sr-only focus:absolute focus:left-3 focus:top-3">Skip to the page</a>
      <header className="sticky top-0 z-40 border-b bg-card print:hidden">
        <div className="flex h-14 items-center gap-3 px-3 md:px-5">
          <Button variant="ghost" size="icon" className="lg:hidden" aria-label={menuOpen ? "Close the menu" : "Open the menu"} aria-expanded={menuOpen} aria-controls="help-menu" onClick={() => setMenuOpen(!menuOpen)}>
            {menuOpen ? <X className="size-5" /> : <Menu className="size-5" />}
          </Button>
          <Link href="/help" aria-label="Help centre home" className="flex min-w-0 shrink-0 items-center gap-3 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <span className="hidden border-r pr-3 sm:block"><TenantBrand {...brand} className="h-7" /></span>
            <span className="text-sm font-semibold">Help centre</span>
          </Link>
          <div className="mx-auto min-w-0 max-w-md flex-1">{home ? null : <HelpSearch />}</div>
          <Button asChild variant="outline" size="sm" className="shrink-0 max-md:hidden"><a href="/dashboard">Open the CRM</a></Button>
        </div>
      </header>
      <div className="flex">
        <nav id="help-menu" aria-label="Help topics" className={cn("w-64 shrink-0 border-r bg-card print:hidden lg:sticky lg:top-14 lg:h-[calc(100vh-3.5rem)] lg:overflow-y-auto", home ? "lg:hidden" : "lg:block", menuOpen ? "fixed inset-x-0 bottom-0 top-14 z-30 w-full overflow-y-auto border-r-0" : "hidden")}>
          {/* On a phone the search needs the room in the bar above. */}
          <div className="p-3 pb-0 md:hidden"><Button asChild variant="outline" className="w-full"><a href="/dashboard">Open the CRM</a></Button></div>
          <ul className="space-y-0.5 p-3">
            {menu.map((section) => <MenuSection key={section.slug} section={section} here={here} pathname={pathname} onOpen={() => setMenuOpen(false)} />)}
          </ul>
        </nav>
        <main id="help-content" className="min-w-0 flex-1">{children}</main>
      </div>
    </div>
  );
}

type MenuPart = HelpMenu[number];
const GROUP_BUTTON = "flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-10";

function MenuSection({ section, here, pathname, onOpen }: { section: MenuPart; here?: string; pathname: string; onOpen: () => void }) {
  const [open, toggle] = useFold(section.slug === here);
  return (
    <li>
      <button type="button" aria-expanded={open} onClick={toggle} className={cn(GROUP_BUTTON, "min-h-8 text-sm font-medium")}><Arrow open={open} />{section.title}</button>
      {open ? (
        <ul className="mb-1 ml-4 space-y-0.5 border-l pl-2">
          {section.groups.map((group) => group.title
            ? <MenuGroup key={group.title} title={group.title} section={section.slug} articles={group.articles} pathname={pathname} onOpen={onOpen} />
            : <MenuPages key="all" section={section.slug} articles={group.articles} pathname={pathname} onOpen={onOpen} />)}
        </ul>
      ) : null}
    </li>
  );
}

function MenuGroup({ title, section, articles, pathname, onOpen }: { title: string; section: string; articles: MenuPart["groups"][number]["articles"]; pathname: string; onOpen: () => void }) {
  const [open, toggle] = useFold(articles.some((article) => pathname === `/help/${section}/${article.slug}`));
  return (
    <li>
      <button type="button" aria-expanded={open} onClick={toggle} className={cn(GROUP_BUTTON, "text-sm text-muted-foreground hover:text-foreground")}><Arrow open={open} />{title}</button>
      {open ? <ul className="ml-3 space-y-0.5 border-l pl-2"><MenuPages section={section} articles={articles} pathname={pathname} onOpen={onOpen} /></ul> : null}
    </li>
  );
}

function MenuPages({ section, articles, pathname, onOpen }: { section: string; articles: MenuPart["groups"][number]["articles"]; pathname: string; onOpen: () => void }) {
  return articles.map((article) => {
    const address = `/help/${section}/${article.slug}`;
    return <li key={article.slug}><Link href={address} prefetch={false} onClick={onOpen} aria-current={pathname === address ? "page" : undefined} className={cn("block rounded-md px-2 py-1 text-sm hover:bg-muted hover:text-foreground max-md:py-2.5", pathname === address ? "bg-primary/10 font-medium text-foreground" : "text-muted-foreground")}>{article.title}</Link></li>;
  });
}

const Arrow = ({ open }: { open: boolean }) => <ChevronRight aria-hidden className={cn("size-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none", open && "rotate-90")} />;

/** The part holding the current page is open until someone closes it; moving on to another part starts afresh. */
function useFold(current: boolean): [boolean, () => void] {
  const [choice, setChoice] = useState<{ at: boolean; open: boolean } | null>(null);
  const open = choice && choice.at === current ? choice.open : current;
  return [open, () => setChoice({ at: current, open: !open })];
}
