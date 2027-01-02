"use client";

import * as React from "react";
import { HoverLink } from "@/components/common/hover-link";
import type { ColumnDef } from "@tanstack/react-table";
import { History } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { describeChangeSource, normalizeStoredSource } from "@/lib/change-source";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { auditHref, auditSentence, auditSentenceText, auditTypeLabel } from "@/lib/display/audit";
import { DataTable } from "@/components/ui/data-table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

export type AuditReviewStatus = "UNREVIEWED" | "IN_REVIEW" | "RESOLVED";
export type AuditEntry = {
  id: string;
  action: string;
  entityType: string;
  entityId: string;
  createdAt: string;
  user: { id: string; name: string; email: string };
  recordName: string | null;
  leadId: string | null;
  leadName: string | null;
  changes: { before?: unknown; after?: unknown; diff?: unknown } | null;
  /** The names behind the IDs in `changes` (admins only). */
  names?: Record<string, string>;
  metadata: Record<string, any> | null;
  reviewStatus: AuditReviewStatus;
  reviewer: { name: string; email: string } | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  flagged: boolean;
  flagReason: string | null;
  legalHold: boolean;
};
export type AuditPage = { data: AuditEntry[]; total: number; totalIsCapped: boolean };

export const REVIEW_LABELS: Record<AuditReviewStatus, string> = { UNREVIEWED: "Not reviewed", IN_REVIEW: "In review", RESOLVED: "Resolved" };

/** Who did it: a person, or the automation, form or import that made the change. */
export function auditActor(entry: AuditEntry): string {
  return describeChangeSource(normalizeStoredSource(entry.metadata, entry.changes?.diff), entry.user).text;
}

/** One page of entries. `query` holds the filters; only the newest answer is shown. */
export function useAuditPage(query: string, pageIndex: number, pageSize: number) {
  const [state, setState] = React.useState<AuditPage>({ data: [], total: 0, totalIsCapped: false });
  const [loading, setLoading] = React.useState(true);
  const [failed, setFailed] = React.useState(false);
  const [attempt, setAttempt] = React.useState(0);

  React.useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setFailed(false);
    const params = new URLSearchParams(query);
    params.set("page", String(pageIndex + 1));
    params.set("limit", String(pageSize));
    apiFetch<AuditPage>(`/governance/audit-logs?${params.toString()}`, { signal: controller.signal })
      .then((page) => { if (!controller.signal.aborted) setState({ data: page?.data ?? [], total: page?.total ?? 0, totalIsCapped: !!page?.totalIsCapped }); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [query, pageIndex, pageSize, attempt]);

  const update = React.useCallback((id: string, patch: Partial<AuditEntry>) => {
    setState((current) => ({ ...current, data: current.data.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)) }));
  }, []);
  return { ...state, loading, failed, retry: () => setAttempt((value) => value + 1), update };
}

function Flags({ entry }: { entry: AuditEntry }) {
  if (!entry.flagged && !entry.legalHold && entry.reviewStatus === "UNREVIEWED" && !entry.metadata?.impersonatedBy) return null;
  return (
    <span className="flex flex-wrap gap-1">
      {entry.flagged ? <Badge tone="warning">Unusual</Badge> : null}
      {entry.legalHold ? <Badge tone="accent">Legal hold</Badge> : null}
      {entry.reviewStatus !== "UNREVIEWED" ? <Badge tone={entry.reviewStatus === "RESOLVED" ? "success" : "info"}>{REVIEW_LABELS[entry.reviewStatus]}</Badge> : null}
      {entry.metadata?.impersonatedBy ? <Badge tone="neutral">Done by support for this user</Badge> : null}
    </span>
  );
}

function What({ entry, isAdmin, showActor }: { entry: AuditEntry; isAdmin: boolean; showActor: boolean }) {
  const { what, joiner, name } = auditSentence(entry);
  const href = auditHref(entry, { isAdmin });
  const lead = showActor ? what : what.charAt(0).toUpperCase() + what.slice(1);
  return (
    <span className="min-w-0 whitespace-normal break-words">
      {showActor ? <><span className="font-medium">{auditActor(entry)}</span>{" "}</> : null}
      {lead}{joiner ? ` ${joiner}` : ""}{" "}
      {name && href ? (
        <HoverLink href={href} onClick={(event) => event.stopPropagation()} className="rounded-sm font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{name}</HoverLink>
      ) : name ? <span className="font-medium">{name}</span> : null}
    </span>
  );
}

// The list both the workspace audit log and My activity show: one line per change, newest first.
export function AuditLogTable({ page, pageIndex, pageSize, onPaginationChange, onOpen, isAdmin, showActor, toolbar, filtered, onClearFilters, emptyTitle, emptyDescription, storageKey, exportName }: {
  exportName?: string;
  page: ReturnType<typeof useAuditPage>;
  pageIndex: number;
  pageSize: number;
  onPaginationChange: (next: { pageIndex: number; pageSize: number }) => void;
  onOpen?: (entry: AuditEntry) => void;
  isAdmin: boolean;
  /** Off on My activity, where every entry is yours. */
  showActor: boolean;
  toolbar?: React.ReactNode;
  filtered?: boolean;
  onClearFilters?: () => void;
  emptyTitle: string;
  emptyDescription?: string;
  storageKey: string;
}) {
  const columns = React.useMemo<ColumnDef<AuditEntry, any>[]>(() => [
    { id: "when", header: "When", size: 190, cell: ({ row }) => <span className="whitespace-nowrap tabular-nums text-muted-foreground">{formatWorkspaceDateTime(row.original.createdAt)}</span> },
    { id: "what", header: "What happened", size: 460, cell: ({ row }) => <What entry={row.original} isAdmin={isAdmin} showActor={showActor} /> },
    { id: "type", header: "Record type", size: 160, cell: ({ row }) => auditTypeLabel(row.original.entityType) },
    { id: "status", header: "Notes", size: 180, cell: ({ row }) => <Flags entry={row.original} /> },
  ], [isAdmin, showActor]);

  return (
    <div className="space-y-2">
      <DataTable
      exportName={exportName}
        columns={columns}
        data={page.data}
        getRowId={(entry) => entry.id}
        loading={page.loading}
        error={page.failed ? "We couldn't load these entries." : null}
        onRetry={page.retry}
        onRowClick={onOpen}
        manualPagination
        totalItems={page.total}
        pageIndex={pageIndex}
        pageSize={pageSize}
        pageSizeOptions={[25, 50, 100]}
        onPaginationChange={onPaginationChange}
        storageKey={storageKey}
        toolbarActions={toolbar}
        mobileCard={(entry) => (
          <span className="block space-y-1 text-sm">
            <span className="block break-words">{showActor ? auditSentenceText(auditActor(entry), entry) : auditSentenceText("", entry).replace(/^./, (letter) => letter.toUpperCase())}</span>
            <span className="block text-xs text-muted-foreground">{formatWorkspaceDateTime(entry.createdAt)}</span>
            <Flags entry={entry} />
          </span>
        )}
        emptyState={filtered ? {
          title: "No entries match", description: "Try another person, action or date.", kind: "no-match",
          action: onClearFilters ? <Button variant="outline" onClick={onClearFilters}>Clear filters</Button> : undefined,
        } : { title: emptyTitle, description: emptyDescription, icon: <History /> }}
      />
      {page.totalIsCapped && !page.loading ? <p className="text-sm text-muted-foreground">Showing the newest {page.total.toLocaleString()} entries. Choose a date to see older ones.</p> : null}
    </div>
  );
}
