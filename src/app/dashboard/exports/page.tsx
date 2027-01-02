"use client";

import { QueueExportButton } from "@/components/exports/queue-export-button";
import { useVisibleInterval } from "@/hooks/use-visible-interval";
import { ErrorState } from "@/components/common/error-state";

import { PageHeader } from "@/components/layout/page-header";

import * as React from "react";
import { Copy, Download, Link2, RefreshCcw } from "lucide-react";
import { HoverLink } from "@/components/common/hover-link";
import { useAuth } from "@/providers/auth-provider";
import { useConfirm } from "@/components/common/dialogs-provider";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatWorkspaceDate, formatWorkspaceDateTime } from "@/lib/date-format";
import { cn } from "@/lib/utils";
import { formatCount } from "@/lib/display/format";
import { exportCutNote, exportLabel } from "@/lib/export-labels";

type ExportRequestStatus = "PENDING_APPROVAL" | "QUEUED" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED" | "REJECTED" | "EXPIRED";

type ExportRequest = {
  id: string;
  moduleName: string;
  filters?: Record<string, unknown> | null;
  exportType: string;
  status: ExportRequestStatus;
  recordCount: number;
  metadata?: string | {
    exportScope?: string;
    requestedRecordCount?: number | null;
    sensitiveColumns?: string[];
    cut?: unknown;
  } | null;
  error?: string | null;
  queuedAt: string;
  queuedAtDisplay?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  completedAtDisplay?: string | null;
  expiresAt?: string | null;
  originalFilename?: string | null;
  byteSize?: number | null;
  /** The file of a scheduled report that waits for approval. */
  forSchedule?: boolean;
};

type ExportRequestMetadata = {
  exportScope?: string;
  requestedRecordCount?: number | null;
  sensitiveColumns?: string[];
  cut?: unknown;
};

type SensitiveFieldRule = {
  id: string;
  moduleName: string;
  fieldKey: string;
  createdAt: string;
};

// GET /exports returns at most this many of your most recent requests.
const EXPORT_HISTORY_LIMIT = 100;
// Placeholder rows while the list first loads.
const LOADING_ROWS = 8;

type ShareLink = { url: string; expiresAt: number };

const EXPORT_MODULE_OPTIONS = ["LEADS", "OPPORTUNITIES", "ACTIVITIES", "TASKS", "PARTNERS", "PAYOUTS", "REPORTS", "FORMS", "USERS"];

function requestMetadata(request: ExportRequest): ExportRequestMetadata {
  if (!request.metadata) return {};
  if (typeof request.metadata === "string") {
    try {
      const parsed = JSON.parse(request.metadata);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as ExportRequestMetadata : {};
    } catch {
      return {};
    }
  }
  return request.metadata;
}

const STATUS_DISPLAY: Record<ExportRequestStatus, { label: string; tone: "warning" | "neutral" | "info" | "success" | "danger" }> = {
  PENDING_APPROVAL: { label: "Waiting for approval", tone: "warning" },
  QUEUED: { label: "Queued", tone: "neutral" },
  RUNNING: { label: "Running", tone: "info" },
  COMPLETED: { label: "Ready", tone: "success" },
  FAILED: { label: "Failed", tone: "danger" },
  CANCELLED: { label: "Cancelled", tone: "neutral" },
  REJECTED: { label: "Rejected", tone: "danger" },
  EXPIRED: { label: "Expired", tone: "neutral" },
};

