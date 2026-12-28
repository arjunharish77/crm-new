"use client";
import { EmptyState } from "@/components/common/empty-state";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { QueueExportButton } from "@/components/exports/queue-export-button";
import { tableExportRequest } from "@/lib/table-export-keys";
import { PhoneText } from "@/components/common/phone-text";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import type { CallLog } from "../integrations-shared";
import { callLogNotes } from "./call-log-notes";
import { humanizeEnum } from "@/lib/display/status";

// The call-logs API returns each call's metadata; the shared CallLog type leaves it out.
type CallLogRow = CallLog & { metadata?: unknown };

/** 852 → "14m 12s"; nothing for a call that never connected. */
export function callLength(seconds: number | null | undefined) {
  if (!seconds) return "—";
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function RecentCallsCard({ callLogs }: { callLogs: CallLogRow[] }) {
  return (
    <div className="min-w-0">
      {/* The tab is named "Recent call logs", so there is no second heading here. */}
      <div className="mb-2 flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <p className="min-w-0 flex-1 basis-72 text-sm text-muted-foreground">The newest calls placed or received through the phone system, 25 at a time.</p>
        {callLogs.length ? <QueueExportButton moduleName="REPORTS" filters={tableExportRequest("CALL_LOGS")} label="Export all calls" size="sm" /> : null}
      </div>
      <div className="overflow-hidden rounded-lg border bg-card">
        {callLogs.length === 0 ? (
          <EmptyState variant="inline" title="No call logs yet." description="Calls show here once the phone system places or receives one." />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Direction</TableHead>
                <TableHead>From</TableHead>
                <TableHead>To</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Duration</TableHead>
                <TableHead>Ring time</TableHead>
                <TableHead>Started</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {callLogs.map((call) => {
                const notes = callLogNotes(call.metadata);
                return (
                  <TableRow key={call.id}>
                    <TableCell>{humanizeEnum(call.direction)}</TableCell>
                    <TableCell>{call.fromNumber ? <PhoneText value={call.fromNumber} /> : '—'}</TableCell>
                    <TableCell>{call.toNumber ? <PhoneText value={call.toNumber} /> : '—'}</TableCell>
                    <TableCell>
                      <div className="flex min-w-0 flex-wrap items-center gap-1">
                        <Badge variant="secondary">{humanizeEnum(call.status)}</Badge>
                        {notes.outcomePush ? <Badge tone={notes.outcomePush.tone}>{notes.outcomePush.label}</Badge> : null}
                        {notes.unmappedStatus ? <span className="max-w-48 whitespace-normal text-xs text-muted-foreground [overflow-wrap:anywhere]">Unmapped status: {notes.unmappedStatus}</span> : null}
                      </div>
                    </TableCell>
                    <TableCell>{callLength(call.duration)}</TableCell>
                    <TableCell>{callLength(call.ringSeconds)}</TableCell>
                    <TableCell>{formatWorkspaceDateTime(call.startedAt)}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </div>
    </div>
  );
}
