"use client"
import { storageGet, storageSet } from "@/lib/storage";

import * as React from "react"
import {
  type ColumnDef,
  type RowData,
  type RowSelectionState,
  type SortingState,
  type VisibilityState,
  flexRender,
  getCoreRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  useReactTable,
} from "@tanstack/react-table"
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, ChevronsUpDown, Columns3, Rows3, Rows4 } from "lucide-react"
import { Skeleton } from "@/components/ui/skeleton"

import { segmentedItemClass, segmentedListClass } from "@/components/ui/segmented"
import { cn } from "@/lib/utils"
import { ownSelectionOffer, pageAfterRowsChange, sameRowIds } from "@/lib/table-paging"
import { usePhoneWidth } from "@/hooks/use-phone-width"
import { useCachedPersonalization } from "@/lib/personalization-cache"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { EmptyState, type EmptyStateProps } from "@/components/common/empty-state"
import { ErrorState } from "@/components/common/error-state"

export type Density = "compact" | "comfortable"

export interface DataTableProps<TData> {
  columns: ColumnDef<TData, any>[]
  data: TData[]
  getRowId?: (row: TData) => string
  loading?: boolean
  // Rows that were just changed here and are being read again: drawn as waiting, so nobody sees them as they were (useKeptList).
  isRowWaiting?: (row: TData) => boolean
  emptyState?: Omit<EmptyStateProps, "action"> & { action?: React.ReactNode }
  // A failed fetch must never look like "zero results" -- pass the error message (or `true`
  // for a generic one) and this renders ErrorState with a retry button instead of EmptyState.
  error?: string | boolean | null
  onRetry?: () => void
  onRowClick?: (row: TData) => void

  // Selection — controlled, array-of-ids to match the app's existing convention.
  enableRowSelection?: boolean
  rowSelectionIds?: string[]
  onRowSelectionIdsChange?: (ids: string[]) => void

  // "select all matching filter, not just this page" banner — same UX the app
  // already had, ported as-is rather than redesigned.
  totalItems?: number
  isAllSelected?: boolean
  onSelectAllFiltered?: () => void
  onClearSelection?: () => void

  // Pagination — server-side by default (this app fetches one page at a time).
  manualPagination?: boolean
  pageIndex?: number
  pageSize?: number
  pageSizeOptions?: number[]
  onPaginationChange?: (page: { pageIndex: number; pageSize: number }) => void

  // Density toggle (baseline UX requirement) — persisted per-table when a
  // storageKey is given, otherwise just in-memory for the session.
  storageKey?: string
  defaultDensity?: Density

  toolbarActions?: React.ReactNode
  className?: string

  // --- Phase 1 upgrade (UI/UX plan item 4). All opt-in, so screens move over one at a time. ---
  // Sorting. Server-side: pass `sort` and `onSortChange` and fetch in that order. Client-side
  // (only when every row is loaded): `clientSort`. A column is sortable when its def sets
  // `enableSorting: true`.
  sort?: { id: string; desc: boolean } | null
  onSortChange?: (sort: { id: string; desc: boolean } | null) => void
  clientSort?: boolean
  // Keeps the header visible while the rows scroll inside a box of this height (e.g. "70vh").
  stickyHeader?: boolean
  maxHeight?: string
  // Per-row actions in a last column; clicks there never open the row.
  rowActions?: (row: TData) => React.ReactNode
  // Below the md breakpoint, rows render as these cards instead of a table. The selection box and
  // `rowActions` are added beside each card, so a card doesn't repeat them.
  mobileCard?: (row: TData) => React.ReactNode
  // Columns hidden until the user chooses otherwise in the column picker, e.g. { email: false }.
  defaultColumnVisibility?: VisibilityState
  // Columns take exactly their `size` (shared out over any spare width) and long text is cut with an
  // ellipsis, so the default columns fit the page; more columns than fit scroll sideways as before.
  fixedLayout?: boolean
  // A download of the rows on screen, with this file name. Only for lists of settings (see Table);
  // lists of records use QueueExportButton.
  exportName?: string
}

