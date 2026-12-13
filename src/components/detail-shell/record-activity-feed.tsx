"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { FileText } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDate, parseWorkspaceDate } from "@/lib/date-format";
import type { ActivityType } from "@/types/activities";
import type { FeedItem, FeedPage } from "@/types/record-feed";
import { FeedRow, useOpenSet, type FeedRowModel } from "@/components/record-feed/feed-row";
import { ErrorState } from "@/components/common/error-state";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";

type Range = "all" | "7d" | "30d" | "90d";
const RANGE_LABEL: Record<Range, string> = { all: "Any time", "7d": "Last 7 days", "30d": "Last 30 days", "90d": "Last 90 days" };
const RANGE_DAYS: Record<Exclude<Range, "all">, number> = { "7d": 7, "30d": 30, "90d": 90 };

export function feedItemToRow(item: FeedItem): FeedRowModel {
  return {
    id: item.id, icon: item.icon, color: item.color, muted: item.kind === "deleted",
    title: item.title, meta: item.outcome?.label ?? null, excerpt: item.excerpt, by: item.addedBy, at: item.at,
    details: item.details, links: item.links, history: item.history,
  };
}

export function groupRowsByDay(items: FeedItem[], today = new Date()) {
  const todayLabel = formatWorkspaceDate(today);
  const yesterdayLabel = formatWorkspaceDate(new Date(today.getTime() - 86_400_000));
  const groups: Array<{ label: string; items: FeedItem[] }> = [];
  for (const item of items) {
    const date = formatWorkspaceDate(parseWorkspaceDate(item.at));
    const label = date === todayLabel ? "Today" : date === yesterdayLabel ? "Yesterday" : date;
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.items.push(item);
    else groups.push({ label, items: [item] });
  }
  return groups;
}

// A record's Activity tab: activities, notes and deleted items,
// newest first, 25 at a time from the server. Each line opens in place; read-only.
export function RecordActivityFeed({ entityType, entityId, refreshKey = 0 }: { entityType: "lead" | "opportunity"; entityId: string; refreshKey?: number }) {
  const [types, setTypes] = useState<ActivityType[]>([]);
  const [kind, setKind] = useState<string>("all");
  const [range, setRange] = useState<Range>("all");
  const [items, setItems] = useState<FeedItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [failed, setFailed] = useState(false);
  const { isOpen, toggle } = useOpenSet();

  useEffect(() => {
    apiFetch<ActivityType[]>("/activity-types").then((rows) => setTypes(Array.isArray(rows) ? rows.filter((type: any) => type.isActive !== false) : [])).catch(() => setTypes([]));
  }, []);

  // One request at a time: a new filter or refresh cancels what is still in flight, so a slow
  // answer for the old filter can't replace the current one.
  const inFlight = useRef<AbortController | null>(null);
  const fetchPage = useCallback(async (after: string | null, signal?: AbortSignal) => {
    const params = new URLSearchParams({ kind });
    if (range !== "all") params.set("since", new Date(Date.now() - RANGE_DAYS[range] * 86_400_000).toISOString());
    if (after) params.set("cursor", after);
    return apiFetch<FeedPage>(`/records/${entityType}/${encodeURIComponent(entityId)}/feed?${params.toString()}`, { signal });
  }, [entityType, entityId, kind, range]);

  const load = useCallback(async () => {
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    setLoading(true);
    setLoadingMore(false);
    setFailed(false);
    setCursor(null);
    try {
      const page = await fetchPage(null, controller.signal);
      if (controller.signal.aborted) return;
      setItems(page.items);
      setCursor(page.nextCursor);
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [fetchPage]);

  useEffect(() => {
    load();
    return () => inFlight.current?.abort();
  }, [load, refreshKey]);

  const loadOlder = async () => {
    if (!cursor) return;
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    setLoadingMore(true);
    try {
      const page = await fetchPage(cursor, controller.signal);
      if (controller.signal.aborted) return;
      setItems((current) => [...current, ...page.items.filter((item) => !current.some((existing) => existing.id === item.id))]);
      setCursor(page.nextCursor);
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      if (!controller.signal.aborted) setLoadingMore(false);
    }
  };

  const chips = [{ value: "all", label: "All" }, ...types.map((type) => ({ value: type.id, label: type.name })), { value: "notes", label: "Notes" }];

  return (
    <div className="space-y-3">
      {/* chips and date menu: unchanged markup from the previous version */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="radiogroup" aria-label="Show" className="flex min-w-0 max-w-full gap-1 overflow-x-auto [scrollbar-width:none]">
          {chips.map((chip) => (
            <button key={chip.value} type="button" role="radio" aria-checked={kind === chip.value} onClick={() => setKind(chip.value)}
              className={cn("h-7 shrink-0 rounded-full border px-2.5 text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                kind === chip.value ? "border-transparent bg-selected text-primary" : "border-border-strong text-muted-foreground hover:bg-muted")}>
              {chip.label}
            </button>
          ))}
        </div>
        <Select value={range} onValueChange={(value) => setRange(value as Range)}>
          <SelectTrigger size="sm" aria-label="Date range" className="w-36"><SelectValue /></SelectTrigger>
          <SelectContent>{(Object.keys(RANGE_LABEL) as Range[]).map((option) => <SelectItem key={option} value={option}>{RANGE_LABEL[option]}</SelectItem>)}</SelectContent>
        </Select>
      </div>
      {loading ? (
        <div className="space-y-2" aria-busy="true">{Array.from({ length: 4 }).map((_, index) => <Skeleton key={index} className="h-14" />)}</div>
      ) : failed && !items.length ? (
        <ErrorState variant="inline" description="Activity couldn't be loaded." onRetry={load} />
      ) : !items.length ? (
        <div className="py-10 text-center">
          <FileText size={20} className="mx-auto mb-2 text-muted-foreground" aria-hidden />
          <p className="text-sm font-medium">No activity yet</p>
          <p className="text-sm text-muted-foreground">{kind === "all" && range === "all" ? "Calls, messages, notes and other activity will appear here." : "Nothing matches this filter."}</p>
        </div>
      ) : (
        <>
          <div className="flex flex-col gap-4">
            {groupRowsByDay(items).map((group) => (
              <section key={group.label} aria-label={group.label}>
                <h4 className="mb-1 text-xs font-medium text-muted-foreground">{group.label}</h4>
                <ul className="divide-y rounded-lg border">
                  {group.items.map((item) => <FeedRow key={item.id} row={feedItemToRow(item)} open={isOpen(item.id)} onToggle={() => toggle(item.id)} />)}
                </ul>
              </section>
            ))}
          </div>
          {failed ? <ErrorState variant="inline" description="Older activity couldn't be loaded." onRetry={loadOlder} /> : null}
          {cursor ? <div className="text-center"><Button variant="outline" size="sm" isLoading={loadingMore} onClick={loadOlder}>Load older activity</Button></div> : null}
        </>
      )}
    </div>
  );
}
