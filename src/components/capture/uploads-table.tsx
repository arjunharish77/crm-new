"use client";

import { Card } from "@/components/ui/card";
import { StatusBadge } from "@/components/common/status-badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import type { UploadShown } from "@/lib/server/capture/uploads";

const number = (value: number) => value.toLocaleString("en-IN");
/** The files that were sent, with what became of their rows. `onOpen` shows the rows of one. */
export function UploadsTable({ uploads, onOpen }: { uploads: UploadShown[]; onOpen: (upload: UploadShown) => void }) {
    return (
        <Card className="gap-0 overflow-hidden py-0">
            <Table data-phone-cards>
                <TableHeader><TableRow><TableHead>File</TableHead><TableHead>Sent</TableHead><TableHead>By</TableHead><TableHead>State</TableHead><TableHead className="text-right">Rows</TableHead><TableHead className="text-right">New leads</TableHead><TableHead className="text-right">There already</TableHead><TableHead className="text-right">Refused</TableHead></TableRow></TableHeader>
                <TableBody>
                    {uploads.map((item) => (
                        <TableRow key={item.id}>
                            <TableCell data-label="File" className="max-w-56 max-md:max-w-none truncate font-medium"><button type="button" className="max-w-full truncate hover:underline focus-visible:underline" title={item.fileName} onClick={() => onOpen(item)}>{item.fileName}</button></TableCell>
                            <TableCell data-label="Sent" className="whitespace-nowrap">{formatWorkspaceDateTime(item.createdAt)}</TableCell>
                            <TableCell data-label="By" className="max-w-40 max-md:max-w-none truncate">{item.by ?? "The workspace"}</TableCell>
                            <TableCell data-label="State"><StatusBadge tone={item.status === "DONE" ? "success" : item.status === "RECEIVING" ? "warning" : "info"}>{item.status === "DONE" ? "Done" : item.status === "RECEIVING" ? "Not complete" : `${number(item.waiting)} to go`}</StatusBadge></TableCell>
                            <TableCell data-label="Rows" className="text-right tabular-nums">{number(item.total)}</TableCell>
                            <TableCell data-label="New leads" className="text-right tabular-nums">{number(item.made)}</TableCell>
                            <TableCell data-label="There already" className="text-right tabular-nums">{number(item.again)}</TableCell>
                            <TableCell data-label="Refused" className="text-right tabular-nums">{number(item.refused)}</TableCell>
                        </TableRow>
                    ))}
                </TableBody>
            </Table>
        </Card>
    );
}
