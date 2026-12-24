"use client"

import * as React from "react"
import { Download } from "lucide-react"

import { downloadCsv, tableRows } from "@/lib/table-download"
import { pageAfterRowsChange, positionIds, sameRowIds } from "@/lib/table-paging"
import { cn } from "@/lib/utils"

/** On a phone, `data-phone-cards` shows each row as a card (globals.css); its cells are named after
 * the column headings here, unless a cell brings its own data-label. */
function useCellLabels(ref: React.RefObject<HTMLTableElement | null>, enabled: boolean) {
  React.useEffect(() => {
    if (!enabled || !ref.current) return
    const headings = [...ref.current.querySelectorAll("thead tr:last-child > th")].map((cell) => cell.querySelector(".sr-only") ? "" : cell.textContent?.trim() ?? "") // a button column needs no name
    for (const row of ref.current.querySelectorAll("tbody > tr")) {
      if (row.children.length !== headings.length) continue
      ;[...row.children].forEach((cell, index) => {
        // The first cell is the card's title.
        if (index > 0 && headings[index] && !cell.hasAttribute("data-label")) cell.setAttribute("data-label", headings[index])
      })
    }
  })
}

/** The small download line under a table (UI review 23 Dec 2026: a file wherever there is a table). */
function TableDownload({ onDownload, part = false }: { onDownload: () => void; part?: boolean }) {
  return (
    <div className="flex justify-end border-t px-2 py-1 print:hidden" data-slot="table-download">
      <button type="button" onClick={onDownload} className="inline-flex min-h-7 items-center gap-1.5 rounded-sm px-1.5 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <Download className="size-3.5" aria-hidden />
        {part ? "Download this page (CSV)" : "Download (CSV)"}
      </button>
    </div>
  )
}

/** `exportName` puts a download under the table, with that file name: only for tables of settings and
 * figures. Lists of leads or other records use QueueExportButton, which follows the export rules. */
function Table({ className, exportName, exportPart, ...props }: React.ComponentProps<"table"> & { "data-phone-cards"?: boolean; exportName?: string; exportPart?: boolean }) {
  const ref = React.useRef<HTMLTableElement>(null)
  useCellLabels(ref, !!props["data-phone-cards"])
  const container = (
    <div
      data-slot="table-container"
      className="relative w-full overflow-x-auto"
    >
      <table
        ref={ref}
        data-slot="table"
        className={cn("w-full caption-bottom text-sm", className)}
        {...props}
      />
    </div>
  )
  if (!exportName) return container
  return <>{container}<TableDownload part={exportPart} onDownload={() => { if (ref.current) downloadCsv(exportName, tableRows(ref.current)) }} /></>
}

function TableHeader({ className, ...props }: React.ComponentProps<"thead">) {
  return (
    <thead
      data-slot="table-header"
      className={cn("[&_tr]:border-b", className)}
      {...props}
    />
  )
}

const AUTO_PAGE_SIZE = 25

/** A table with more than 25 rows shows them a page at a time (owner, 23 Dec 2026: no list should
 * be a long scroll). Every row stays in the page, so the download under the table and printing
 * still hold all of them; the others are only hidden. `autoPage={false}` is for tables that page
 * themselves, such as DataTable. */
