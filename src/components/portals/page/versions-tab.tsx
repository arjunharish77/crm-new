"use client";

import { useEffect, useState } from "react";
import { History } from "lucide-react";
import { toast } from "sonner";
import { useConfirm } from "@/components/common/dialogs-provider";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { ListPager, usePagedList } from "@/components/common/list-pager";
import { Section } from "@/components/common/section";
import { TableSkeleton } from "@/components/common/skeletons";
import { StandardDialog } from "@/components/common/standard-dialog";
import { StatusBadge } from "@/components/common/status-badge";
import { RowActionsMenu, type RowAction } from "@/components/communications/shared/row-actions-menu";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import type { PortalDocument } from "@/lib/portals/document";
import type { PortalProblem } from "@/lib/portals/problems";
import { LinkWindow } from "../builder/windows";
import { ProblemList } from "../builder/problems-panel";
import { DiffList } from "../diff-list";
import { portalApi, saidBy, type PortalAnswer, type PortalApiError, type PortalEnvironment, type PortalLogEntry, type PortalVersion } from "../portal-api";
import { logWords } from "./log-words";

export function VersionsTab({ answer, onChanged }: { answer: PortalAnswer; onChanged: () => void }) {
    const { portal, can } = answer, confirm = useConfirm();
    const [loaded, setLoaded] = useState<{ versions: PortalVersion[]; log: PortalLogEntry[] } | null>(null), [error, setError] = useState<string | null>(null), [round, setRound] = useState(0), [link, setLink] = useState<string | null>(null), [moving, setMoving] = useState<{ version: PortalVersion; to: PortalEnvironment | null } | null>(null);
    useEffect(() => {
        let left = false;
        portalApi.versions(portal.id).then((now) => { if (!left) { setLoaded(now); setError(null); } }).catch((problem) => { if (!left) setError(saidBy(problem)); });
        return () => { left = true; };
    }, [portal.id, round]);
    const again = () => { setRound((now) => now + 1); onChanged(); }, log = usePagedList(loaded?.log ?? [], 10);
    const restore = async (version: PortalVersion) => {
        if (!(await confirm({ title: `Put version ${version.number} into the draft?`, description: "The pages you are working on are replaced by that version. Visitors see nothing of it until you publish. Changes in the draft that were never published go away.", confirmLabel: "Put it into the draft" }))) return;
        try { await portalApi.restore(portal.id, version.id); toast.success(`Version ${version.number} is in the draft now`); again(); } catch (problem) { toast.error(saidBy(problem)); }
    };
    if (error && !loaded) return <ErrorState description={error} onRetry={() => setRound((now) => now + 1)} />;
    if (!loaded) return <TableSkeleton rows={6} />;
    const live = loaded.versions.find((version) => version.isLive);
    const actionsOf = (version: PortalVersion): RowAction[] => [
        ...(can.build ? [{ key: "look", label: "Look at it", onSelect: () => setLink(version.id) }] : []),
        { key: "diff", label: live && !version.isLive ? "What is different from live" : "What is in it", onSelect: () => setMoving({ version, to: null }) },
        ...(can.build ? [{ key: "draft", label: "Put it into the draft", onSelect: () => void restore(version) }] : []),
        ...(can.build && !version.isStaging ? [{ key: "staging", label: "Put it on staging", onSelect: () => setMoving({ version, to: "STAGING" as const }) }] : []),
        ...(!version.isLive ? [{ key: "live", label: (live && version.number < live.number ? "Go back to it on live" : "Publish it to live") + (can.publishLive ? "" : " (admins only)"), disabled: !can.publishLive, onSelect: () => setMoving({ version, to: "LIVE" as const }) }] : []),
    ];
    return (
        <div>
            <Section title="Versions" description="Each time something is put on staging or live, it is kept here as it was.">
                {loaded.versions.length ? <Table><TableHeader><TableRow><TableHead className="sm:w-28">Version</TableHead><TableHead className="sm:w-40">Where it is</TableHead><TableHead>Note</TableHead><TableHead className="w-44 max-sm:hidden">Made</TableHead><TableHead className="w-44 max-sm:hidden">By</TableHead><TableHead className="w-12"><span className="sr-only">Actions</span></TableHead></TableRow></TableHeader>
                    <TableBody>{loaded.versions.map((version) => <TableRow key={version.id}><TableCell className="font-medium tabular-nums">{version.number}</TableCell><TableCell><span className="flex gap-1">{version.isLive ? <StatusBadge tone="success">Live</StatusBadge> : null}{version.isStaging ? <StatusBadge tone="info">Staging</StatusBadge> : null}{version.isLive || version.isStaging ? null : "—"}</span></TableCell><TableCell className="max-w-80 truncate max-sm:max-w-44" title={version.note ?? undefined}>{version.note || "—"}<span className="block truncate text-xs text-muted-foreground sm:hidden">{formatWorkspaceDateTime(version.createdAt)}</span></TableCell><TableCell className="max-sm:hidden">{formatWorkspaceDateTime(version.createdAt)}</TableCell><TableCell className="max-sm:hidden">{version.createdBy ?? "Somebody"}{/AI/.test(version.via) ? " with an AI app" : ""}</TableCell><TableCell className="text-right"><RowActionsMenu label={`Actions for version ${version.number}`} actions={actionsOf(version)} /></TableCell></TableRow>)}</TableBody></Table>
                    : <EmptyState variant="inline" icon={<History />} title="No versions yet" description="Put the draft on staging to make the first one." />}
            </Section>
            <Section title="What happened">
                {loaded.log.length ? <><ul className="divide-y rounded-lg border bg-card">{log.items.map((entry) => <li key={entry.id} className="flex flex-wrap items-baseline justify-between gap-x-3 px-3 py-1.5 text-sm"><span className="min-w-0 break-words">{logWords(entry)}</span><span className="shrink-0 text-xs text-muted-foreground">{entry.actor ? `${entry.actor}, ` : ""}{formatWorkspaceDateTime(entry.createdAt)}</span></li>)}</ul><ListPager paging={log} label="What happened" className="pt-2" /></> : <p className="text-sm text-muted-foreground">Nothing yet.</p>}
            </Section>
            {link ? <LinkWindow portalId={portal.id} kind="PREVIEW" versionId={link} onClose={() => setLink(null)} /> : null}
            {moving ? <VersionWindow portalId={portal.id} version={moving.version} to={moving.to} against={moving.to === "STAGING" ? loaded.versions.find((version) => version.isStaging) : live} onClose={() => setMoving(null)} onDone={() => { setMoving(null); again(); }} /> : null}
        </div>
    );
}

