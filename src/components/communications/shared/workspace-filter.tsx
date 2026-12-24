"use client";

import { Search } from "lucide-react";
import { Input } from "@/components/ui/input";
import { OptionSelect } from "@/components/communications/shared/option-select";

// PA-07 (Piece 3 UI audit, 21 Dec 2026): the Super Admin workspace tables (Controls, Email domains,
// Credits) get a search box and a quick filter, so they stay usable with many workspaces.

export type WorkspaceFilterMode = "all" | "enabled" | "problems";

/** Rows matching the search (workspace name and any extra text) and the chosen filter. Pure, for tests. */
export function filterWorkspaceRows<T extends { tenantName: string | null }>(
  rows: readonly T[],
  search: string,
  mode: WorkspaceFilterMode,
  tests: { enabled?: (row: T) => boolean; problems?: (row: T) => boolean; text?: (row: T) => string },
): T[] {
  const term = search.trim().toLowerCase();
  return rows.filter((row) => {
    if (term && !`${row.tenantName ?? ""} ${tests.text?.(row) ?? ""}`.toLowerCase().includes(term)) return false;
    if (mode === "enabled" && tests.enabled && !tests.enabled(row)) return false;
    if (mode === "problems" && tests.problems && !tests.problems(row)) return false;
    return true;
  });
}

export function WorkspaceFilterBar({ id, search, onSearch, mode, onMode, enabledLabel, problemsLabel, shown, total }: {
  id: string;
  search: string;
  onSearch: (value: string) => void;
  mode: WorkspaceFilterMode;
  onMode: (mode: WorkspaceFilterMode) => void;
  enabledLabel?: string;
  problemsLabel?: string;
  shown: number;
  total: number;
}) {
  const options = [
    { value: "all", label: "All workspaces" },
    ...(enabledLabel ? [{ value: "enabled", label: enabledLabel }] : []),
    ...(problemsLabel ? [{ value: "problems", label: problemsLabel }] : []),
  ];
  return (
    <div className="flex min-w-0 flex-wrap items-end gap-3" data-workspace-filter>
      <div className="relative min-w-0 flex-1 basis-56">
        <label htmlFor={`${id}-search`} className="sr-only">Search workspaces</label>
        <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
        <Input id={`${id}-search`} value={search} placeholder="Search workspaces" className="pl-8" onChange={(event) => onSearch(event.target.value)} />
      </div>
      {options.length > 1 ? (
        <div className="w-56 min-w-0">
          <label htmlFor={`${id}-mode`} className="sr-only">Show</label>
          <OptionSelect id={`${id}-mode`} value={mode} onValueChange={(next) => onMode((next || "all") as WorkspaceFilterMode)} options={options} />
        </div>
      ) : null}
      <p className="text-xs text-muted-foreground" role="status">{shown === total ? `${total} ${total === 1 ? "workspace" : "workspaces"}` : `${shown} of ${total} workspaces`}</p>
    </div>
  );
}
