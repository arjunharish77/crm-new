"use client";

import { useEffect, useMemo, useState } from "react";
import { Check, CircleAlert, Info, RotateCcw } from "lucide-react";
import { EmptyState } from "@/components/common/empty-state";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Textarea } from "@/components/ui/textarea";
import type { PortalDocument } from "@/lib/portals/document";
import { findNode } from "@/lib/portals/edit";
import { portalProblems, type PortalProblem } from "@/lib/portals/problems";
import { formatWorkspaceRelativeTime } from "@/lib/date-format";
import { portalApi, saidBy, type PortalOptions } from "../portal-api";
import { useBuilder, useBuilderBase, useBuilderExtras, type BuilderUi } from "./builder-context";
import { PanelTop, SwitchControl } from "./controls";
import { placeOfIssue, type IssuePlace } from "./issues";
import { nodeLabel } from "./placing";

// What has to be put right before going live, and what others said about a page or block.

/** What the document needs, a moment after the last change. */
export function useProblems(document: PortalDocument, assetIds: ReadonlySet<string>, programIds: ReadonlySet<string> | undefined, fees?: PortalOptions["fees"], interviews?: boolean): PortalProblem[] {
    const [settled, setSettled] = useState(document);
    useEffect(() => { const timer = setTimeout(() => setSettled(document), 400); return () => clearTimeout(timer); }, [document]);
    return useMemo(() => portalProblems(settled, { assetIds, programIds, fees, interviews }), [settled, assetIds, programIds, fees, interviews]);
}
/** Opens the page, block, form or panel something is about. */
export function useGoTo() {
    const { store, setUi } = useBuilderBase();
    return (place: IssuePlace, panel?: BuilderUi["panel"]) => {
        const document = store.get().document, areas = { theme: "theme", menus: "menus", site: "site", languages: "site" } as const;
        if (place.formId) { setUi({ middle: "forms", formId: place.formId, fieldId: place.fieldId ?? null }); return; }
        if (place.area) { setUi({ middle: "canvas", panel: areas[place.area] }); return; }
        const found = place.nodeId ? findNode(document, place.nodeId) : null, pageId = found ? found.pageId : place.pageId, partId = found ? found.partId : place.partId;
        if (partId) store.dispatch({ type: "open", place: { partId }, select: found?.node.id ?? null });
        else if (pageId) store.dispatch({ type: "open", place: { pageId }, select: found?.node.id ?? null });
        else return;
        setUi({ middle: "canvas", ...(panel ? { panel } : {}) });
    };
}
/** The page, part or form something is about, by name. */
export function whereWords(document: PortalDocument, place: IssuePlace): string {
    const found = place.nodeId ? findNode(document, place.nodeId) : null, pageId = found?.pageId ?? place.pageId, partId = found?.partId ?? place.partId;
    const words = [pageId ? document.pages.find((page) => page.id === pageId)?.title : partId ? document.parts.find((part) => part.id === partId)?.name : place.formId ? document.forms.find((form) => form.id === place.formId)?.name : null, found ? nodeLabel(found.node, document) : null];
    return words.filter(Boolean).join(", ");
}

export function ProblemList({ problems, document, onGo }: { problems: PortalProblem[]; document: PortalDocument; onGo?: (problem: PortalProblem) => void }) {
    return (
        <ul className="divide-y">
            {[...problems].sort((one, two) => Number(one.level === "look") - Number(two.level === "look")).map((problem, at) => {
                const where = whereWords(document, problem), inside = <>{problem.level === "stop" ? <CircleAlert className="mt-0.5 size-4 shrink-0 text-destructive" aria-label="Has to be put right" /> : <Info className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-label="Worth a look" />}<span className="min-w-0"><span className="block break-words text-sm">{problem.message}</span>{where ? <span className="block truncate text-xs text-muted-foreground">{where}</span> : null}</span></>;
                return <li key={`${problem.code}.${problem.nodeId ?? problem.formId ?? problem.pageId ?? ""}.${at}`}>{onGo ? <button type="button" onClick={() => onGo(problem)} className="flex w-full gap-2 px-3 py-2 text-left hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">{inside}</button> : <div className="flex gap-2 py-2">{inside}</div>}</li>;
            })}
        </ul>
    );
}

