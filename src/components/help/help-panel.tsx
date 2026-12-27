"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { ArrowLeft, Check, ChevronRight, CircleHelp, ExternalLink, Link2, PanelsTopLeft, X, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Skeleton } from "@/components/ui/skeleton";
import type { HelpPanelPage } from "@/lib/help/content";
import { HELP_POPULAR } from "@/lib/help/home";
import { helpForScreen, type HelpSearchEntry } from "@/lib/help/search";
import { cn } from "@/lib/utils";
import { HelpBody } from "./help-body";
import { loadHelpIndex } from "./help-index";
import { HelpSearch } from "./help-search";
import { useCopyLink } from "./use-copy-link";

type Place = { path: string; anchor: string | null };

/**
 * The help centre beside the screen it explains, so nobody has to leave what they are doing. On a wide
 * window it takes a column of its own and the screen moves over; on a smaller one it lies on top.
 * `fullPage`: the help centre's own address, with the workspace's logo.
 */
export function HelpPanel({ fullPage, onClose }: { fullPage: string; onClose: () => void }) {
  const pathname = usePathname() ?? "/dashboard";
  const [trail, setTrail] = useState<Place[]>([]);
  const [entries, setEntries] = useState<HelpSearchEntry[]>([]);
  const [failed, setFailed] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const place = trail.at(-1) ?? null;
  const load = useCallback(() => { setFailed(false); loadHelpIndex().then(setEntries).catch(() => setFailed(true)); }, []);
  useEffect(() => { load(); panel.current?.focus(); }, [load]);
  // What is fixed to the right edge of a wide window (the chat button) moves over too.
  useEffect(() => {
    document.documentElement.style.setProperty("--help-panel", "400px");
    return () => { document.documentElement.style.removeProperty("--help-panel"); };
  }, []);
  // What was pressed is gone from the panel after a move, so the panel itself takes the focus.
  const open = useCallback((path: string, anchor: string | null = null) => { setTrail((now) => [...now, { path, anchor }]); panel.current?.focus(); }, []);
  const about = helpForScreen(entries, pathname);
  const [address, query] = fullPage.split("?");
  const outside = place ? `${address}/${place.path}${query ? `?${query}` : ""}${place.anchor ? `#${place.anchor}` : ""}` : fullPage;

  return (
    <aside
      ref={panel} tabIndex={-1} aria-label="Help" data-slot="help-panel"
      onKeyDown={(event) => { if (event.key === "Escape" && !event.defaultPrevented) onClose(); }}
      className="fixed inset-y-0 right-0 z-[45] flex w-full flex-col border-l bg-card shadow-dialog outline-none sm:w-[400px] xl:sticky xl:top-0 xl:z-20 xl:h-dvh xl:shrink-0 xl:shadow-none print:hidden"
    >
      <div className="flex h-12 shrink-0 items-center gap-1 border-b px-2">
        {place ? <IconButton size="icon-sm" variant="ghost" label="Back" onClick={() => { setTrail((now) => now.slice(0, -1)); panel.current?.focus(); }}><ArrowLeft className="size-4" /></IconButton> : null}
        <h2 className="flex-1 px-1.5 text-sm font-semibold">Help</h2>
        <Button asChild size="sm" variant="ghost"><a href={outside} target="_blank" rel="noopener"><ExternalLink aria-hidden className="size-4" />Full page<span className="sr-only"> (opens in a new tab)</span></a></Button>
        <IconButton size="icon-sm" variant="ghost" label="Close help" onClick={onClose}><X className="size-4" /></IconButton>
      </div>
      <div className="shrink-0 border-b p-3"><HelpSearch onPick={open} /></div>
      {place ? <PanelPage key={`${place.path}#${place.anchor ?? ""}#${trail.length}`} place={place} onOpen={open} /> : (
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto bg-background p-3">
          {failed ? <p role="alert" className="text-sm text-muted-foreground">The help pages couldn&apos;t be loaded. <button type="button" onClick={load} className="text-primary underline underline-offset-4">Try again</button></p> : null}
          {about.length ? (
            <Rows id="help-about" title="About this screen" icon={PanelsTopLeft}>
              {about.map((page) => <Row key={page.path} onClick={() => open(page.path)} title={page.title} text={page.summary} />)}
            </Rows>
          ) : null}
          <Rows id="help-often" title="Often asked" icon={CircleHelp}>
            {HELP_POPULAR.map((item) => <Row key={item.text} onClick={() => open(item.to)} title={item.text} />)}
          </Rows>
        </div>
      )}
    </aside>
  );
}

