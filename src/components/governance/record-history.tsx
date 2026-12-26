"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, History, ListFilter } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { summarizeEntry } from "@/lib/display/change-value";
import type { ChangeEntry, HistoryPage } from "@/types/record-feed";
import { FeedRow, useOpenSet, type FeedRowModel } from "@/components/record-feed/feed-row";
import { ErrorState } from "@/components/common/error-state";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { cn } from "@/lib/utils";

const ICONS: Record<ChangeEntry["action"], string> = { CREATE: "CirclePlus", UPDATE: "Pencil", DELETE: "Trash2", MERGE: "Merge", UNMERGE: "Split", RESTORE: "ArchiveRestore" };

export function entryToRow(entry: ChangeEntry, noun: string): FeedRowModel {
  const summaryIsComplete = entry.action === "UPDATE" && entry.changes.length === 1 && entry.changes[0].type !== "LONG_TEXT";
  return {
    id: entry.id,
    icon: ICONS[entry.action] ?? "History",
    title: summarizeEntry(entry, noun),
    by: entry.by,
    at: entry.at,
    details: [{ label: "Changed by", type: "DATETIME", value: entry.at, actor: entry.by }],
    reason: entry.reason,
    changes: summaryIsComplete ? [] : entry.changes,
  };
}

const NOUNS: Record<string, string> = { LEAD: "Lead", OPPORTUNITY: "Opportunity", CASE: "Case", APPLICATION: "Application", TASK: "Task" };

// The History tab: the record's own field changes, grouped per save, 25 at a time, each line
// opening in place.
export function RecordHistory({ entityType, entityId }: { entityType: string; entityId: string }) {
  const noun = NOUNS[entityType] ?? "Record";
  const [items, setItems] = useState<ChangeEntry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [failed, setFailed] = useState(false);
  const [fieldFilter, setFieldFilter] = useState<string[]>([]);
  const [filterOpen, setFilterOpen] = useState(false);
  const { isOpen, toggle } = useOpenSet();

  const inFlight = useRef<AbortController | null>(null);
  const fetchPage = useCallback(async (after: string | null, signal?: AbortSignal): Promise<HistoryPage> => {
    const page = await apiFetch<HistoryPage>(`/governance/history/${entityType}/${encodeURIComponent(entityId)}${after ? `?cursor=${encodeURIComponent(after)}` : ""}`, { signal });
    return Array.isArray(page) ? { items: [], nextCursor: null } : page;
  }, [entityType, entityId]);

  // A different record or a retry cancels what is still in flight, so a late answer can't overwrite it.
  const load = useCallback(async () => {
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    setLoading(true);
    setLoadingMore(false);
    setFailed(false);
    setFieldFilter([]);
    setItems([]);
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
  }, [load]);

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

  const availableLabels = useMemo(() => [...new Set(items.flatMap((item) => item.changes.map((change) => change.label)))], [items]);
  const shown = fieldFilter.length ? items.filter((item) => item.changes.some((change) => fieldFilter.includes(change.label))) : items;
  const toggleField = (label: string) => setFieldFilter((current) => (current.includes(label) ? current.filter((value) => value !== label) : [...current, label]));

  if (loading) return <div className="space-y-2" aria-busy="true">{Array.from({ length: 4 }).map((_, index) => <Skeleton key={index} className="h-14" />)}</div>;
  if (failed && !items.length) return <ErrorState description="History could not be loaded." onRetry={load} />;
  if (!items.length) {
    return (
      <div className="py-6 text-center">
        <History size={20} className="mx-auto mb-2 text-muted-foreground" aria-hidden />
        <p className="text-sm font-medium">No changes yet</p>
        <p className="text-sm text-muted-foreground">Changes to this {noun.toLowerCase()}&apos;s fields will appear here.</p>
        {cursor ? <div className="mt-3"><Button variant="outline" size="sm" isLoading={loadingMore} onClick={loadOlder}>Load older changes</Button></div> : null}
      </div>
    );
  }
  return (
    <div className="space-y-3">
      {availableLabels.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <Popover open={filterOpen} onOpenChange={setFilterOpen}>
            <PopoverTrigger asChild>
              <Button variant="outline" size="sm" className="h-auto min-h-[34px] max-w-full w-full justify-start whitespace-normal rounded-xl font-semibold sm:w-80">
                <ListFilter className="size-4" />
                {fieldFilter.length > 0 ? `${fieldFilter.length} selected` : "Filter fields"}
              </Button>
            </PopoverTrigger>
            <PopoverContent className="w-80 max-w-[calc(100dvw-2rem)] p-0" align="start">
              <Command>
                <CommandInput aria-label="Search audit fields" placeholder="Search fields" />
                <CommandList>
                  <CommandEmpty>No fields found.</CommandEmpty>
                  <CommandGroup>
                    {availableLabels.map((label) => (
                      <CommandItem key={label} value={label} onSelect={() => toggleField(label)}>
                        <Check className={cn("size-4", fieldFilter.includes(label) ? "opacity-100" : "opacity-0")} />
                        {label}
                        <span className="sr-only">{fieldFilter.includes(label) ? ", selected" : ", not selected"}</span>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                </CommandList>
              </Command>
            </PopoverContent>
          </Popover>
          {fieldFilter.length > 0 && <Button variant="ghost" size="sm" onClick={() => setFieldFilter([])}>Clear field filters</Button>}
        </div>
      )}
      <ul className="divide-y rounded-lg border">
        {shown.map((entry) => <FeedRow key={entry.id} row={entryToRow(entry, noun)} open={isOpen(entry.id)} onToggle={() => toggle(entry.id)} />)}
      </ul>
      {failed ? <ErrorState variant="inline" description="Older changes couldn't be loaded." onRetry={loadOlder} /> : null}
      {cursor ? <div className="text-center"><Button variant="outline" size="sm" isLoading={loadingMore} onClick={loadOlder}>Load older changes</Button></div> : null}
    </div>
  );
}