const NO_ROW_IDS: string[] = [];

// Row actions stay visible at the right edge when the table scrolls sideways.
const STICKY_ACTIONS_HEAD = "sticky right-0 z-[1] bg-card shadow-[inset_1px_0_0_var(--border)]"
const STICKY_ACTIONS_CELL = "sticky right-0 z-[1] bg-card shadow-[inset_1px_0_0_var(--border)] group-hover:bg-muted group-data-[state=selected]:bg-selected"

// Rows are 36px, or 32px compact (second UI review, 23 Dec 2026): 18 to 20 rows at 1440x900.
const DENSITY_ROW_CLASS: Record<Density, string> = {
  compact: "h-8",
  comfortable: "h-9",
};
const DENSITY_CELL_CLASS: Record<Density, string> = {
  compact: "py-0.5",
  comfortable: "py-1",
};

// Gap checklist Module 10's "user workspace personalization" item, "compact/comfortable
// density" sub-item -- a real per-user backend default (User.preferences.density, set from the
// "My Workspace" settings tab), read from the localStorage cache GeneralSettingsProvider already
// populates (no extra network round-trip per table). A table's own explicit per-table choice
// (data-table-density:<storageKey>) always wins once it exists -- this default only applies
// before the user has ever touched this specific table's own toggle.
//
// The saved value is read while rendering (UI review 23 Dec 2026, K12), not in an effect after the
// first paint, so rows don't change height once they are on screen. useSyncExternalStore keeps that
// safe for server rendering: the server and the hydrating render both get "nothing saved" (the
// default), and a table that mounts in the browser reads the saved value straight away.
const isDensity = (value: unknown): value is Density => value === "compact" || value === "comfortable";
// Choices made where browser storage is blocked, so the toggle still works for the session.
const unsavedTableDensity = new Map<string, Density>();
const tableDensityListeners = new Set<() => void>();

function subscribeTableDensity(onChange: () => void) {
  tableDensityListeners.add(onChange);
  window.addEventListener("storage", onChange);
  return () => {
    tableDensityListeners.delete(onChange);
    window.removeEventListener("storage", onChange);
  };
}

function readTableDensity(storageKey: string | undefined): Density | null {
  if (!storageKey) return null;
  const saved = unsavedTableDensity.get(storageKey) ?? storageGet(`data-table-density:${storageKey}`);
  return isDensity(saved) ? saved : null;
}

const noSavedDensity = () => null;

function useDensity(storageKey: string | undefined, defaultDensity: Density) {
  const ownChoice = React.useSyncExternalStore(subscribeTableDensity, () => readTableDensity(storageKey), noSavedDensity);
  // The person's own default (null on the server and while hydrating, like the choice above).
  const personalDefault = useCachedPersonalization()?.density;
  // A table without a storage key keeps its choice in memory only, and takes the screen's default.
  const [unkeyedChoice, setUnkeyedChoice] = React.useState<Density | null>(null);
  const density = storageKey
    ? ownChoice ?? (isDensity(personalDefault) ? personalDefault : defaultDensity)
    : unkeyedChoice ?? defaultDensity;

  const update = React.useCallback((next: Density) => {
    if (!storageKey) { setUnkeyedChoice(next); return; }
    if (storageSet(`data-table-density:${storageKey}`, next)) unsavedTableDensity.delete(storageKey);
    else unsavedTableDensity.set(storageKey, next);
    tableDensityListeners.forEach((listener) => listener());
  }, [storageKey]);

  return [density, update] as const;
}