export function ProblemsPanel({ problems, unsaved }: { problems: PortalProblem[]; unsaved: boolean }) {
    const { portalId } = useBuilderBase(), { issues } = useBuilderExtras(), document = useBuilder((state) => state.document), go = useGoTo();
    const [server, setServer] = useState<PortalProblem[] | null>(null);
    // The server knows a few things this page doesn't; it can only look at what is saved.
    useEffect(() => {
        if (unsaved) return;
        let left = false;
        portalApi.problems(portalId).then((answer) => { if (!left) setServer(answer.problems); }).catch(() => undefined);
        return () => { left = true; };
    }, [portalId, unsaved, problems]);
    const known = new Set(problems.map((problem) => `${problem.code}.${problem.message}`)), all = unsaved || !server ? problems : [...problems, ...server.filter((problem) => !known.has(`${problem.code}.${problem.message}`))];
    const stops = all.filter((problem) => problem.level === "stop").length;
    return (
        <>
            <PanelTop title="Check"><p className="text-xs text-muted-foreground">{issues.length ? "Some changes can't be saved yet." : stops ? `${stops} ${stops === 1 ? "thing has" : "things have"} to be put right before this can go live.` : all.length ? "This can go live. A few things are worth a look." : "Nothing to put right."}</p></PanelTop>
            {issues.length ? <ul className="divide-y border-b bg-status-danger/40">{issues.map((issue, at) => { const place = placeOfIssue(document, issue.path); return <li key={at}><button type="button" onClick={() => go(place)} className="w-full px-3 py-2 text-left hover:bg-muted"><span className="block text-sm">{issue.message}</span><span className="block text-xs text-muted-foreground">{whereWords(document, place) || "Portal"}</span></button></li>; })}</ul> : null}
            {all.length ? <ProblemList problems={all} document={document} onGo={(problem) => problem.nodeId || problem.pageId || problem.partId || problem.formId ? go(problem) : go({ area: /LANG|TRANSL/.test(problem.code) ? "languages" : /MENU|LINK/.test(problem.code) ? "menus" : /COLOU?R|CONTRAST|FONT/.test(problem.code) ? "theme" : "site" })} /> : <EmptyState variant="inline" icon={<Check />} title="All good" />}
        </>
    );
}

export function CommentsPanel() {
    const { portalId, reloadComments } = useBuilderBase(), { comments } = useBuilderExtras(), go = useGoTo();
    const document = useBuilder((state) => state.document), place = useBuilder((state) => state.place), selectedId = useBuilder((state) => state.selectedId);
    const [text, setText] = useState(""), [busy, setBusy] = useState<string | null>(null), [error, setError] = useState<string | null>(null), [done, setDone] = useState(false);
    const about = whereWords(document, { ...place, ...(selectedId ? { nodeId: selectedId } : {}) }), shown = comments.filter((comment) => done || !comment.resolvedAt);
    const run = async (key: string, work: () => Promise<unknown>) => { setBusy(key); setError(null); try { await work(); reloadComments(); return true; } catch (problem) { setError(saidBy(problem)); return false; } finally { setBusy(null); } };
    const add = async () => { if (text.trim() && await run("add", () => portalApi.addComment(portalId, { body: text.trim(), ...(place.pageId ? { pageId: place.pageId } : {}), ...(selectedId ? { nodeId: selectedId } : {}) }))) setText(""); };
    return (
        <>
            <PanelTop title="Comments" />
            <div className="space-y-2 border-b p-3">
                <Textarea aria-label={`Comment about ${about}`} value={text} onChange={(event) => setText(event.target.value)} rows={3} maxLength={4000} placeholder="Write a comment" className="text-sm" />
                <div className="flex items-center justify-between gap-2"><p className="min-w-0 truncate text-xs text-muted-foreground" title={about}>About {about}</p><Button type="button" size="xs" onClick={add} disabled={!text.trim()} isLoading={busy === "add"}>Add</Button></div>
                {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
            </div>
            {comments.some((comment) => comment.resolvedAt) ? <div className="border-b px-3 py-2"><SwitchControl label="Show the ones that are done" value={done} onChange={setDone} /></div> : null}
            {shown.length ? <ul className="divide-y">{shown.map((comment) => {
                const where = whereWords(document, { nodeId: comment.nodeId ?? undefined, pageId: comment.pageId ?? undefined });
                return (
                    <li key={comment.id} className="space-y-1 px-3 py-2">
                        <div className="flex items-center gap-2"><p className="min-w-0 flex-1 truncate text-xs text-muted-foreground"><span className="font-medium text-foreground">{comment.authorName}</span> {formatWorkspaceRelativeTime(comment.createdAt)}</p>
                            <IconButton label={comment.resolvedAt ? "Open it again" : "Mark as done"} variant="ghost" size="icon-xs" disabled={busy === comment.id} onClick={() => run(comment.id, () => portalApi.resolveComment(portalId, comment.id, !comment.resolvedAt))}>{comment.resolvedAt ? <RotateCcw /> : <Check />}</IconButton></div>
                        <p className="whitespace-pre-wrap break-words text-sm">{comment.body}</p>
                        {where ? <button type="button" className="max-w-full truncate text-xs text-primary hover:underline" onClick={() => go({ nodeId: comment.nodeId ?? undefined, pageId: comment.pageId ?? undefined })}>{where}</button> : <p className="text-xs text-muted-foreground">What it was about isn&apos;t there any more</p>}
                    </li>
                );
            })}</ul> : <EmptyState variant="inline" title="No comments" description="Choose a block to say something about it, or none for the whole page." />}
        </>
    );
}
