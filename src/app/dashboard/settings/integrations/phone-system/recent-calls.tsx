"use client";
import { Info } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { PhoneText } from "@/components/common/phone-text";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import type { CallLog } from "../integrations-shared";
import { callLogNotes } from "./call-log-notes";

// The call-logs API returns each call's metadata; the shared CallLog type leaves it out.
type CallLogRow = CallLog & { metadata?: unknown };

export function RecentCallsCard({ callLogs }: { callLogs: CallLogRow[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Recent Call Logs</CardTitle>
      </CardHeader>
      <CardContent>
        {callLogs.length === 0 ? (
          <Alert variant="info">
            <Info />
            <AlertDescription>No call logs yet.</AlertDescription>
          </Alert>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Direction</TableHead>
                <TableHead>From</TableHead>
                <TableHead>To</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Duration</TableHead>
                <TableHead>Started</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {callLogs.map((call) => {
                const notes = callLogNotes(call.metadata);
                return (
                  <TableRow key={call.id}>
                    <TableCell>{call.direction}</TableCell>
                    <TableCell>{call.fromNumber ? <PhoneText value={call.fromNumber} /> : '-'}</TableCell>
                    <TableCell>{call.toNumber ? <PhoneText value={call.toNumber} /> : '-'}</TableCell>
                    <TableCell>
                      <div className="flex min-w-0 flex-col items-start gap-1">
                        <Badge variant="secondary">{call.status}</Badge>
                        {notes.outcomePush ? <Badge tone={notes.outcomePush.tone}>{notes.outcomePush.label}</Badge> : null}
                        {notes.unmappedStatus ? <span className="max-w-48 whitespace-normal text-xs text-muted-foreground [overflow-wrap:anywhere]">Unmapped status: {notes.unmappedStatus}</span> : null}
                      </div>
                    </TableCell>
                    <TableCell>{call.duration ? `${call.duration}s` : '-'}</TableCell>
                    <TableCell>{formatWorkspaceDateTime(call.startedAt)}</TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}
