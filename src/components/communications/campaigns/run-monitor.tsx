"use client";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { RUN_COUNT_LABELS, RUN_KIND_TEXT, RUN_REASON_TEXT, RUN_STATUS_TEXT, formatNumber, type RunView } from "@/components/communications/campaigns/types";

// Communications P3 WP-3F/3I: the run monitor. One card per send (occurrence, launch, A/B remainder,
// resend): status, progress (dispatched of eligible; separate counts, never a funnel), every count the
// run records (incl. skippedDoNotEmail), why it is held, skipped or waiting, and the controls a person
// has: pause / resume / cancel act on the whole campaign; a resend or an unfinished A/B remainder can be
// cancelled on its own; a finished send can be resent to people who didn't open or click.

export const ACTIVE_RUN_STATUSES = ["DUE", "PENDING", "EXPANDING", "DISPATCHING", "PAUSED", "HELD"];
const FINISHED = ["COMPLETED", "PARTIAL"];

export function runProgress(run: RunView): { done: number; total: number; percent: number | null } {
  const total = Number(run.counts.eligible ?? 0);
  const done = Number(run.counts.dispatched ?? 0);
  return { done, total, percent: total > 0 ? Math.min(100, Math.round((done / total) * 100)) : null };
}

export function runReasonText(code: string | null | undefined): string | null {
  if (!code) return null;
  return RUN_REASON_TEXT[code] ?? code;
}

export function RunCard({ run, canManage, onCancelFollowUp, onResend }: {
  run: RunView;
  canManage: boolean;
  onCancelFollowUp?: (run: RunView) => void;
  onResend?: (run: RunView) => void;
}) {
  const status = RUN_STATUS_TEXT[run.status] ?? { label: run.status, tone: "neutral" as const };
  const progress = runProgress(run);
  const counts = RUN_COUNT_LABELS.filter((item) => run.counts[item.key] !== undefined && run.counts[item.key] !== null);
  const reason = run.status === "HELD" || run.status === "SKIPPED" || run.status === "FAILED" || run.status === "CANCELLED" ? runReasonText(run.statusReason) : null;
  const waiting = ACTIVE_RUN_STATUSES.includes(run.status) ? runReasonText(run.waitingReason) : null;
  const followUp = run.kind === "RESEND" || run.kind === "REMAINDER";
  return (
    <li className="space-y-3 rounded-xl border bg-card p-3" data-run={run.id} data-run-status={run.status}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-sm font-medium">{RUN_KIND_TEXT[run.kind] ?? run.kind}{run.resendBasis ? ` (${run.resendBasis === "NOT_CLICKED" ? "didn't click" : "didn't open"})` : ""}</p>
          <p className="text-xs text-muted-foreground">
            {run.startedAt ? `Started ${formatWorkspaceDateTime(run.startedAt)}` : run.releaseAt ? `Starts ${formatWorkspaceDateTime(run.releaseAt)}` : run.createdAt ? `Created ${formatWorkspaceDateTime(run.createdAt)}` : null}
            {run.finishedAt ? ` · finished ${formatWorkspaceDateTime(run.finishedAt)}` : null}
          </p>
        </div>
        <Badge tone={status.tone}>{status.label}</Badge>
      </div>
      {progress.total > 0 ? (
        <div>
          <div className="flex justify-between text-xs text-muted-foreground"><span>Dispatched</span><span className="tabular-nums">{formatNumber(progress.done)} of {formatNumber(progress.total)} eligible</span></div>
          <div role="progressbar" aria-label={`Dispatched ${progress.done} of ${progress.total}`} aria-valuemin={0} aria-valuemax={progress.total} aria-valuenow={progress.done} className="mt-1 h-2 overflow-hidden rounded-full bg-muted">
            <div className="h-full rounded-full bg-primary transition-[width] motion-reduce:transition-none" style={{ width: `${progress.percent ?? 0}%` }} />
          </div>
        </div>
      ) : null}
      {reason ? <p className="rounded-md bg-status-warning/40 px-2 py-1 text-sm text-status-warning-foreground"><span className="font-medium">{run.status === "HELD" ? "Held: " : run.status === "SKIPPED" ? "Skipped: " : "Reason: "}</span>{reason}</p> : null}
      {waiting ? <p className="text-sm text-muted-foreground"><span className="font-medium">Waiting: </span>{waiting}</p> : null}
      {run.winner?.variantKey ? <p className="text-sm">Version {run.winner.variantKey} chosen{run.winner.early ? " before the results window ended" : ""}. {run.winner.label}</p> : null}
      {run.ab ? <p className="text-xs text-muted-foreground">A/B: {Object.entries(run.ab.assigned).map(([key, count]) => `${key} ${formatNumber(count)}`).join(", ")}; held for the winner {formatNumber(run.ab.holdout)}.</p> : null}
      {counts.length ? (
        <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm sm:grid-cols-3">
          {counts.map((item) => (
            <div key={item.key} className="flex justify-between gap-2 border-b border-dashed py-0.5" data-count={item.key}>
              <dt className="text-muted-foreground">{item.label}</dt>
              <dd className="tabular-nums">{formatNumber(Number(run.counts[item.key]))}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {canManage ? (
        <div className="flex flex-wrap gap-2">
          {followUp && ACTIVE_RUN_STATUSES.includes(run.status) && onCancelFollowUp ? <Button type="button" size="sm" variant="outline" onClick={() => onCancelFollowUp(run)}>Cancel this {run.kind === "RESEND" ? "resend" : "remainder"}</Button> : null}
          {!followUp || run.kind === "REMAINDER" ? (FINISHED.includes(run.status) && onResend ? <Button type="button" size="sm" variant="outline" onClick={() => onResend(run)}>Resend to people who didn&apos;t open…</Button> : null) : null}
        </div>
      ) : null}
    </li>
  );
}

export function RunMonitor({ runs, canManage, onCancelFollowUp, onResend }: {
  runs: RunView[];
  canManage: boolean;
  onCancelFollowUp?: (run: RunView) => void;
  onResend?: (run: RunView) => void;
}) {
  if (!runs.length) return <p className="text-sm text-muted-foreground">No sends yet. A send starts when the campaign is sent now or reaches its scheduled time.</p>;
  return <ul className="space-y-3" aria-label="Sends">{runs.map((run) => <RunCard key={run.id} run={run} canManage={canManage} onCancelFollowUp={onCancelFollowUp} onResend={onResend} />)}</ul>;
}
