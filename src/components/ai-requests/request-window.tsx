"use client";

import { useCallback, useEffect, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { ErrorState } from "@/components/common/error-state";
import { DescriptionList } from "@/components/common/section";
import { StandardDialog } from "@/components/common/standard-dialog";
import { StatusBadge } from "@/components/common/status-badge";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime, formatWorkspaceRelativeTime } from "@/lib/date-format";
import { REQUEST_STATE_LABELS, type RequestContact, type RequestMessage, type RequestRecord, type RequestView } from "@/lib/mcp/request-view";
import { REQUEST_TONES, type AiRequest } from "./words";

type Opened = AiRequest & { view: RequestView | null; shown: string | null; blocked: string | null };

function Line({ children }: { children: React.ReactNode }) {
    return (
        <p role="status" className="flex items-start gap-2 rounded-lg bg-status-warning px-3 py-2 text-sm text-status-warning-foreground">
            <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
            <span className="min-w-0 break-words">{children}</span>
        </p>
    );
}

/** The whole message, as text: what an AI wrote is never drawn as a page. */
function Message({ message }: { message: RequestMessage }) {
    return (
        <div className="rounded-lg border">
            <div className="space-y-0.5 border-b px-3 py-2 text-sm">
                {message.from ? <p className="break-words"><span className="text-muted-foreground">From </span>{message.from}</p> : null}
                <p className="break-words"><span className="text-muted-foreground">To </span>{message.to}</p>
                {message.subject ? <p className="break-words"><span className="text-muted-foreground">Subject </span><span className="font-medium">{message.subject}</span></p> : null}
            </div>
            <div className="space-y-2 px-3 py-2 text-sm">
                {message.header ? <p className="break-words font-medium">{message.header}</p> : null}
                <p className="whitespace-pre-wrap break-words">{message.body}</p>
                {message.footer ? <p className="break-words text-xs text-muted-foreground">{message.footer}</p> : null}
                {message.buttons?.length ? <p className="break-words text-xs text-muted-foreground">Buttons: {message.buttons.join(", ")}</p> : null}
            </div>
        </div>
    );
}

/** What waits to be sent or called, one box each. */
function Contact({ contact }: { contact: RequestContact }) {
    return (
        <li className="rounded-lg border">
            <div className="space-y-0.5 px-3 py-2 text-sm">
                <p className="break-words font-medium">{contact.what}</p>
                <p className="break-words"><span className="text-muted-foreground">To </span>{contact.to}</p>
                <p className="break-words"><span className="text-muted-foreground">By </span>{contact.by}</p>
                {contact.subject ? <p className="break-words"><span className="text-muted-foreground">Subject </span>{contact.subject}</p> : null}
            </div>
            {contact.text ? <p className="whitespace-pre-wrap break-words border-t px-3 py-2 text-sm">{contact.text}</p> : null}
            {contact.fallback ? (
                <div className="space-y-0.5 border-t px-3 py-2 text-sm">
                    <p className="break-words"><span className="text-muted-foreground">If that can&apos;t be sent: </span>{contact.fallback.what} <span className="text-muted-foreground">to</span> {contact.fallback.to}</p>
                    {contact.fallback.text ? <p className="whitespace-pre-wrap break-words">{contact.fallback.text}</p> : null}
                </div>
            ) : null}
            {contact.then?.length ? <p className="break-words border-t px-3 py-2 text-xs text-muted-foreground">Later, this automation can also do: {contact.then.join(", ")}. Your confirm covers that too.</p> : null}
        </li>
    );
}

function Records({ records }: { records: RequestRecord[] }) {
    const compared = records.some((record) => record.before || record.after);
    const noted = records.some((record) => record.note || record.changed);
    return (
        <div className="overflow-hidden rounded-xl border bg-card">
            <Table data-phone-cards>
                <TableHeader>
                    <TableRow><TableHead>Record</TableHead>{compared ? <><TableHead>Now</TableHead><TableHead>After</TableHead></> : null}{noted ? <TableHead>Note</TableHead> : null}</TableRow>
                </TableHeader>
                <TableBody>
                    {records.map((record) => (
                        <TableRow key={record.id}>
                            <TableCell data-label="Record" className="font-medium">{record.href ? <HoverLink href={record.href} target="_blank" className="text-primary hover:underline">{record.name}</HoverLink> : record.name}</TableCell>
                            {compared ? <><TableCell data-label="Now">{record.before || "—"}</TableCell><TableCell data-label="After">{record.after || "—"}</TableCell></> : null}
                            {noted ? <TableCell data-label="Note">{[record.changed && "Changed since the AI asked", record.note].filter(Boolean).join(". ")}</TableCell> : null}
                        </TableRow>
                    ))}
                </TableBody>
            </Table>
        </div>
    );
}