/** What an older version would change, and the button that puts it there. */
function VersionWindow({ portalId, version, to, against, onClose, onDone }: { portalId: string; version: PortalVersion; to: PortalEnvironment | null; against?: PortalVersion; onClose: () => void; onDone: () => void }) {
    const [documents, setDocuments] = useState<{ before: PortalDocument | null; after: PortalDocument } | null>(null), [error, setError] = useState<string | null>(null), [problems, setProblems] = useState<PortalProblem[]>([]), [busy, setBusy] = useState(false);
    const beforeId = against && against.id !== version.id ? against.id : null, back = to === "LIVE" && !!against && version.number < against.number;
    useEffect(() => {
        let left = false;
        Promise.all([beforeId ? portalApi.version(portalId, beforeId) : null, portalApi.version(portalId, version.id)]).then(([before, after]) => { if (!left) setDocuments({ before: before?.document ?? null, after: after.document }); }).catch((problem) => { if (!left) setError(saidBy(problem)); });
        return () => { left = true; };
    }, [portalId, beforeId, version.id]);
    const go = async () => {
        if (!to) return;
        setBusy(true); setError(null); setProblems([]);
        try { await portalApi.publish(portalId, { to, versionId: version.id }); toast.success(to === "LIVE" ? `Version ${version.number} is live now` : `Version ${version.number} is on staging now`); onDone(); }
        catch (problem) { setError(saidBy(problem)); setProblems((problem as PortalApiError).body?.problems ?? []); setBusy(false); }
    };
    const place = to === "STAGING" ? "staging" : "live";
    return (
        <StandardDialog open onClose={onClose} title={!to ? `Version ${version.number}` : back ? `Go back to version ${version.number}?` : `Put version ${version.number} on ${place}?`} subtitle={to === "LIVE" ? "Everybody who opens the portal sees it at once. The draft stays as it is." : to ? "The draft stays as it is." : undefined} actions={<><Button type="button" variant="outline" onClick={onClose}>{to ? "Cancel" : "Close"}</Button>{to ? <Button type="button" onClick={go} isLoading={busy} disabled={!documents}>{back ? "Go back to it" : `Put it on ${place}`}</Button> : null}</>}>
            <div className="space-y-3">
                {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
                {problems.length && documents ? <div className="rounded-lg border border-status-danger px-3"><ProblemList problems={problems} document={documents.after} /></div> : null}
                {documents ? <section className="space-y-1.5"><h3 className="text-sm font-semibold">{beforeId ? `What is different from version ${against!.number}, ${place} now` : "What is in it"}</h3><DiffList before={documents.before} after={documents.after} /></section> : error ? null : <Skeleton className="h-24 w-full" />}
            </div>
        </StandardDialog>
    );
}
