"use client";

import { useCallback, useEffect, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { AddSourceWindow } from "@/components/capture/add-source-window";
import { ConnectionWindow } from "@/components/capture/connection-window";
import { ConnectionsTab } from "@/components/capture/connections-tab";
import { API, sourcePage, type ConnectionShown, type SourceOptions, type SourceShown } from "@/components/capture/shared";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { PageTabs, usePageTab } from "@/components/common/page-tabs";
import { TableSkeleton } from "@/components/common/skeletons";
import { StatusBadge } from "@/components/common/status-badge";
import { PageHeader } from "@/components/layout/page-header";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiFetch } from "@/lib/api";
import { SOURCE_KIND_LABELS } from "@/lib/capture/sources";
import { formatWorkspaceDateTime } from "@/lib/date-format";

type Page = { sources: SourceShown[]; options: SourceOptions };
const number = (value: number) => value.toLocaleString("en-IN");

/** Whether leads can come: said before somebody waits for them in vain. */
function state(source: SourceShown): { tone: "success" | "warning" | "danger" | "neutral"; label: string } {
    if (!source.isActive) return { tone: "neutral", label: "Off" };
    if (source.lastError) return { tone: "danger", label: "Needs a look" };
    if (source.kind === "GOOGLE_ADS" && !source.hasKey) return { tone: "warning", label: "Needs a key" };
    return source.lastReceivedAt ? { tone: "success", label: "On" } : { tone: "neutral", label: "No leads yet" };
}

// Settings › Integrations › Lead sources (docs/crm/LEAD_SOURCES_PLAN.md): Meta's and Google's lead forms and agencies.
export default function LeadSourcesPage() {
    const router = useRouter();
    const [tab, setTab] = usePageTab([{ value: "sources", label: "" }, { value: "connections", label: "" }], "sources");
    const [page, setPage] = useState<Page | null>(null), [connections, setConnections] = useState<ConnectionShown[] | null>(null), [failure, setFailure] = useState<{ message?: string; status?: number } | null>(null);
    const [adding, setAdding] = useState(false), [connecting, setConnecting] = useState<{ item: ConnectionShown | null; then?: "source" } | null>(null);

    const load = useCallback(async () => {
        setFailure(null);
        try {
            const [sources, links] = await Promise.all([apiFetch<Page>(API), apiFetch<{ connections: ConnectionShown[] }>(`${API}/connections`)]);
            setPage(sources); setConnections(links.connections);
        } catch (error) { setFailure(error as { message?: string; status?: number }); }
    }, []);
    useEffect(() => { void load(); }, [load]);

    const connected = async (next: ConnectionShown[], id: string) => {
        const then = connecting?.then, wrong = next.find((item) => item.id === id)?.config.missing?.length;
        setConnections(next); setConnecting(null);
        toast[wrong ? "warning" : "success"](wrong ? "Connection saved, but the access token lacks some rights" : "Connection saved");
        await load();
        if (then === "source") setAdding(true);
    };
    return (
        <div className="min-w-0">
            <PageHeader title="Lead sources" description="Leads from Facebook, Instagram, Google Ads and agencies."
                primaryAction={page ? tab === "connections" ? <Button onClick={() => setConnecting({ item: null })}>Add connection</Button> : <Button onClick={() => setAdding(true)}>Add source</Button> : undefined} />
            {failure ? <ErrorState kind={failure.status === 403 ? "permission" : undefined} description={failure.status === 403 ? failure.message : "The lead sources couldn't be loaded."} onRetry={load} /> : (
                <div className="space-y-4">
                    <PageTabs label="Lead sources" value={tab} onChange={setTab} tabs={[{ value: "sources", label: "Sources", count: page?.sources.length }, { value: "connections", label: "Connections", count: connections?.length }]} />
                    <div role="tabpanel" aria-labelledby={`tab-${tab}`}>
                        {!page || !connections ? <TableSkeleton rows={6} columns={6} /> : tab === "connections" ? (
                            <ConnectionsTab connections={connections} onChange={setConnections} onAdd={() => setConnecting({ item: null })} onEdit={(item) => setConnecting({ item })} />
                        ) : !page.sources.length ? (
                            <EmptyState title="No lead source yet" description="Add one for each campaign or agency. You then see which one brings leads, and what they cost." action={<Button variant="outline" onClick={() => setAdding(true)}>Add source</Button>} />
                        ) : (
                            <Card className="gap-0 overflow-hidden py-0">
                                <Table data-phone-cards>
                                    <TableHeader>
                                        <TableRow><TableHead>Name</TableHead><TableHead>From</TableHead><TableHead>State</TableHead><TableHead className="text-right" title="In the last 30 days">Received</TableHead><TableHead className="text-right" title="In the last 30 days">New leads</TableHead><TableHead className="text-right" title="In the last 30 days">Came again</TableHead><TableHead className="text-right" title="In the last 30 days">Refused</TableHead><TableHead>Last lead</TableHead></TableRow>
                                    </TableHeader>
                                    <TableBody>
                                        {page.sources.map((source) => {
                                            const now = state(source);
                                            return (
                                                <TableRow key={source.id}>
                                                    <TableCell data-label="Name" className="max-w-0 min-w-40 truncate font-medium max-md:max-w-none"><HoverLink href={sourcePage(source.id)} className="hover:underline focus-visible:underline" title={source.name}>{source.name}</HoverLink></TableCell>
                                                    <TableCell data-label="From" className="whitespace-nowrap">{SOURCE_KIND_LABELS[source.kind]}</TableCell>
                                                    <TableCell data-label="State" title={source.lastError ?? undefined}><StatusBadge tone={now.tone}>{now.label}</StatusBadge></TableCell>
                                                    <TableCell data-label="Received" className="text-right tabular-nums">{number(source.counts.received)}</TableCell>
                                                    <TableCell data-label="New leads" className="text-right tabular-nums">{number(source.counts.made)}</TableCell>
                                                    <TableCell data-label="Came again" className="text-right tabular-nums">{number(source.counts.again)}</TableCell>
                                                    <TableCell data-label="Refused" className="text-right tabular-nums">{source.counts.refused ? <HoverLink href={`${sourcePage(source.id)}?filter=REFUSED`} className="text-destructive hover:underline">{number(source.counts.refused)}</HoverLink> : 0}</TableCell>
                                                    <TableCell data-label="Last lead" className="whitespace-nowrap">{source.lastReceivedAt ? formatWorkspaceDateTime(source.lastReceivedAt) : "—"}</TableCell>
                                                </TableRow>
                                            );
                                        })}
                                    </TableBody>
                                </Table>
                                <p className="border-t px-4 py-2 text-xs text-muted-foreground">Numbers are of the last 30 days. What happens to a lead that is there already is set in <HoverLink href="/dashboard/settings/integrations/capture-rules" className="text-primary hover:underline">Capture rules</HoverLink>.</p>
                            </Card>
                        )}
                    </div>
                </div>
            )}
            {adding && page ? <AddSourceWindow options={page.options} onClose={() => setAdding(false)} onConnect={() => { setAdding(false); setConnecting({ item: null, then: "source" }); }}
                onAdded={(source, note) => { if (note) toast.warning(note); else toast.success("Source added"); router.push(`${sourcePage(source.id)}?section=setup`); }} /> : null}
            {connecting ? <ConnectionWindow connection={connecting.item} onClose={() => setConnecting(null)} onSaved={(next, id) => void connected(next, id)} /> : null}
        </div>
    );
}
