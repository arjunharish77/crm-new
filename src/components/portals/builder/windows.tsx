"use client";

import { useEffect, useState } from "react";
import { Copy, ExternalLink } from "lucide-react";
import { toast } from "sonner";
import { FormField } from "@/components/common/form-field";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import type { PortalDocument } from "@/lib/portals/document";
import type { PortalProblem } from "@/lib/portals/problems";
import { copyWords } from "../copy-words";
import { DiffList } from "../diff-list";
import { portalApi, saidBy, type DraftConflict, type PortalApiError, type PortalEnvironment, type PortalVersionRef } from "../portal-api";
import { useBuilderBase } from "./builder-context";
import { ProblemList, useGoTo } from "./problems-panel";

export const PLACE_WORDS: Record<PortalEnvironment, { title: string; button: string; done: string }> = {
    STAGING: { title: "Put on staging", button: "Put on staging", done: "It is on staging now" },
    LIVE: { title: "Publish to live", button: "Publish to live", done: "It is live now" },
};
type Ready = { document: PortalDocument; revision: number; before: PortalDocument | null; problems: PortalProblem[] };
/** Draw it only while it is open. */
export function PublishWindow({ to, current, saveNow, onClose, onPublished }: { to: PortalEnvironment; current: PortalVersionRef | null; saveNow: () => Promise<boolean>; onClose: () => void; onPublished: (to: PortalEnvironment, version: PortalVersionRef) => void }) {
    const { store, portalId, can } = useBuilderBase(), go = useGoTo(), words = PLACE_WORDS[to];
    const [ready, setReady] = useState<Ready | null>(null), [error, setError] = useState<string | null>(null), [note, setNote] = useState(""), [busy, setBusy] = useState(false), [round, setRound] = useState(0);
    useEffect(() => {
        let left = false;
        const look = async () => {
            if (!(await saveNow())) throw new Error("Your last changes aren't saved yet. Put right what the builder says first, then try again.");
            const { document, revision } = store.get();
            const [{ problems }, before] = await Promise.all([portalApi.problems(portalId), current ? portalApi.version(portalId, current.id).then((version) => version.document) : null]);
            if (!left) { setReady({ document, revision, before, problems }); setError(null); }
        };
        look().catch((problem) => { if (!left) setError(saidBy(problem)); });
        return () => { left = true; };
    }, [store, portalId, current, saveNow, round]);
    const stops = ready?.problems.filter((problem) => problem.level === "stop") ?? [], mayGo = to === "STAGING" ? can.build : can.publishLive, blocked = to === "LIVE" && stops.length > 0;
    const publish = async () => {
        if (!ready) return;
        setBusy(true); setError(null);
        try {
            const { version } = await portalApi.publish(portalId, { to, baseRevision: ready.revision, ...(note.trim() ? { note: note.trim() } : {}) });
            toast.success(words.done); onPublished(to, version); onClose();
        } catch (problem) {
            const { body } = problem as PortalApiError;
            if (body?.problems) setReady({ ...ready, problems: body.problems });
            setError(saidBy(problem));
        } finally { setBusy(false); }
    };
    return (
        <StandardDialog open onClose={onClose} title={words.title} subtitle={to === "LIVE" ? "Everybody who opens the portal sees it at once." : "Only you and the people who test it see it."} actions={<>
            <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
            {error && !ready ? <Button type="button" onClick={() => { setError(null); setRound((now) => now + 1); }}>Try again</Button> : <Button type="button" onClick={publish} disabled={!ready || !mayGo || blocked} isLoading={busy}>{words.button}</Button>}
        </>}>
            <div className="space-y-3">
                {!mayGo ? <p className="rounded-lg border bg-muted px-3 py-2 text-sm">{to === "LIVE" ? "Only a workspace admin can publish to live. Put it on staging and ask an admin to look at it." : "Your role can look at portals but not change them."}</p> : null}
                {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
                {!ready ? error ? null : <div role="status" aria-label="Checking" className="space-y-2"><Skeleton className="h-4 w-40" /><Skeleton className="h-24 w-full" /></div> : <>
                    {stops.length ? <section className="rounded-lg border border-status-danger px-3 pt-2"><h3 className="text-sm font-semibold">{to === "LIVE" ? "Put this right first" : "This has to be put right before it can go live"}</h3><ProblemList problems={stops} document={ready.document} onGo={(problem) => { onClose(); go(problem, "problems"); }} /></section> : null}
                    <section className="space-y-1.5"><h3 className="text-sm font-semibold">{current ? `What changes from version ${current.number}` : "What goes there"}</h3><DiffList before={ready.before} after={ready.document} /></section>
                    <FormField id="publish-note" label="Note" help="So others know later what this version was about"><Input value={note} onChange={(event) => setNote(event.target.value)} maxLength={500} /></FormField>
                </>}
            </div>
        </StandardDialog>
    );
}

export function ConflictWindow({ conflict, message, busy, onSettle, onLater }: { conflict: DraftConflict; message?: string; busy: "mine" | "theirs" | null; onSettle: (keep: "mine" | "theirs") => void; onLater: () => void }) {
    return (
        <StandardDialog open maxWidth="xs" onClose={onLater} title={`${conflict.by ?? "Somebody else"} changed this portal${conflict.at ? ` at ${formatWorkspaceDateTime(conflict.at)}` : ""}`} actions={<>
            <Button type="button" variant="outline" onClick={() => onSettle("mine")} isLoading={busy === "mine"} disabled={!!busy}>Keep mine</Button>
            <Button type="button" onClick={() => onSettle("theirs")} isLoading={busy === "theirs"} disabled={!!busy}>Load theirs</Button>
        </>}>
            <div className="space-y-2 text-sm"><p>Your last changes aren&apos;t saved, so nothing of theirs is lost.</p><p><strong>Load theirs</strong> shows the portal as they left it. Your unsaved changes go away.</p><p><strong>Keep mine</strong> saves the portal as you see it here. What they changed goes away.</p>{message ? <p className="text-muted-foreground">{message}</p> : null}</div>
        </StandardDialog>
    );
}

export function LinkWindow({ portalId, kind, versionId, onClose }: { portalId: string; kind: "PREVIEW" | "UPLOAD"; versionId?: string; onClose: () => void }) {
    const [made, setMade] = useState<{ url: string; expiresAt: string } | null>(null), [error, setError] = useState<string | null>(null), [round, setRound] = useState(0);
    useEffect(() => {
        let left = false;
        portalApi.link(portalId, { kind, ...(versionId ? { versionId } : {}) }).then((link) => { if (!left) setMade(link); }).catch((problem) => { if (!left) setError(saidBy(problem)); });
        return () => { left = true; };
    }, [portalId, kind, versionId, round]);
    const preview = kind === "PREVIEW";
    return (
        <StandardDialog open onClose={onClose} title={preview ? "Preview link" : "Upload link"} subtitle={preview ? "Anybody with this link can look at the pages you are working on, without signing in. Nothing they do there is kept." : "Anybody with this link can add pictures, fonts and documents to this portal, without signing in."} actions={<>
            <Button type="button" variant="outline" onClick={onClose}>Close</Button>
            {error ? <Button type="button" onClick={() => { setError(null); setRound((now) => now + 1); }}>Try again</Button> : <Button type="button" disabled={!made} onClick={() => made && copyWords(made.url, "Link copied")}><Copy />Copy link</Button>}
        </>}>
            {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : !made ? <Skeleton className="h-8 w-full" /> : <div className="space-y-2"><div className="flex gap-2"><Input readOnly aria-label="Link" value={made.url} onFocus={(event) => event.target.select()} className="font-mono md:text-xs" />{preview ? <Button asChild variant="outline"><a href={made.url} target="_blank" rel="noreferrer"><ExternalLink />Open</a></Button> : null}</div><p className="text-xs text-muted-foreground">It works until {formatWorkspaceDateTime(made.expiresAt)}{preview ? "." : ", for up to 40 files. Give it only to a tool you trust."}</p></div>}
        </StandardDialog>
    );
}