/** One AI request: exactly what would happen, then Confirm or Reject. `onDecided` reads the lists again. */
export function RequestWindow({ id, onClose, onDecided }: { id: string; onClose: () => void; onDecided: () => void }) {
    const [opened, setOpened] = useState<Opened | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const [busy, setBusy] = useState<"confirm" | "reject" | null>(null);

    const load = useCallback(async () => {
        setProblem(null);
        try {
            setOpened(await apiFetch<Opened>(`/ai-requests/${encodeURIComponent(id)}`));
        } catch (error) {
            setOpened(null);
            setProblem((error as { status?: number })?.status === 404 ? "This request isn't available. It may be meant for someone else." : "The request couldn't be loaded.");
        }
    }, [id]);
    useEffect(() => { void load(); }, [load]);

    const decide = async (what: "confirm" | "reject") => {
        if (!opened || busy) return;
        setBusy(what);
        try {
            const path = `/ai-requests/${encodeURIComponent(id)}/${what}`;
            if (what === "reject") {
                await apiFetch(path, { method: "POST" });
                toast.success("Request rejected");
            } else {
                const done = await apiFetch<{ state: "DONE" | "FAILED"; message: string }>(path, { method: "POST", body: JSON.stringify({ shown: opened.shown }) });
                if (done.state === "DONE") toast.success(done.message);
                else toast.error(done.message);
            }
            onDecided();
            onClose();
        } catch (error) {
            toast.error((error as Error)?.message || "Your decision couldn't be saved");
            // It changed, or was decided elsewhere: show it as it is now, and nothing is confirmed by a second click.
            await load();
            onDecided();
        } finally {
            setBusy(null);
        }
    };

    const view = opened?.view ?? null;
    const waiting = opened?.state === "WAITING";
    return (
        <StandardDialog
            open
            onClose={() => { if (!busy) onClose(); }}
            maxWidth="md"
            title={view?.summary ?? opened?.title ?? "AI request"}
            subtitle={opened ? `Asked by ${opened.from} ${formatWorkspaceRelativeTime(opened.createdAt)}${waiting ? ` · open until ${formatWorkspaceDateTime(opened.expiresAt)}` : ""}` : undefined}
            actions={waiting ? (
                <>
                    <Button variant="outline" onClick={() => void decide("reject")} isLoading={busy === "reject"} disabled={busy !== null}>Reject</Button>
                    {view && !opened.blocked ? <Button onClick={() => void decide("confirm")} isLoading={busy === "confirm"} disabled={busy !== null}>{view.confirmLabel}</Button> : null}
                </>
            ) : <Button variant="outline" onClick={onClose}>Close</Button>}
        >
            {problem ? <ErrorState variant="inline" description={problem} onRetry={() => void load()} /> : !opened ? <FormSkeleton label="Loading the request" /> : (
                <div className="space-y-3">
                    {waiting ? null : (
                        <div className="space-y-1 text-sm">
                            <StatusBadge tone={REQUEST_TONES[opened.state]}>{REQUEST_STATE_LABELS[opened.state]}</StatusBadge>
                            <p>{opened.result ?? (opened.state === "EXPIRED" ? "Nobody confirmed it within 24 hours, so nothing was done." : opened.state === "REJECTED" ? "Nothing was done." : null)}</p>
                        </div>
                    )}
                    {opened.blocked ? <Line>{opened.blocked}</Line> : null}
                    {view?.warnings.map((warning) => <Line key={warning}>{warning}</Line>)}
                    {view?.facts.length ? <DescriptionList items={view.facts.map(({ label, value }) => ({ label, value }))} /> : null}
                    {view?.message ? <Message message={view.message} /> : null}
                    {view?.contacts?.length ? <ul className="space-y-2" aria-label="What waits">{view.contacts.map((contact, index) => <Contact key={index} contact={contact} />)}</ul> : null}
                    {view?.records.length ? <Records records={view.records} /> : null}
                </div>
            )}
        </StandardDialog>
    );
}
