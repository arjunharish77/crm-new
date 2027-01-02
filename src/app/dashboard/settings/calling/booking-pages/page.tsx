"use client";

import { useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { useRouter } from "next/navigation";
import { PAGES_API, PAGES_PAGE, type PagesAnswer } from "@/components/booking/api";
import { AddPageWindow, HostWindow } from "@/components/booking/settings-windows";
import { copyText } from "@/components/capture/copy-value";
import { EmptyState } from "@/components/common/empty-state";
import { ModuleGate } from "@/components/common/module-gate";
import { TableSkeleton } from "@/components/common/skeletons";
import { StatusBadge } from "@/components/common/status-badge";
import { PageHeader } from "@/components/layout/page-header";
import { LoadFailed, useAnswer } from "@/components/portals/payments/shared";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { KIND_WORDS, kindsOf } from "@/lib/booking/settings";

/** Settings › Calling › Booking pages: where students book a phone call or an online meeting. */
export default function BookingPagesPage() { return <ModuleGate moduleKey="TELEPHONY" name="Telephony"><Pages /></ModuleGate>; }
function Pages() {
    const answer = useAnswer<PagesAnswer>(PAGES_API), { data } = answer, router = useRouter(), [open, setOpen] = useState<"ADD" | "HOST" | null>(null);
    return (
        <div className="min-w-0">
            <PageHeader title="Booking pages" description="Where students book a phone call or an online meeting." primaryAction={data ? <div className="flex flex-wrap gap-2"><Button variant="outline" onClick={() => setOpen("HOST")}>Links and days off</Button><Button onClick={() => setOpen("ADD")}>Add page</Button></div> : undefined} />
            {answer.error ? <LoadFailed answer={answer} /> : !data ? <TableSkeleton rows={5} columns={5} hasToolbar={false} /> : !data.pages.length ? <EmptyState title="No booking page yet" description="Make one for a team, or let people make their own under My account." action={<Button variant="outline" onClick={() => setOpen("ADD")}>Add page</Button>} /> : (
                <Card className="gap-0 overflow-hidden py-0">
                    <Table data-phone-cards>
                        <TableHeader><TableRow><TableHead>Name</TableHead><TableHead>Whose</TableHead><TableHead>What</TableHead><TableHead>State</TableHead><TableHead className="text-right">Coming</TableHead><TableHead><span className="sr-only">Link</span></TableHead></TableRow></TableHeader>
                        <TableBody>{data.pages.map((page) => (
                            <TableRow key={page.id}>
                                <TableCell data-label="Name" className="max-w-0 min-w-40 truncate font-medium max-md:max-w-none"><HoverLink href={`${PAGES_PAGE}/${encodeURIComponent(page.id)}`} className="hover:underline focus-visible:underline" title={page.name}>{page.name}</HoverLink>{page.problem ? <span className="block truncate text-xs font-normal text-status-warning-foreground" title={page.problem}>{page.problem}</span> : null}</TableCell>
                                <TableCell data-label="Whose"><span className="block max-w-44 truncate">{page.kind === "TEAM" ? `Team: ${page.ownerName}` : page.ownerName}</span></TableCell>
                                <TableCell data-label="What">{kindsOf(page.settings).map((kind) => KIND_WORDS[kind].name).join(", ")}</TableCell>
                                <TableCell data-label="State"><StatusBadge tone={page.isActive ? "success" : "neutral"}>{page.isActive ? "On" : "Off"}</StatusBadge></TableCell>
                                <TableCell data-label="Coming" className="text-right tabular-nums">{page.coming.toLocaleString("en-IN")}</TableCell>
                                <TableCell className="text-right"><Button size="sm" variant="ghost" aria-label={`Copy the link of ${page.name}`} onClick={() => void copyText(page.address, "Link")}>Copy link</Button></TableCell>
                            </TableRow>
                        ))}</TableBody>
                    </Table>
                </Card>
            )}
            {open === "ADD" && data ? <AddPageWindow data={data} onClose={() => setOpen(null)} onAdded={(id) => router.push(`${PAGES_PAGE}/${encodeURIComponent(id)}`)} /> : null}
            {open === "HOST" && data ? <HostWindow people={data.people} onClose={() => setOpen(null)} onSaved={answer.load} /> : null}
        </div>
    );
}