function Rows({ id, title, icon: Icon, children }: { id: string; title: string; icon: LucideIcon; children: React.ReactNode }) {
  return (
    <section aria-labelledby={id} className="rounded-xl border bg-card">
      <h3 id={id} className="flex items-center gap-2 border-b px-3 py-2.5 text-sm font-semibold"><Icon aria-hidden className="size-4 text-primary" />{title}</h3>
      <ul className="p-1">{children}</ul>
    </section>
  );
}

function Row({ title, text, onClick }: { title: string; text?: string; onClick: () => void }) {
  return (
    <li>
      <button type="button" onClick={onClick} className="flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-10">
        <span className="min-w-0 flex-1"><span className={cn("block text-sm", text && "font-medium")}>{title}</span>{text ? <span className="block text-sm text-muted-foreground">{text}</span> : null}</span>
        <ChevronRight aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      </button>
    </li>
  );
}

function PanelPage({ place, onOpen }: { place: Place; onOpen: (path: string, anchor?: string | null) => void }) {
  const [page, setPage] = useState<HelpPanelPage | null>(null);
  const [failed, setFailed] = useState(false);
  const [tries, setTries] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const { copied, copy, copyFrom } = useCopyLink(place.path);
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    fetch(`/help/panel/${place.path}`, { signal: controller.signal })
      .then((response) => { if (!response.ok) throw new Error(String(response.status)); return response.json(); })
      .then((found: HelpPanelPage) => { if (!controller.signal.aborted) setPage(found); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [place.path, tries]);
  useEffect(() => {
    if (!page || !place.anchor) return;
    const target = box.current?.querySelector<HTMLElement>(`[id="${CSS.escape(place.anchor)}"]`);
    const question = target?.closest("details");
    if (question) question.open = true;
    target?.scrollIntoView({ block: "start" });
  }, [page, place.anchor]);
  // A link to another help page opens here; a step's number copies its address.
  const click = (event: React.MouseEvent) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || copyFrom(event)) return;
    const link = event.target instanceof Element ? event.target.closest("a") : null;
    const to = link?.getAttribute("href")?.match(/^\/help\/([a-z-]+\/[a-z0-9-]+)(?:#(.+))?$/);
    if (to) { event.preventDefault(); onOpen(to[1], to[2] ?? null); }
  };
  return (
    <div ref={box} onClickCapture={click} className="min-h-0 flex-1 overflow-y-auto bg-background p-3">
      {failed ? <p role="alert" className="text-sm text-muted-foreground">This page couldn&apos;t be loaded. <button type="button" onClick={() => setTries((now) => now + 1)} className="text-primary underline underline-offset-4">Try again</button></p>
        : !page ? <div className="space-y-3" role="status"><span className="sr-only">Loading</span><Skeleton className="h-6 w-2/3" /><Skeleton className="h-4 w-full" /><Skeleton className="h-40 w-full" /></div>
          : (
            <article className="space-y-4">
              <header className="space-y-1.5">
                <h3 className="text-lg font-semibold tracking-tight">{page.title}</h3>
                <p className="text-sm text-muted-foreground">{page.summary}</p>
                <Button size="sm" variant="outline" onClick={() => void copy()}>{copied ? <Check aria-hidden className="size-4 text-primary" /> : <Link2 aria-hidden className="size-4" />}<span role="status">{copied ? "Link copied" : "Copy link"}</span></Button>
              </header>
              {page.module ? <p className="rounded-lg border bg-muted px-3 py-2 text-sm">This is part of <strong className="font-semibold">{page.module}</strong>. If you can&apos;t find it, your workspace may not have it: ask your admin.</p> : null}
              <HelpBody blocks={page.blocks} />
              {page.related.length ? (
                <section aria-label="Related pages" className="space-y-1 border-t pt-3">
                  <h4 className="text-sm font-semibold">Related pages</h4>
                  <ul>{page.related.map((item) => <li key={item.path}><button type="button" onClick={() => onOpen(item.path)} className="py-1 text-left text-sm text-primary underline-offset-4 hover:underline">{item.title}</button></li>)}</ul>
                </section>
              ) : null}
            </article>
          )}
    </div>
  );
}