// "Table column preferences" sub-item -- real per-table persistence (previously in-memory only,
// resetting on reload). Local-only (per browser profile), the same tier as density's own
// per-table override -- cross-device sync is a further, separate piece not attempted here.
function useColumnVisibility(storageKey: string | undefined, defaults: VisibilityState = {}) {
  const [columnVisibility, setColumnVisibilityState] = React.useState<VisibilityState>(defaults);
  const defaultsRef = React.useRef(defaults);
  defaultsRef.current = defaults;

  // A user's saved choice wins for the columns it covers; a column added since (e.g. a new
  // custom field) takes the screen's default, so it doesn't appear for everyone unasked.
  React.useEffect(() => {
    if (!storageKey) return;
    try {
      const stored = storageGet(`data-table-columns:${storageKey}`);
      if (stored) setColumnVisibilityState({ ...defaultsRef.current, ...JSON.parse(stored) });
    } catch {
      // Malformed cache -- fall back to the defaults.
    }
  }, [storageKey]);

  // Defaults that arrive later (custom field columns load after the page) fill in only the
  // columns nobody has chosen for yet.
  const defaultsKey = JSON.stringify(defaults);
  React.useEffect(() => {
    setColumnVisibilityState((current) => {
      const missing = Object.entries(defaultsRef.current).filter(([key]) => !(key in current));
      return missing.length ? { ...current, ...Object.fromEntries(missing) } : current;
    });
  }, [defaultsKey]);

  const setColumnVisibility = React.useCallback((updater: React.SetStateAction<VisibilityState>) => {
    setColumnVisibilityState((current) => {
      const next = typeof updater === "function" ? (updater as (value: VisibilityState) => VisibilityState)(current) : updater;
      if (storageKey) {
        try {
          storageSet(`data-table-columns:${storageKey}`, JSON.stringify(next));
        } catch {
          // Private browsing / storage disabled -- the in-memory value still applies this session.
        }
      }
      return next;
    });
  }, [storageKey]);

  return [columnVisibility, setColumnVisibility] as const;
}

