"use client";

// Sticky record header (UI/UX plan §10.5, decision 7; one line since 23 Dec 2026): back · name ·
// status · owner · company on the left; the quick actions, "+ Add" and "…" on the right. It stays
// opaque, so the timeline never shows through it when scrolled.
import { Fragment } from "react";
import { ArrowLeft, ChevronDown, MoreHorizontal, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

export type DetailMenuItem = {
  label: string;
  onSelect: () => void;
  icon?: React.ReactNode;
  destructive?: boolean;
  separatorBefore?: boolean;
  hidden?: boolean;
};

export function DetailMenuItems({ items }: { items: DetailMenuItem[] }) {
  return items.filter((item) => !item.hidden).map((item, index) => (
    <Fragment key={item.label}>
      {item.separatorBefore && index > 0 ? <DropdownMenuSeparator /> : null}
      <DropdownMenuItem variant={item.destructive ? "destructive" : "default"} onSelect={item.onSelect}>
        {item.icon}
        {item.label}
      </DropdownMenuItem>
    </Fragment>
  ));
}

export function DetailPageHeader({ title, subtitle, meta, onBack, backLabel = "Back", quickActions, addItems = [], menuItems = [] }: {
  title: string;
  // Short facts after the name, e.g. the company; cut off, then hidden, before anything else when
  // space is short. Show the same fact elsewhere on the page.
  subtitle?: React.ReactNode;
  // Inline controls next to the name: status and owner pickers.
  meta?: React.ReactNode;
  onBack: () => void;
  backLabel?: string;
  // Phones use the record's bottom action bar instead of these three (decision 10).
  quickActions?: React.ReactNode;
  addItems?: DetailMenuItem[];
  menuItems?: DetailMenuItem[];
}) {
  return (
    <div className="sticky top-[var(--app-header-offset,56px)] z-20 -mx-2.5 mb-4 border-b bg-background px-2.5 py-2 md:-mx-4 md:px-4">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        {/* The buttons go below when the name would get less than this. */}
        <div className="flex min-w-0 flex-1 items-center gap-2 md:basis-96">
          <Button variant="ghost" size="icon-sm" onClick={onBack} aria-label={backLabel} className="shrink-0 text-muted-foreground">
            <ArrowLeft className="size-4" />
          </Button>
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5 md:flex-nowrap">
            <h1 title={title} className="min-w-0 max-w-full truncate text-lg font-semibold leading-tight">{title}</h1>
            {meta ? <div className="flex min-w-0 max-w-full shrink-0 flex-wrap items-center gap-1 md:flex-nowrap">{meta}</div> : null}
            {/* Takes only the room that is left, and hides when that would show just a letter or two. */}
            {subtitle ? <div className="@container min-w-0 grow basis-full md:basis-0"><p className="hidden truncate text-sm text-muted-foreground @[4rem]:block max-md:text-xs">{subtitle}</p></div> : null}
          </div>
        </div>
        {/* On one line with the name; with very large text it moves below the name and wraps. */}
        <div className="hidden max-w-full shrink-0 flex-wrap items-center gap-2 md:flex">
          {quickActions}
          {addItems.some((item) => !item.hidden) ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="sm"><Plus className="size-4" />Add<ChevronDown className="size-3.5 opacity-70" aria-hidden /></Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-48"><DetailMenuItems items={addItems} /></DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          {menuItems.some((item) => !item.hidden) ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button data-record-menu="" variant="outline" size="icon-sm" aria-label="More actions" title="More actions"><MoreHorizontal className="size-4" /></Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-52"><DetailMenuItems items={menuItems} /></DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>
      </div>
    </div>
  );
}