function TableBody({ className, autoPage = true, ...props }: React.ComponentProps<"tbody"> & { autoPage?: boolean }) {
  const ref = React.useRef<HTMLTableSectionElement>(null)
  const id = React.useId().replace(/[^a-zA-Z0-9]/g, "")
  const [count, setCount] = React.useState(0)
  const [page, setPage] = React.useState(0)
  // The rows by their keys, to tell "another list" (a search, a filter: back to the first page) from
  // a row changed on the page being looked at (lib/table-paging). Rows drawn some other way (inside a
  // fragment or their own component) are told apart by position.
  const keys = autoPage ? rowKeys(props.children) : NO_KEYS
  const shown = React.useRef<string[]>(NO_KEYS)
  React.useLayoutEffect(() => {
    const rows = autoPage ? ref.current?.children.length ?? 0 : 0
    const ids = keys.length === rows ? keys : positionIds(rows)
    if (!sameRowIds(shown.current, ids)) {
      const next = pageAfterRowsChange(shown.current, ids, page, AUTO_PAGE_SIZE)
      shown.current = ids
      if (next !== page) setPage(next)
    }
    if (rows !== count) setCount(rows)
  })
  const pages = Math.ceil(count / AUTO_PAGE_SIZE)
  const paged = autoPage && pages > 1
  const current = Math.min(page, Math.max(0, pages - 1))
  const first = current * AUTO_PAGE_SIZE + 1
  const last = Math.min(count, first + AUTO_PAGE_SIZE - 1)
  const atFirst = current === 0
  const atLast = current >= pages - 1
  return (
    <>
      <tbody
        ref={ref}
        data-slot="table-body"
        data-page-body={paged ? id : undefined}
        className={cn("[&_tr:last-child]:border-0", className)}
        {...props}
      />
      {paged ? (
        <tfoot data-slot="table-pager" className="print:hidden">
          <tr data-pager className="border-t">
            <td colSpan={1000} className="px-3 py-1.5">
              <style>{`[data-page-body="${id}"] > tr:not(:nth-child(n+${first}):nth-child(-n+${last})) { display: none; } @media print { [data-page-body="${id}"] > tr { display: table-row !important; } }`}</style>
              <div className="flex items-center justify-end gap-2 text-sm text-muted-foreground">
                <span className="tabular-nums" aria-live="polite">{first.toLocaleString()}–{last.toLocaleString()} of {count.toLocaleString()}</span>
                {/* aria-disabled, not disabled: a button at the first or last page keeps the keyboard focus. */}
                <button type="button" aria-disabled={atFirst || undefined} onClick={atFirst ? undefined : () => setPage(current - 1)} className={PAGER_BUTTON}>Previous</button>
                <button type="button" aria-disabled={atLast || undefined} onClick={atLast ? undefined : () => setPage(current + 1)} className={PAGER_BUTTON}>Next</button>
              </div>
            </td>
          </tr>
        </tfoot>
      ) : null}
    </>
  )
}

const NO_KEYS: string[] = []
const PAGER_BUTTON = "inline-flex h-7 items-center rounded-md border px-2 text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:hover:bg-transparent"

/** The keys of the rows handed to a table body, in order; a row without a key gets none. */
function rowKeys(children: React.ReactNode): string[] {
  return React.Children.toArray(children).map((child) => (React.isValidElement(child) && child.key != null ? String(child.key) : ""))
}

function TableFooter({ className, ...props }: React.ComponentProps<"tfoot">) {
  return (
    <tfoot
      data-slot="table-footer"
      className={cn(
        "bg-muted/50 border-t font-medium [&>tr]:last:border-b-0",
        className
      )}
      {...props}
    />
  )
}

function TableRow({ className, ...props }: React.ComponentProps<"tr">) {
  return (
    <tr
      data-slot="table-row"
      className={cn(
        "hover:bg-muted data-[state=selected]:bg-selected border-b transition-colors duration-150",
        className
      )}
      {...props}
    />
  )
}

function TableHead({ className, ...props }: React.ComponentProps<"th">) {
  return (
    <th
      data-slot="table-head"
      className={cn(
        "text-muted-foreground h-8 px-3 text-left align-middle text-xs font-medium whitespace-nowrap [&:has([role=checkbox])]:pr-0 [&>[role=checkbox]]:translate-y-[2px]",
        className
      )}
      {...props}
    />
  )
}

function TableCell({ className, ...props }: React.ComponentProps<"td">) {
  return (
    <td
      data-slot="table-cell"
      className={cn(
        "px-3 py-1.5 align-middle whitespace-nowrap text-sm leading-[1.0625rem] tabular-nums [&_.text-xs]:leading-[0.875rem] md:[&_[data-slot=button]]:h-7 md:[&_[data-slot=button][data-size^=icon]]:w-7 [&:has([role=checkbox])]:pr-0 [&>[role=checkbox]]:translate-y-[2px]",
        className
      )}
      {...props}
    />
  )
}

function TableCaption({
  className,
  ...props
}: React.ComponentProps<"caption">) {
  return (
    <caption
      data-slot="table-caption"
      className={cn("text-muted-foreground mt-4 text-sm", className)}
      {...props}
    />
  )
}

export {
  Table,
  TableDownload,
  TableHeader,
  TableBody,
  TableFooter,
  TableHead,
  TableRow,
  TableCell,
  TableCaption,
}