function formatBytes(value?: number | null) {
  if (!value) return "-";
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

function formatRecordCount(request: ExportRequest) {
  if (request.status === "COMPLETED") {
    const exported = Number(request.recordCount ?? 0);
    const requested = Number(requestMetadata(request)?.requestedRecordCount ?? NaN);
    const cut = exportCutNote(requestMetadata(request).cut);
    if (cut) {
      return (
        <span className="grid max-w-60 gap-0.5 whitespace-normal">
          <span>{exported.toLocaleString()} exported</span>
          <span className="text-xs font-normal text-status-warning-foreground">{cut}</span>
        </span>
      );
    }
    if (Number.isFinite(requested) && requested > 0 && requested !== exported) {
      return (
        <span className="grid gap-0.5">
          <span>{exported.toLocaleString()} exported</span>
          <span className="text-xs font-normal text-muted-foreground">{requested.toLocaleString()} requested</span>
        </span>
      );
    }
    return exported.toLocaleString();
  }
  if (request.status === "FAILED" || request.status === "CANCELLED") return "-";
  return "Counting after export";
}

export default function ExportRequestsPage() {
  const [requests, setRequests] = React.useState<ExportRequest[]>([]);
  const [loading, setLoading] = React.useState(true);
  // False until the list has loaded once. Only that first load shows placeholder rows; a later
  // Refresh keeps the rows on screen, so nothing under them moves.
  const [loaded, setLoaded] = React.useState(false);
  const [fetchError, setFetchError] = React.useState<string | null>(null);
  const { user } = useAuth();
  const isAdmin = !!(user?.isTenantAdmin || user?.isPlatformAdmin);
  const confirm = useConfirm();
  const [linkingId, setLinkingId] = React.useState<string | null>(null);
  const [shareLink, setShareLink] = React.useState<ShareLink | null>(null);
  const fetchRequests = React.useCallback(async () => {
    setLoading(true);
    setFetchError(null);
    try {
      const data = await apiFetch<ExportRequest[]>("/exports");
      setRequests(Array.isArray(data) ? data : []);
      setLoaded(true);
    } catch (error) {
      setFetchError("Could not load export history.");
      setLoaded(false);
    } finally {
      setLoading(false);
    }
  }, []);

  // Dates use the display settings GeneralSettingsProvider loads once for the whole app; this page
  // used to ask for the workspace settings again (and dropped the person's own time zone doing it).
  React.useEffect(() => {
    fetchRequests();
  }, [fetchRequests]);

  const handleApprove = async (id: string, forSchedule = false) => {
    const description = forSchedule
      ? "It is the file of a scheduled report and includes fields marked as sensitive. Later runs go out too, until the report or its schedule changes."
      : "It includes fields marked as sensitive. It runs as soon as you approve it.";
    if (!(await confirm({ title: "Approve this export?", description, confirmLabel: "Approve export" }))) return;
    try {
      await apiFetch(`/exports/${id}/approve`, { method: "POST" });
      toast.success("Export approved and queued");
      fetchRequests();
    } catch (error: any) {
      toast.error(error?.message || "Failed to approve export");
    }
  };

  const handleReject = async (id: string) => {
    if (!(await confirm({ title: "Reject this export?", description: "It won't run. The person who asked for it sees that it was rejected.", confirmLabel: "Reject export", destructive: true }))) return;
    try {
      await apiFetch(`/exports/${id}/reject`, { method: "POST" });
      toast.success("Export rejected");
      fetchRequests();
    } catch (error: any) {
      toast.error(error?.message || "Failed to reject export");
    }
  };

  // Download stays on the signed-in route (/api/exports/<id>/download): it checks your session
  // and needs nothing extra. POST /exports/<id>/signed-url is a separate capability -- a link
  // that works WITHOUT signing in, for a limited time -- so it's offered as "Share link".
  const createShareLink = async (request: ExportRequest) => {
    setLinkingId(request.id);
    try {
      const created = await apiFetch<{ url: string; expiresAt: number }>(`/exports/${request.id}/signed-url`, { method: "POST" });
      const linkExpiresAt = Number(created.expiresAt) * 1000;
      const fileExpiresAt = request.expiresAt ? new Date(request.expiresAt).getTime() : Number.POSITIVE_INFINITY;
      setShareLink({
        url: new URL(created.url, window.location.origin).toString(),
        expiresAt: Math.min(linkExpiresAt, fileExpiresAt),
      });
    } catch (error: any) {
      toast.error(error?.message || "Couldn't create a download link");
    } finally {
      setLinkingId(null);
    }
  };

  const copyShareLink = async () => {
    if (!shareLink) return;
    try {
      await navigator.clipboard.writeText(shareLink.url);
      toast.success("Link copied");
    } catch {
      toast.error("Couldn't copy the link. Select it and copy it yourself.");
    }
  };

  const hasRunning = requests.some((item) => item.status === "QUEUED" || item.status === "RUNNING");
  // While an export is queued or running, check again every few seconds so "Ready" appears
  // without reloading.
  // Paused while the tab is hidden (round-2 plan P9).
  useVisibleInterval(() => {
    apiFetch<ExportRequest[]>("/exports").then((data) => setRequests(Array.isArray(data) ? data : [])).catch(() => undefined);
  }, 5000, hasRunning);

  const exportActions = (request: ExportRequest) => (
    request.status === "PENDING_APPROVAL" && isAdmin ? (
        <div className="flex flex-wrap gap-1 md:justify-end">
          <Button size="sm" variant="outline" onClick={() => handleApprove(request.id, request.forSchedule)}>Approve</Button>
          <Button size="sm" variant="ghost" onClick={() => handleReject(request.id)}>Reject</Button>
        </div>
      ) : request.status === "COMPLETED" ? (
        <div className="flex flex-wrap gap-1 md:flex-nowrap md:justify-end">
          <Button size="sm" asChild>
            <a href={`/api/exports/${request.id}/download`}>
              <Download className="size-4" />
              Download
            </a>
          </Button>
          <Button size="sm" variant="outline" onClick={() => createShareLink(request)} isLoading={linkingId === request.id}>
            {linkingId === request.id ? null : <Link2 className="size-4" />}
            Share link
          </Button>
        </div>
      ) : (
        <Button size="sm" variant="outline" disabled>
          {request.status === "EXPIRED" ? "Expired" : request.status === "PENDING_APPROVAL" ? "Waiting" : request.status === "FAILED" || request.status === "REJECTED" || request.status === "CANCELLED" ? "Not available" : "Preparing"}
        </Button>
      )
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-col gap-5">
      <PageHeader title="Your exports" description="Exports you've asked for. Files can be downloaded until they expire." secondaryActions={
        <>
          {isAdmin ? <QueueExportButton moduleName="USERS" label="Export users" variant="outline" /> : null}
          <Button variant="outline" onClick={fetchRequests} isLoading={loading}><RefreshCcw className="size-4" />Refresh</Button>
        </>
      } />

      <Card className="overflow-hidden">
        {/* One row of a fixed height, so the badge appearing doesn't push the table down. */}
        <CardHeader className="flex min-h-6 flex-row flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-base">History</CardTitle>
          {hasRunning ? <Badge tone="info">Checking for updates…</Badge> : null}
        </CardHeader>
        <CardContent className="p-0">
          {/* On a phone each export is a card; the table shows from tablet size up. */}
          {!fetchError && loaded && requests.length ? (
            <ul className="divide-y border-t md:hidden">
              {requests.map((request) => (
                <li key={request.id} className="space-y-2 px-4 py-3">
                  <div className="flex items-start justify-between gap-2">
                    <span className="min-w-0 break-words font-medium">{exportLabel(request.moduleName, request.filters)}</span>
                    <Badge tone={STATUS_DISPLAY[request.status]?.tone ?? "neutral"}>{STATUS_DISPLAY[request.status]?.label ?? request.status}</Badge>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {[
                      request.status === "COMPLETED" ? `${Number(request.recordCount ?? 0).toLocaleString()} ${Number(request.recordCount) === 1 ? "record" : "records"}` : null,
                      request.queuedAtDisplay,
                      request.status === "COMPLETED" && request.byteSize ? formatBytes(request.byteSize) : null,
                      request.status === "COMPLETED" && request.expiresAt ? `Expires ${formatWorkspaceDate(request.expiresAt)}` : null,
                    ].filter(Boolean).join(" · ")}
                  </p>
                  {request.status === "COMPLETED" && exportCutNote(requestMetadata(request).cut) ? <p className="text-xs text-status-warning-foreground">{exportCutNote(requestMetadata(request).cut)}</p> : null}
                  {request.error ? <p className="break-words text-xs text-destructive">{request.error}</p> : null}
                  {exportActions(request)}
                </li>
              ))}
            </ul>
          ) : null}
          {fetchError ? <ErrorState description={fetchError} onRetry={fetchRequests} /> : <div className={cn(loaded && requests.length > 0 && "hidden md:block")}>{loaded ? null : <span role="status" className="sr-only">Loading exports</span>}<Table>
            <TableHeader className={requests.length ? undefined : "max-md:hidden"}>
              <TableRow>
                <TableHead>Module</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Records</TableHead>
                <TableHead>Queued</TableHead>
                <TableHead>Completed</TableHead>
                <TableHead>Expires</TableHead>
                <TableHead>Size</TableHead>
                <TableHead className="text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {!loaded ? (
                // Rows the size of real ones while the list first loads (UI review 23 Dec 2026, S2).
                Array.from({ length: LOADING_ROWS }).map((_, rowIndex) => (
                  <TableRow key={`loading-${rowIndex}`} aria-hidden className="hover:bg-transparent">
                    {Array.from({ length: 7 }).map((__, cellIndex) => (
                      <TableCell key={cellIndex}>
                        <Skeleton className="h-4" style={{ width: `${45 + ((rowIndex * 7 + cellIndex * 13) % 40)}%` }} />
                      </TableCell>
                    ))}
                    {/* As tall as a row's buttons, so a placeholder row is as tall as a real one. */}
                    <TableCell><Skeleton className="ml-auto h-7 w-24" /></TableCell>
                  </TableRow>
                ))
              ) : requests.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={8} className="h-24 text-center text-sm text-muted-foreground">
                    No export requests yet.
                  </TableCell>
                </TableRow>
              ) : (
                requests.map((request) => {
                  const metadata = requestMetadata(request);
                  return (
                  <TableRow key={request.id}>
                    <TableCell className="font-medium">{exportLabel(request.moduleName, request.filters)}</TableCell>
                    <TableCell>
                      <Badge tone={STATUS_DISPLAY[request.status]?.tone ?? "neutral"}>
                        {STATUS_DISPLAY[request.status]?.label ?? request.status}
                      </Badge>
                      {request.error ? <div className="mt-1 max-w-72 whitespace-normal break-words text-xs text-destructive">{request.error}</div> : null}
                      {metadata.sensitiveColumns?.length ? (
                        <div className="mt-1 text-xs text-status-warning-foreground">Includes: {metadata.sensitiveColumns.join(", ")}</div>
                      ) : null}
                    </TableCell>
                    <TableCell className={cn(request.status !== "COMPLETED" && "text-xs text-muted-foreground")}>
                      {formatRecordCount(request)}
                    </TableCell>
                    <TableCell>{request.queuedAtDisplay || "—"}</TableCell>
                    <TableCell>{request.completedAtDisplay || "—"}</TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {request.status === "COMPLETED" && request.expiresAt ? formatWorkspaceDate(request.expiresAt) : "—"}
                    </TableCell>
                    <TableCell>{formatBytes(request.byteSize)}</TableCell>
                    <TableCell className="text-right">
                      {exportActions(request)}
                    </TableCell>
                  </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table></div>}
          {!fetchError && loaded && requests.length >= EXPORT_HISTORY_LIMIT ? (
            <p className="border-t px-4 py-3 text-xs text-muted-foreground">
              Showing your {formatCount(EXPORT_HISTORY_LIMIT)} most recent exports. Older ones aren&apos;t listed here.
            </p>
          ) : null}
        </CardContent>
      </Card>

      <StandardDialog
        open={!!shareLink}
        onClose={() => setShareLink(null)}
        title="Download link"
        subtitle="Anyone with this link can download the file without signing in."
        maxWidth="sm"
        actions={
          <>
            <Button variant="outline" onClick={() => setShareLink(null)}>Close</Button>
            <Button onClick={copyShareLink}><Copy className="size-4" />Copy link</Button>
          </>
        }
      >
        {shareLink ? (
          <div className="grid gap-2 pb-1">
            <Label htmlFor="export-share-link">Link</Label>
            <Input id="export-share-link" readOnly value={shareLink.url} onFocus={(event) => event.currentTarget.select()} />
            <p className="text-xs text-muted-foreground">
              Works until {formatWorkspaceDateTime(shareLink.expiresAt)}. Only share it with people who should see this data.
            </p>
          </div>
        ) : null}
      </StandardDialog>

      {/* Shown once the list is in, so it is never pushed down the page by the rows arriving. */}
      {isAdmin && (loaded || fetchError) ? <p className="text-sm text-muted-foreground">Fields that make an export wait for approval are set in <HoverLink href="/dashboard/settings/security/export-rules" className="text-primary hover:underline">Settings › Export rules</HoverLink>.</p> : null}
    </div>
  );
}