export function DataTable<TData>({
  columns,
  data,
  getRowId,
  loading,
  isRowWaiting,
  emptyState,
  error,
  onRetry,
  onRowClick,
  enableRowSelection,
  rowSelectionIds,
  onRowSelectionIdsChange,
  totalItems: totalItemsProp,
  isAllSelected,
  onSelectAllFiltered,
  onClearSelection,
  manualPagination = true,
  pageIndex: pageIndexProp = 0,
  pageSize: pageSizeProp = 10,
  pageSizeOptions = [10, 25, 50, 100],
  onPaginationChange: onPaginationChangeProp,
  storageKey,
  defaultDensity = "compact",
  toolbarActions,
  className,
  sort,
  onSortChange,
  clientSort,
  stickyHeader,
  maxHeight,
  rowActions,
  mobileCard,
  defaultColumnVisibility,
  fixedLayout,
  exportName,
}: DataTableProps<TData>) {
  const [clientSorting, setClientSorting] = React.useState<SortingState>([])
  const [density, setDensity] = useDensity(storageKey, defaultDensity);
  const [columnVisibility, setColumnVisibility] = useColumnVisibility(storageKey, defaultColumnVisibility);

  const resolveRowId = React.useCallback(
    (row: TData, index: number) => (getRowId ? getRowId(row) : String(index)),
    [getRowId]
  );

  const rowSelection: RowSelectionState = React.useMemo(() => {
    const ids = new Set(rowSelectionIds ?? []);
    const state: RowSelectionState = {};
    data.forEach((row, index) => {
      const id = resolveRowId(row, index);
      if (ids.has(id)) state[id] = true;
    });
    return state;
  }, [rowSelectionIds, data, resolveRowId]);

  const onPhone = usePhoneWidth()

  const columnsWithSelection = React.useMemo<ColumnDef<TData, any>[]>(() => {
    if (!enableRowSelection) return columns;
    const selectColumn: ColumnDef<TData, any> = {
      id: "__select__",
      header: ({ table }) => (
        <Checkbox
          checked={table.getIsAllPageRowsSelected() || (table.getIsSomePageRowsSelected() && "indeterminate")}
          onCheckedChange={(value) => table.toggleAllPageRowsSelected(!!value)}
          aria-label="Select all rows on this page"
        />
      ),
      cell: ({ row }) => (
        <Checkbox
          checked={row.getIsSelected()}
          onCheckedChange={(value) => row.toggleSelected(!!value)}
          onClick={(e) => e.stopPropagation()}
          aria-label="Select row"
        />
      ),
      size: 40,
    };
    return [selectColumn, ...columns];
  }, [columns, enableRowSelection]);

  const allColumns = React.useMemo<ColumnDef<TData, any>[]>(() => {
    if (!rowActions) return columnsWithSelection;
    return [
      ...columnsWithSelection,
      {
        id: "__actions__",
        header: () => <span className="sr-only">Actions</span>,
        cell: ({ row }) => (
          <div className="flex items-center justify-end gap-0.5" onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}>
            {rowActions(row.original)}
          </div>
        ),
        // Fixed columns can't grow, so they need the real width of two icon buttons.
        size: fixedLayout ? 92 : 56,
        enableSorting: false,
      },
    ];
  }, [columnsWithSelection, rowActions, fixedLayout]);

  const sortingState: SortingState = clientSort ? clientSorting : sort ? [sort] : [];

  // A list whose caller doesn't page it is paged here, 25 rows at a time, so no table turns into
  // a long scroll (owner, 23 Dec 2026). The footer only shows when there is more than one page.
  const ownPaging = !onPaginationChangeProp;
  const [ownPage, setOwnPage] = React.useState({ pageIndex: 0, pageSize: 25 });
  // Another list (a search, a filter) starts on its first page; a row changed on the page being looked
  // at keeps the page (lib/table-paging). Adjusted while rendering, so no frame shows the old page.
  const rowIds = ownPaging ? data.map(resolveRowId) : NO_ROW_IDS;
  const [shownRowIds, setShownRowIds] = React.useState(rowIds);
  let ownPageStart = ownPage.pageIndex;
  if (!sameRowIds(shownRowIds, rowIds)) {
    setShownRowIds(rowIds);
    ownPageStart = pageAfterRowsChange(shownRowIds, rowIds, ownPage.pageIndex, ownPage.pageSize);
    if (ownPageStart !== ownPage.pageIndex) setOwnPage((current) => ({ ...current, pageIndex: ownPageStart }));
  }
  const ownPageIndex = Math.min(ownPageStart, Math.max(0, Math.ceil(data.length / ownPage.pageSize) - 1));
  const pageIndex = ownPaging ? ownPageIndex : pageIndexProp;
  const pageSize = ownPaging ? ownPage.pageSize : pageSizeProp;
  const totalItems = ownPaging ? data.length : totalItemsProp;
  const onPaginationChange = ownPaging ? (data.length > Math.min(ownPage.pageSize, 25) ? setOwnPage : undefined) : onPaginationChangeProp;

  const table = useReactTable({
    data,
    columns: allColumns,
    getRowId: resolveRowId,
    state: { rowSelection, columnVisibility, sorting: sortingState, ...(ownPaging ? { pagination: { pageIndex: ownPageIndex, pageSize: ownPage.pageSize } } : {}) },
    getPaginationRowModel: ownPaging ? getPaginationRowModel() : undefined,
    autoResetPageIndex: false,
    manualSorting: !clientSort,
    enableSorting: !!clientSort || !!onSortChange,
    enableSortingRemoval: true,
    onSortingChange: (updater) => {
      const next = typeof updater === "function" ? updater(sortingState) : updater;
      if (clientSort) {
        setClientSorting(next);
        // Another order is another list: it is read from its first page.
        if (ownPaging) setOwnPage((current) => (current.pageIndex ? { ...current, pageIndex: 0 } : current));
      }
      else onSortChange?.(next[0] ? { id: next[0].id, desc: next[0].desc } : null);
    },
    getSortedRowModel: clientSort ? getSortedRowModel() : undefined,
    enableRowSelection,
    onRowSelectionChange: (updater) => {
      if (!onRowSelectionIdsChange) return;
      const next = typeof updater === "function" ? updater(rowSelection) : updater;
      onRowSelectionIdsChange(Object.keys(next).filter((id) => next[id]));
    },
    onColumnVisibilityChange: setColumnVisibility,
    getCoreRowModel: getCoreRowModel(),
    manualPagination: ownPaging ? false : manualPagination,
    pageCount: !ownPaging && manualPagination && totalItems !== undefined ? Math.max(1, Math.ceil(totalItems / pageSize)) : undefined,
  });

  const currentCount = data.length;
  const shownCount = ownPaging ? Math.min(pageSize, Math.max(0, data.length - pageIndex * pageSize)) : data.length;
  const selectedCount = rowSelectionIds?.length ?? 0;
  const showSelectAllBanner =
    !!enableRowSelection &&
    !isAllSelected &&
    selectedCount >= currentCount &&
    currentCount > 0 &&
    !ownPaging &&
    !!totalItems &&
    totalItems > currentCount;

  const pageCount = totalItems ? Math.max(1, Math.ceil(totalItems / pageSize)) : undefined
  const visibleColumnCount = table.getVisibleLeafColumns().length
  const rows = table.getRowModel().rows
  const showRows = !loading && !error && currentCount > 0
  // A table that pages itself: the header box ticks one page, so the rest is offered once a page is
  // ticked (lib/table-paging). Lists paged by the server use the banner below, with their own handlers.
  const ownSelection = ownPaging && enableRowSelection && onRowSelectionIdsChange
    ? ownSelectionOffer(rows.map((row) => row.id), rowIds, rowSelectionIds ?? [])
    : null

  // The card keeps its height while it waits.
  const card = (row: TData) => (isRowWaiting?.(row) ? <div aria-busy="true" className="animate-pulse rounded-md bg-muted *:invisible">{mobileCard?.(row)}</div> : mobileCard?.(row))

  // Toolbar and column headers stay in place while loading and on empty or error states (UI/UX
  // plan item 4), so search, filters and "clear" are always reachable and the layout doesn't jump.
  const toolbar = (
    <div className="flex flex-wrap items-center gap-1 border-b px-3 py-1.5">
      {toolbarActions}
      {/* Density and columns only change the table, so they hide where rows show as cards.
          ml-auto (not a grow spacer) so the toolbar content gets all the free width. */}
      <div role="group" aria-label="Row height" className={cn(segmentedListClass, "ml-auto", mobileCard && "hidden md:inline-flex")}>
        <button
          type="button"
          aria-label="Compact density"
          aria-pressed={density === "compact"}
          onClick={() => setDensity("compact")}
          title="Compact rows"
          className={segmentedItemClass(density === "compact", { iconOnly: true })}
        >
          <Rows4 aria-hidden />
        </button>
        <button
          type="button"
          aria-label="Comfortable density"
          aria-pressed={density === "comfortable"}
          onClick={() => setDensity("comfortable")}
          title="Comfortable rows"
          className={segmentedItemClass(density === "comfortable", { iconOnly: true })}
        >
          <Rows3 aria-hidden />
        </button>
      </div>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="icon-sm" aria-label="Choose columns" className={cn(mobileCard && "hidden md:inline-flex")}>
            <Columns3 className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {table.getAllLeafColumns().filter((c) => c.id !== "__select__" && c.id !== "__actions__").map((column) => (
            <DropdownMenuCheckboxItem
              key={column.id}
              checked={column.getIsVisible()}
              onCheckedChange={(value) => column.toggleVisibility(!!value)}
              onSelect={(e) => e.preventDefault()}
            >
              {columnPickerLabel(column.id, column.columnDef)}
            </DropdownMenuCheckboxItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )

  const header = (
    <TableHeader className={cn(mobileCard && "max-md:hidden", stickyHeader && "sticky top-0 z-10 bg-card shadow-[inset_0_-1px_0_var(--border)]")}>
      {table.getHeaderGroups().map((headerGroup) => (
        <TableRow key={headerGroup.id} className="hover:bg-transparent">
          {headerGroup.headers.map((header) => {
            const sortable = header.column.columnDef.enableSorting === true && (clientSort || !!onSortChange)
            const direction = header.column.getIsSorted()
            return (
              <TableHead
                key={header.id}
                style={{ width: fixedLayout ? header.column.getSize() : header.column.columnDef.size }}
                className={cn(header.column.id === "__actions__" && STICKY_ACTIONS_HEAD)}
                aria-sort={sortable ? (direction === "asc" ? "ascending" : direction === "desc" ? "descending" : "none") : undefined}
              >
                {header.isPlaceholder ? null : sortable ? (
                  <button
                    type="button"
                    onClick={header.column.getToggleSortingHandler()}
                    className="-mx-1 inline-flex items-center gap-1 rounded-sm px-1 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {flexRender(header.column.columnDef.header, header.getContext())}
                    {direction === "asc" ? <ArrowUp className="size-3.5" aria-hidden /> : direction === "desc" ? <ArrowDown className="size-3.5" aria-hidden /> : <ChevronsUpDown className="size-3.5 opacity-50" aria-hidden />}
                  </button>
                ) : flexRender(header.column.columnDef.header, header.getContext())}
              </TableHead>
            )
          })}
        </TableRow>
      ))}
    </TableHeader>
  )

  const body = loading ? (
    <TableBody autoPage={false} aria-busy="true">
      {Array.from({ length: Math.min(pageSize, 10) }).map((_, rowIndex) => (
        <TableRow key={`loading-${rowIndex}`} className={cn(DENSITY_ROW_CLASS[density], "hover:bg-transparent")}>
          {Array.from({ length: visibleColumnCount }).map((__, cellIndex) => (
            <TableCell key={cellIndex} className={DENSITY_CELL_CLASS[density]}>
              <Skeleton className="h-4" style={{ width: `${40 + ((rowIndex * 7 + cellIndex * 13) % 45)}%` }} />
            </TableCell>
          ))}
        </TableRow>
      ))}
    </TableBody>
  ) : showRows ? (
    <TableBody autoPage={false}>
      {rows.map((row) => (
        <TableRow
          key={row.id}
          data-state={row.getIsSelected() ? "selected" : undefined}
          onClick={(event) => {
            // Clicks in a menu or pop-up opened from the row reach it too, though they're drawn elsewhere.
            if (event.currentTarget.contains(event.target as Node)) onRowClick?.(row.original)
          }}
          // Keyboard row open: focus a row with Tab and press Enter (UI/UX plan item 4, rule A2).
          tabIndex={onRowClick ? 0 : undefined}
          onKeyDown={onRowClick ? (event) => {
            if (event.key === "Enter" && event.target === event.currentTarget) {
              event.preventDefault()
              onRowClick(row.original)
            }
          } : undefined}
          className={cn("group", DENSITY_ROW_CLASS[density], onRowClick && "cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring")}
        >
          {row.getVisibleCells().map((cell) => (
            <TableCell key={cell.id} className={cn(DENSITY_CELL_CLASS[density], fixedLayout && "overflow-hidden text-ellipsis", cell.column.id === "__actions__" && STICKY_ACTIONS_CELL)}>
              {isRowWaiting?.(row.original) && !cell.column.id.startsWith("__") ? <Skeleton className="h-4 w-3/5" /> : flexRender(cell.column.columnDef.cell, cell.getContext())}
            </TableCell>
          ))}
        </TableRow>
      ))}
    </TableBody>
  ) : null

  const placeholder = loading ? <span className="sr-only" role="status">Loading</span> : error ? (
    <ErrorState description={typeof error === "string" ? error : undefined} onRetry={onRetry} />
  ) : currentCount === 0 ? (
    <EmptyState
      title={emptyState?.title ?? "No results found"}
      description={emptyState?.description}
      icon={emptyState?.icon}
      action={emptyState?.action}
      kind={emptyState?.kind}
    />
  ) : null

  return (
    <div data-slot="data-table" className={cn("overflow-hidden rounded-xl bg-card", className)}>
      {toolbar}

      {mobileCard && showRows ? (
        <ul className="divide-y md:hidden">
          {rows.map((row) => (
            <li key={row.id} className={cn("flex items-start", row.getIsSelected() && "bg-selected")}>
              {enableRowSelection ? (
                // The label makes the whole corner a finger-sized target.
                <label className="flex h-12 w-11 shrink-0 cursor-pointer items-center justify-center">
                  <Checkbox checked={row.getIsSelected()} onCheckedChange={(value) => row.toggleSelected(!!value)} aria-label="Select row" />
                </label>
              ) : null}
              {onRowClick ? (
                <button type="button" onClick={() => onRowClick(row.original)} className={cn("block min-w-0 flex-1 px-3 py-3 text-left hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring", enableRowSelection && "pl-0", rowActions && "pr-1")}>
                  {card(row.original)}
                </button>
              ) : <div className={cn("min-w-0 flex-1 px-3 py-3", enableRowSelection && "pl-0", rowActions && "pr-1")}>{card(row.original)}</div>}
              {rowActions && onPhone ? <div className="flex shrink-0 items-center gap-0.5 py-1.5 pr-1.5">{rowActions(row.original)}</div> : null}
            </li>
          ))}
        </ul>
      ) : null}

      <div
        className={cn(mobileCard && showRows && "hidden md:block", (stickyHeader || maxHeight) && "overflow-auto")}
        style={maxHeight ? { maxHeight } : undefined}
      >
        <Table exportName={showRows ? exportName : undefined} exportPart={!!onPaginationChange && totalItems !== undefined && totalItems > shownCount} className={cn(fixedLayout && "table-fixed")} style={fixedLayout ? { minWidth: table.getVisibleLeafColumns().reduce((sum, column) => sum + column.getSize(), 0) } : undefined}>
          {header}
          {body}
        </Table>
      </div>
      {placeholder}

      {showRows && showSelectAllBanner && (
        <div className="flex flex-wrap justify-center gap-1 border-t bg-selected px-3 py-2 text-sm">
          All {currentCount.toLocaleString()} items on this page are selected.
          <button onClick={onSelectAllFiltered} className="ml-1 rounded-sm font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            Select all {totalItems?.toLocaleString()} matching items
          </button>
        </div>
      )}
      {showRows && ownSelection && onRowSelectionIdsChange && (
        <div className="flex flex-wrap justify-center gap-1 border-t bg-selected px-3 py-2 text-sm" data-slot="data-table-select-all">
          {ownSelection === "select-all" ? `All ${rows.length.toLocaleString()} rows on this page are selected.` : `All ${rowIds.length.toLocaleString()} rows are selected.`}
          <button
            type="button"
            onClick={() => {
              const listed = new Set(rowIds)
              const others = (rowSelectionIds ?? []).filter((id) => !listed.has(id))
              onRowSelectionIdsChange(ownSelection === "select-all" ? [...others, ...rowIds] : others)
            }}
            className="ml-1 rounded-sm font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {ownSelection === "select-all" ? `Select all ${rowIds.length.toLocaleString()} rows` : "Clear selection"}
          </button>
        </div>
      )}
      {showRows && isAllSelected && (
        <div className="flex flex-wrap justify-center gap-1 border-t bg-selected px-3 py-2 text-sm font-medium">
          All {totalItems?.toLocaleString()} matching items are selected.
          <button onClick={onClearSelection} className="ml-1 rounded-sm font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            Clear selection
          </button>
        </div>
      )}

      {onPaginationChange && !error && (loading || currentCount > 0) && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t px-3 py-2 sm:gap-3">
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <span className="max-sm:hidden">Rows per page</span>
            <Select
              value={String(pageSize)}
              onValueChange={(value) => onPaginationChange({ pageIndex: 0, pageSize: Number(value) })}
            >
              <SelectTrigger size="sm" aria-label="Rows per page" className="h-auto min-h-8 w-20 shrink-0">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {pageSizeOptions.map((size) => (
                  <SelectItem key={size} value={String(size)}>{size}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <nav aria-label="Pages" className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground sm:gap-3">
            <span className="tabular-nums">
              {totalItems ? `${(pageIndex * pageSize + 1).toLocaleString()}–${Math.min((pageIndex + 1) * pageSize, totalItems).toLocaleString()} of ${totalItems.toLocaleString()}` : ""}
            </span>
            <div className="flex items-center gap-1">
              <Button
                variant="outline"
                size="icon-sm"
                disabled={pageIndex === 0 || loading}
                onClick={() => onPaginationChange({ pageIndex: pageIndex - 1, pageSize })}
                aria-label="Previous page"
              >
                <ChevronLeft className="size-4" />
              </Button>
              {/* On a phone the page numbers would push this onto a second row; the range says where you are. */}
              {pageCount ? <div className="flex items-center gap-1 max-sm:hidden">{pageWindow(pageIndex, pageCount).map((page, index) => page === null ? (
                <span key={`gap-${index}`} aria-hidden className="px-1">…</span>
              ) : (
                <Button
                  key={page}
                  variant={page === pageIndex ? "secondary" : "ghost"}
                  size="icon-sm"
                  disabled={loading}
                  aria-label={`Page ${page + 1}`}
                  aria-current={page === pageIndex ? "page" : undefined}
                  onClick={() => page !== pageIndex && onPaginationChange({ pageIndex: page, pageSize })}
                  className="tabular-nums"
                >
                  {page + 1}
                </Button>
              ))}</div> : null}
              <Button
                variant="outline"
                size="icon-sm"
                disabled={loading || (totalItems !== undefined && (pageIndex + 1) * pageSize >= totalItems)}
                onClick={() => onPaginationChange({ pageIndex: pageIndex + 1, pageSize })}
                aria-label="Next page"
              >
                <ChevronRight className="size-4" />
              </Button>
            </div>
          </nav>
        </div>
      )}
    </div>
  );
}

// First, last and the pages around the current one, with gaps: 1 … 4 5 6 … 121.
function pageWindow(current: number, count: number): Array<number | null> {
  if (count <= 7) return Array.from({ length: count }, (_, index) => index)
  const pages = new Set([0, count - 1, current - 1, current, current + 1].filter((page) => page >= 0 && page < count))
  const sorted = [...pages].sort((a, b) => a - b)
  const out: Array<number | null> = []
  sorted.forEach((page, index) => {
    if (index > 0 && page - sorted[index - 1] > 1) out.push(null)
    out.push(page)
  })
  return out
}

declare module "@tanstack/react-table" {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- the names must match the library's own declaration
  interface ColumnMeta<TData extends RowData, TValue> {
    /** The column's name in the column picker, for a column whose heading is drawn rather than plain
     *  text and whose id isn't the heading's words (id "amount", heading "Value"). */
    label?: string
  }
}

// What the column picker calls a column: the name the column gives itself (meta.label), else its
// plain-text heading, else its id put into words.
export function columnPickerLabel(id: string, column: { header?: unknown; meta?: { label?: string } }): string {
  const label = column.meta?.label?.trim()
  if (label) return label
  if (typeof column.header === "string" && column.header.trim()) return column.header
  return columnIdInWords(id)
}

// The name for a column whose heading is drawn, not plain text (a right-aligned or sortable
// heading): "attemptsMade" reads "Attempts made", never the raw id. An id that is already words is
// kept as written, and a word in capitals stays in capitals ("API key", "leadID" reads "Lead ID").
export function columnIdInWords(id: string): string {
  const trimmed = id.trim()
  if (/\s/.test(trimmed)) return trimmed.charAt(0).toUpperCase() + trimmed.slice(1)
  const words = trimmed
    .replace(/[_.-]+/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(" ")
    .filter(Boolean)
    .map((word) => (word.length > 1 && word === word.toUpperCase() && /[A-Z]/.test(word) ? word : word.toLowerCase()))
    .join(" ")
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : id
}
