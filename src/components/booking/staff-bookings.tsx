"use client";

import { useState } from "react";
import dynamic from "next/dynamic";
import { EmptyState } from "@/components/common/empty-state";
import { ListToolbar } from "@/components/common/list-toolbar";
import { TableSkeleton } from "@/components/common/skeletons";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useUrlState } from "@/hooks/use-url-state";
import { KIND_WORDS, STATUS_WORDS } from "@/lib/booking/settings";
import { clockText, dayText } from "@/lib/booking/times";
import type { BookingWhen } from "@/lib/server/booking/staff";
import { LoadFailed, ServerPager, useAnswer } from "../portals/payments/shared";
import type { BookingsAnswer, BookingShown } from "./api";

const BookingWindow = dynamic(() => import("./booking-window").then((module) => module.BookingWindow), { ssr: false });
const FILTERS: Array<{ value: BookingWhen; label: string }> = [{ value: "COMING", label: "Coming" }, { value: "OPEN", label: "To close" }, { value: "PAST", label: "Past" }, { value: "CANCELLED", label: "Cancelled" }];
const NOTHING: Record<BookingWhen, [string, string?]> = {
    COMING: ["No bookings coming", "When a student books a time, it shows here."], OPEN: ["Nothing to close", "Bookings whose time is over wait here until somebody says whether they took place."], PAST: ["No past bookings"], CANCELLED: ["None cancelled"],
};
const ALL = "all";

/** The bookings a person may see: their own, those of the people below them, or all. */
export function StaffBookings() {
    const [when, setWhen] = useUrlState<BookingWhen>("when", "COMING", { allowed: FILTERS.map((entry) => entry.value) }), [who, setWho] = useState(ALL), [team, setTeam] = useState(ALL), [page, setPage] = useState(1), [open, setOpen] = useState<BookingShown | null>(null);
    const params = new URLSearchParams({ when, ...(who === ALL ? {} : { userId: who }), ...(team === ALL ? {} : { teamId: team }), ...(page > 1 ? { page: String(page) } : {}) });
    const answer = useAnswer<BookingsAnswer>(`/bookings?${params}`), { data } = answer, isFiltered = who !== ALL || team !== ALL, [title, description] = NOTHING[when];
    const pick = (label: string, all: string, value: string, set: (value: string) => void, list: Array<{ id: string; name: string }>) => list.length > 1 || value !== ALL ? (
        <Select value={value} onValueChange={(next) => { set(next); setPage(1); }}><SelectTrigger className="w-40" aria-label={label}><SelectValue /></SelectTrigger><SelectContent><SelectItem value={ALL}>{all}</SelectItem>{list.map((entry) => <SelectItem key={entry.id} value={entry.id}>{entry.name}</SelectItem>)}</SelectContent></Select>
    ) : null;
    return (
        <div className="min-w-0 space-y-3">
            <ListToolbar quickFilters={FILTERS.map(({ value, label }) => ({ value, label, count: data?.counts[value] }))} quickFilter={when} onQuickFilterChange={(value) => { setWhen(value); setPage(1); }}
                actions={data ? <>{pick("Person", "Everybody", who, setWho, data.people)}{pick("Team", "Every team", team, setTeam, data.teams)}</> : null} />
            {answer.error ? <LoadFailed answer={answer} /> : !data ? <TableSkeleton rows={6} columns={5} hasToolbar={false} /> : (
                <div className="overflow-hidden rounded-lg border bg-card" aria-busy={answer.loading}>
                    {data.bookings.length ? (
                        <Table data-phone-cards>
                            <TableHeader><TableRow><TableHead>Person</TableHead><TableHead>When</TableHead><TableHead>How</TableHead><TableHead>With</TableHead><TableHead>State</TableHead></TableRow></TableHeader>
                            <TableBody autoPage={false}>{data.bookings.map((row) => <Row key={row.id} row={row} zone={data.zone} onOpen={() => setOpen(row)} />)}</TableBody>
                        </Table>
                    ) : <EmptyState variant="inline" kind={isFiltered ? "no-match" : "empty"} title={title} description={isFiltered ? undefined : description} />}
                    <ServerPager label="Bookings" total={data.total} page={data.page} pageSize={data.pageSize} onPage={setPage} />
                </div>
            )}
            {open && data ? <BookingWindow booking={open} zone={data.zone} onClose={() => setOpen(null)} onChanged={answer.load} /> : null}
        </div>
    );
}
function Row({ row, zone, onOpen }: { row: BookingShown; zone: string; onOpen: () => void }) {
    const state = STATUS_WORDS[row.status];
    return (
        <TableRow>
            <TableCell data-label="Person"><span className="block min-w-0 max-w-72 max-md:flex max-md:flex-col max-md:items-end"><Button variant="link" className="h-auto min-w-0 max-w-full justify-start p-0 text-left max-md:h-auto max-md:px-0" onClick={onOpen}><span className="truncate">{row.person.name}</span></Button>{row.note ? <span className="block truncate text-xs text-muted-foreground" title={row.note}>{row.note}</span> : null}</span></TableCell>
            <TableCell data-label="When" className="whitespace-nowrap">{dayText(Date.parse(row.startsAt), zone)}, {clockText(Date.parse(row.startsAt), zone)}</TableCell>
            <TableCell data-label="How" className="whitespace-nowrap">{KIND_WORDS[row.kind].name}</TableCell>
            <TableCell data-label="With"><span className="block max-w-40 truncate">{row.host.name}</span></TableCell>
            <TableCell data-label="State"><StatusBadge tone={state.tone}>{state.label}</StatusBadge></TableCell>
        </TableRow>
    );
}
