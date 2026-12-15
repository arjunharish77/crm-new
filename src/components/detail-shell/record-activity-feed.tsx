"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { FileText } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDate, parseWorkspaceDate } from "@/lib/date-format";
import type { ActivityType } from "@/types/activities";
import type { FeedItem, FeedPage } from "@/types/record-feed";
import { FeedRow, useOpenSet, type FeedRowModel } from "@/components/record-feed/feed-row";
import { latestActivityText, MessageHistoryDialog, MessageTimelinePanel } from "@/components/record-feed/message-timeline";
import { REALTIME_RESYNC_EVENT, RECORD_INVALIDATED_EVENT } from "@/lib/realtime-events";
import { ErrorState } from "@/components/common/error-state";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";

type Range = "all" | "7d" | "30d" | "90d";
const RANGE_LABEL: Record<Range, string> = { all: "Any time", "7d": "Last 7 days", "30d": "Last 30 days", "90d": "Last 90 days" };
const RANGE_DAYS: Record<Exclude<Range, "all">, number> = { "7d": 7, "30d": 30, "90d": 90 };

export function feedItemToRow(item: FeedItem, options: { onOpenMessage?: (ref: string) => void; now?: Date } = {}): FeedRowModel {
  const message = item.message;
  return {
    id: item.id, icon: item.icon, color: item.color, muted: item.kind === "deleted",
    title: item.title, meta: item.outcome?.label ?? null,
    // P2 WP-L: an email's card says what happened last ("Latest activity: Delivered at 12:30 AM").
    excerpt: message ? latestActivityText(message.latest, options.now) ?? item.excerpt : item.excerpt,
    by: item.addedBy, at: item.at,
    // Moved up by a later event: the card keeps its own time, shown with its date.
    atFull: !!item.sortAt && formatWorkspaceDate(parseWorkspaceDate(item.sortAt)) !== formatWorkspaceDate(parseWorkspaceDate(item.at)),
    details: item.details, links: item.links, history: item.history,
    extra: message && options.onOpenMessage ? <MessageTimelinePanel message={message} onOpen={() => options.onOpenMessage!(message.ref)} /> : undefined,
  };
}

// The feed's order key (P2 WP-L): an item sorts by `sortAt` when a later event moved it.
const sortKey = (item: FeedItem) => item.sortAt ?? item.at;

/**
 * Merges a freshly fetched first page into what is shown (a realtime refresh): the first page wins,
 * older items already loaded stay below it (minus any that moved up into it), so nothing is
 * duplicated and loaded history isn't thrown away. Returns the items and whether the old cursor is
 * still the right one (older pages were kept).
 */
export function mergeFeedHead(current: FeedItem[], head: FeedItem[], headHasMore: boolean): { items: FeedItem[]; keptOlder: boolean } {
  if (!headHasMore || !head.length) return { items: head, keptOlder: false };
  const ids = new Set(head.map((item) => item.id));
  const last = head[head.length - 1];
  const lastAt = Date.parse(sortKey(last));
  const older = current.filter((item) => {
    if (ids.has(item.id)) return false;
    const at = Date.parse(sortKey(item));
    return at < lastAt || (at === lastAt && item.id < last.id);
  });
  return { items: [...head, ...older], keptOlder: older.length > 0 };
}

export function groupRowsByDay(items: FeedItem[], today = new Date()) {
  const todayLabel = formatWorkspaceDate(today);
  const yesterdayLabel = formatWorkspaceDate(new Date(today.getTime() - 86_400_000));
  const groups: Array<{ label: string; items: FeedItem[] }> = [];
  for (const item of items) {
    const date = formatWorkspaceDate(parseWorkspaceDate(sortKey(item)));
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
  // P2 WP-L: the record's opaque realtime ref (from the feed response) and the open history modal.
  const [realtimeRef, setRealtimeRef] = useState<string | null>(null);
  const [openMessage, setOpenMessage] = useState<string | null>(null);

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
      setRealtimeRef(page.realtime?.ref ?? null);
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

  // Realtime (P2 WP-L): a matching record invalidation, a reconnect, or the tab becoming visible
  // refetches the first page and merges it in; coalesced, and skipped while another load runs.
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const itemsRef = useRef<FeedItem[]>(items);
  useEffect(() => { itemsRef.current = items; }, [items]);
  const refreshHead = useCallback(() => {
    if (refreshTimer.current) return;
    refreshTimer.current = setTimeout(async () => {
      refreshTimer.current = null;
      if (inFlight.current && !inFlight.current.signal.aborted && (loading || loadingMore)) return;
      try {
        const page = await fetchPage(null);
        const merged = mergeFeedHead(itemsRef.current, page.items, !!page.nextCursor);
        setItems(merged.items);
        if (!merged.keptOlder) setCursor(page.nextCursor);
        if (page.realtime?.ref) setRealtimeRef(page.realtime.ref);
      } catch {
        // The next signal (or a reload) tries again; the shown list stays as it is.
      }
    }, 300);
  }, [fetchPage, loading, loadingMore]);

  useEffect(() => {
    const onInvalidated = (event: Event) => {
      const refs = (event as CustomEvent<{ refs?: string[] }>).detail?.refs ?? [];
      if (realtimeRef && refs.includes(realtimeRef)) refreshHead();
    };
    const onResync = () => refreshHead();
    const onVisible = () => { if (document.visibilityState === "visible") refreshHead(); };
    window.addEventListener(RECORD_INVALIDATED_EVENT, onInvalidated);
    window.addEventListener(REALTIME_RESYNC_EVENT, onResync);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener(RECORD_INVALIDATED_EVENT, onInvalidated);
      window.removeEventListener(REALTIME_RESYNC_EVENT, onResync);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [realtimeRef, refreshHead]);

  useEffect(() => () => { if (refreshTimer.current) clearTimeout(refreshTimer.current); }, []);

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
                  {group.items.map((item) => <FeedRow key={item.id} row={feedItemToRow(item, { onOpenMessage: setOpenMessage })} open={isOpen(item.id)} onToggle={() => toggle(item.id)} />)}
                </ul>
              </section>
            ))}
          </div>
          {failed ? <ErrorState variant="inline" description="Older activity couldn't be loaded." onRetry={loadOlder} /> : null}
          {cursor ? <div className="text-center"><Button variant="outline" size="sm" isLoading={loadingMore} onClick={loadOlder}>Load older activity</Button></div> : null}
        </>
      )}
      <MessageHistoryDialog messageRef={openMessage} open={!!openMessage} onOpenChange={(next) => { if (!next) setOpenMessage(null); }} />
    </div>
  );
}
