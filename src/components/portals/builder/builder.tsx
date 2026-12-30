"use client";

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import Link from "next/link";
import { ArrowLeft, Component, Eye, FileCode2, Files, Folder, Layers, ListChecks, Menu, MessageSquare, Monitor, MoreHorizontal, Palette, Plus, Redo2, Settings2, Smartphone, Tablet, Undo2 } from "lucide-react";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { IconButton } from "@/components/ui/icon-button";
import { Segmented } from "@/components/ui/segmented";
import { Skeleton } from "@/components/ui/skeleton";
import { useUnsavedChangesGuard } from "@/hooks/use-unsaved-changes-guard";
import { formatWorkspaceRelativeTime } from "@/lib/date-format";
import { isBehindWindow, isTypingContext } from "@/lib/keyboard-shortcuts";
import { findNode } from "@/lib/portals/edit";
import { languageLabel } from "@/lib/portals/text";
import { cn } from "@/lib/utils";
import { assetBaseOf, portalApi, saidBy, type PortalAnswer, type PortalApiError, type PortalAsset, type PortalComment, type PortalEnvironment, type PortalOptions, type PortalTemplate } from "../portal-api";
import { BuilderBaseContext, BuilderExtrasContext, BuilderUiContext, useBuilder, useBuilderBase, useBuilderExtras, useBuilderUi, type BuilderBase, type BuilderUi, type PanelKey } from "./builder-context";
import { Canvas } from "./canvas";
import { BuilderDragging, useIsDragging } from "./dragging";
import { FormInspector, FormsMiddle } from "./form-panels";
import { Inspector } from "./inspector";
import { AddPanel, LayersPanel, PagesPanel, PartsPanel } from "./page-panels";
import { neighbour } from "./placing";
import { CommentsPanel, ProblemsPanel, useProblems } from "./problems-panel";
import { CssPanel, FilesPanel, MenusPanel, SitePanel, ThemePanel } from "./site-panels";
import { createBuilderStore, firstPlace, isDirty, startState } from "./store";
import { TranslationsMiddle } from "./translations-middle";
import type { SaveState } from "./autosave";
import { useAutosave, useSaveBeforeLeaving } from "./use-autosave";
import { useNodeActions, type NodeActions } from "./use-actions";
import { ConflictWindow, LinkWindow, PublishWindow } from "./windows";

// The portal builder: one screen between the CRM's header and the bottom of the window. Left: what to add and
// what the portal is made of. Middle: the page, the forms or the translations. Right: what is chosen.

const FILL = "-mx-4 -my-3 flex h-[calc(100dvh-var(--app-header-offset))] min-h-96 flex-col overflow-hidden bg-background md:in-data-[chat-button=on]:-mb-16 lg:-mx-5";
const WIDE = "(min-width: 1000px)";
const watchWidth = (changed: () => void) => { const media = window.matchMedia(WIDE); media.addEventListener("change", changed); return () => media.removeEventListener("change", changed); };
const useWide = () => useSyncExternalStore(watchWidth, () => window.matchMedia(WIDE).matches, () => true);

export default function PortalBuilder({ portalId }: { portalId: string }) {
    const [answer, setAnswer] = useState<PortalAnswer | null>(null), [error, setError] = useState<PortalApiError | null>(null), [round, setRound] = useState(0), wide = useWide();
    useEffect(() => {
        // Not loaded on a phone, where it can't be used; once it is there it stays.
        if (answer || !wide) return;
        let left = false;
        portalApi.get(portalId).then((loaded) => { if (!left) { setAnswer(loaded); setError(null); } }).catch((problem) => { if (!left) setError(problem); });
        return () => { left = true; };
    }, [portalId, round, wide, answer]);
    // Once somebody is building, a narrower window doesn't throw their work away.
    if (!answer && !wide) return <NeedsWidth portalId={portalId} />;
    if (error) return <ErrorState kind={error.status === 403 ? "permission" : "error"} description={saidBy(error)} onRetry={error.status === 403 || error.status === 404 ? undefined : () => setRound((now) => now + 1)} />;
    if (!answer) return <div className={FILL} role="status" aria-label="Loading the builder"><div className="flex h-12 items-center gap-3 border-b bg-card px-3"><Skeleton className="h-5 w-48" /></div><div className="flex min-h-0 flex-1"><div className="w-80 space-y-3 border-r bg-card p-3"><Skeleton className="h-6 w-full" /><Skeleton className="h-6 w-full" /><Skeleton className="h-6 w-full" /></div><div className="flex-1 bg-muted p-4"><Skeleton className="mx-auto h-96 w-full max-w-4xl" /></div></div></div>;
    return <BuilderWorkspace key={portalId} answer={answer} narrow={!wide} />;
}
const NeedsWidth = ({ portalId }: { portalId: string }) => <EmptyState icon={<Monitor />} title="The builder needs a wider screen" description="Open it on a laptop, or make this window wider. Submissions, versions and settings work here too." action={<Button asChild variant="outline"><Link href={`/dashboard/portals/${portalId}`}>Back to the portal</Link></Button>} />;

/** The builder around a portal that is there; apart from the loading, so it can be drawn in a test. */
export function BuilderWorkspace({ answer, narrow }: { answer: PortalAnswer; narrow: boolean }) {
    const { portal, can } = answer, portalId = portal.id, [store] = useState(() => createBuilderStore(startState(portal.draft, portal.draftRevision)));
    const [ui, setUiState] = useState<BuilderUi>({ panel: "add", middle: "canvas", formId: null, fieldId: null, screen: "base", zoom: "fit", signedIn: false, language: null });
    const [assets, setAssetsState] = useState<PortalAsset[]>(answer.assets), [options, setOptions] = useState<PortalOptions | null>(null), [comments, setComments] = useState<PortalComment[]>([]), [templates, setTemplates] = useState<PortalTemplate[]>([]);
    const reloadComments = useCallback(() => { portalApi.comments(portalId).then((loaded) => setComments(loaded.comments)).catch(() => undefined); }, [portalId]);
    const reloadTemplates = useCallback(() => { portalApi.templates().then((loaded) => setTemplates(loaded.templates)).catch(() => undefined); }, []);
    useEffect(() => { reloadComments(); reloadTemplates(); portalApi.options(portal.packKey).then(setOptions).catch(() => undefined); }, [portal.packKey, reloadComments, reloadTemplates]);
    const readOnly = !can.build, save = useAutosave(store, portalId, portal.draftUpdatedAt, readOnly);
    const base = useMemo<BuilderBase>(() => ({
        store, portalId, portalName: portal.name, packKey: portal.packKey, can, readOnly, settings: portal.settings, assetBase: assetBaseOf(portalId), setAssets: setAssetsState, reloadComments, reloadTemplates,
        edit: (change, { group, select, place } = {}) => { if (readOnly) return; const before = store.get().document, document = change(before); if (document !== before || place || select !== undefined) store.dispatch({ type: "change", document, group, ...(select === undefined ? {} : { select }), ...(place ? { place } : {}) }); },
        setUi: (change) => setUiState((now) => ({ ...now, ...change })),
    }), [store, portalId, portal, can, readOnly, reloadComments, reloadTemplates]);
    const extras = useMemo(() => ({ assets, options, comments, templates, issues: save.issues }), [assets, options, comments, templates, save.issues]);
    return (
        <BuilderBaseContext.Provider value={base}><BuilderUiContext.Provider value={ui}><BuilderExtrasContext.Provider value={extras}>
            <BuilderDragging><Shell answer={answer} save={save} narrow={narrow} /></BuilderDragging>
        </BuilderExtrasContext.Provider></BuilderUiContext.Provider></BuilderBaseContext.Provider>
    );
}

const RAIL: Array<{ key: PanelKey; label: string; icon: ReactNode; build?: boolean }> = [
    { key: "add", label: "Add", icon: <Plus /> }, { key: "pages", label: "Pages", icon: <Files /> }, { key: "layers", label: "Layers", icon: <Layers /> }, { key: "parts", label: "Shared", icon: <Component /> },
    { key: "theme", label: "Theme", icon: <Palette /> }, { key: "menus", label: "Menus", icon: <Menu /> }, { key: "site", label: "Portal", icon: <Settings2 /> }, { key: "files", label: "Files", icon: <Folder /> }, { key: "css", label: "CSS", icon: <FileCode2 />, build: true },
    { key: "problems", label: "Check", icon: <ListChecks /> }, { key: "comments", label: "Comments", icon: <MessageSquare /> },
];
type Opened = { kind: "publish"; to: PortalEnvironment } | { kind: "link"; link: "PREVIEW" | "UPLOAD" } | null;

function Shell({ answer, save, narrow }: { answer: PortalAnswer; save: ReturnType<typeof useAutosave>; narrow: boolean }) {
    const { portal, can } = answer, { setAssets, setUi, portalId, readOnly } = useBuilderBase(), ui = useBuilderUi(), { assets, options, comments, issues } = useBuilderExtras(), actions = useNodeActions();
    const document = useBuilder((state) => state.document), dirty = useBuilder(isDirty), partOpen = useBuilder((state) => state.place.partId !== undefined);
    const [opened, setOpened] = useState<Opened>(null), [live, setLive] = useState(portal.live), [staging, setStaging] = useState(portal.staging), [later, setLater] = useState<unknown>(null), [settling, setSettling] = useState<"mine" | "theirs" | null>(null);
    const assetIds = useMemo(() => new Set(assets.map((asset) => asset.id)), [assets]), programIds = useMemo(() => options?.programmes.length ? new Set(options.programmes.map((programme) => programme.id)) : undefined, [options]);
    const fees = useMemo(() => options?.fees?.filter((fee) => !fee.portalId || fee.portalId === portalId), [options, portalId]);
    const problems = useProblems(document, assetIds, programIds, fees, portal.settings.interviews.on), stops = problems.filter((problem) => problem.level === "stop").length + issues.length, open = comments.filter((comment) => !comment.resolvedAt).length;
    useSaveBeforeLeaving(dirty, save.saveNow);
    useUnsavedChangesGuard(dirty, "the changes that aren't saved yet");
    useBuilderKeys(actions);
    const settle = async (keep: "mine" | "theirs") => { setSettling(keep); await save.settle(keep); setSettling(null); };
    const panels: Record<PanelKey, ReactNode> = {
        add: <AddPanel />, pages: <PagesPanel />, layers: <LayersPanel actions={actions} />, parts: <PartsPanel actions={actions} />, theme: <ThemePanel />, menus: <MenusPanel />, site: <SitePanel />, files: <FilesPanel />, css: can.build ? <CssPanel /> : null,
        problems: <ProblemsPanel problems={problems} unsaved={dirty} />, comments: <CommentsPanel />,
    };
    return (
        <div className={FILL}>
            <TopBar save={save.state} stops={stops} onDecide={() => setLater(null)} onRetry={() => void save.saveNow()} onOpen={setOpened} />
            {narrow ? <p className="border-b bg-muted px-3 py-1.5 text-sm">The builder needs a wider screen. Make this window wider to go on.</p> : null}
            {readOnly ? <p className="border-b bg-muted px-3 py-1.5 text-sm">You can look at everything here and leave comments. Changing it needs the right to build portals.</p> : null}
            <div className={cn("flex min-h-0 flex-1", narrow && "invisible")}>
                {ui.middle === "canvas" ? <>
                    <nav aria-label="Builder panels" className="flex w-[72px] shrink-0 flex-col gap-0.5 overflow-y-auto border-r bg-card p-1">
                        {RAIL.filter((entry) => !entry.build || can.build).map((entry) => {
                            const count = entry.key === "problems" ? stops : entry.key === "comments" ? open : 0, on = ui.panel === entry.key;
                            return <button key={entry.key} type="button" aria-pressed={on} onClick={() => setUi({ panel: on ? null : entry.key })} className={cn("relative flex h-11 w-full shrink-0 flex-col items-center justify-center gap-0.5 rounded-md text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&_svg]:size-4", on && "bg-selected font-medium text-foreground")}>{entry.icon}<span className="max-w-full truncate">{entry.label}</span>{count ? <span className={cn("absolute right-1 top-0.5 min-w-4 rounded-full px-1 text-center text-xs leading-4", entry.key === "problems" ? "bg-destructive text-destructive-foreground" : "bg-primary text-primary-foreground")}>{count > 99 ? "99+" : count}</span> : null}</button>;
                        })}
                    </nav>
                    {ui.panel ? <section aria-label={RAIL.find((entry) => entry.key === ui.panel)?.label} data-builder-layers={ui.panel === "layers" ? "" : undefined} className="w-[272px] shrink-0 overflow-y-auto border-r bg-card">{panels[ui.panel]}</section> : null}
                    <div className="flex min-w-0 flex-1 flex-col">
                        {partOpen ? <PartBar /> : null}
                        <Canvas actions={actions} />
                    </div>
                </> : ui.middle === "forms" ? <FormsMiddle /> : <TranslationsMiddle />}
                {ui.middle === "translations" ? null : <aside aria-label="Settings of what is chosen" data-builder-inspector="" className="w-[300px] shrink-0 overflow-y-auto border-l bg-card">{ui.middle === "forms" ? <FormInspector /> : <Inspector />}</aside>}
            </div>
            {save.conflict && later !== save.conflict ? <ConflictWindow conflict={save.conflict} busy={settling} message={save.state.kind === "failed" ? save.state.message : undefined} onSettle={settle} onLater={() => setLater(save.conflict)} /> : null}
            {opened?.kind === "publish" ? <PublishWindow to={opened.to} current={opened.to === "LIVE" ? live : staging} saveNow={save.saveNow} onClose={() => setOpened(null)} onPublished={(to, version) => (to === "LIVE" ? setLive : setStaging)(version)} /> : null}
            {opened?.kind === "link" ? <LinkWindow portalId={portalId} kind={opened.link} onClose={() => { setOpened(null); if (opened.link === "UPLOAD") portalApi.get(portalId).then((now) => setAssets(() => now.assets)).catch(() => undefined); }} /> : null}
        </div>
    );
}

function PartBar() {
    const { store } = useBuilderBase(), name = useBuilder((state) => state.document.parts.find((part) => part.id === state.place.partId)?.name ?? "");
    return <div className="flex items-center justify-between gap-3 border-b bg-primary/8 px-3 py-1.5 text-sm"><span className="min-w-0">Shared part <strong className="font-medium">{name}</strong>: a change here shows everywhere it is used.</span><Button type="button" variant="outline" size="xs" onClick={() => { const { cameFrom, document } = store.get(); store.dispatch({ type: "open", place: cameFrom ? { pageId: cameFrom } : firstPlace(document) }); }}>Back to the page</Button></div>;
}

function SaveWords({ state, onDecide, onRetry }: { state: SaveState; onDecide: () => void; onRetry: () => void }) {
    const { setUi, readOnly } = useBuilderBase();
    if (readOnly) return <span className="text-xs text-muted-foreground">Only looking</span>;
    const words = { saved: state.at ? `Saved ${formatWorkspaceRelativeTime(state.at)}` : "Saved", waiting: "Not saved yet", saving: "Saving…", failed: "Not saved", invalid: "Not saved: something has to be put right", conflict: "Not saved: somebody else changed it" }[state.kind];
    const action = state.kind === "failed" ? { label: "Try again", run: onRetry } : state.kind === "invalid" ? { label: "Show", run: () => setUi({ middle: "canvas", panel: "problems" }) } : state.kind === "conflict" ? { label: "Decide", run: onDecide } : null;
    return <span role="status" title={state.message} className={cn("flex min-w-0 items-center gap-1 text-xs", action ? "text-destructive" : "text-muted-foreground")}><span className="truncate">{words}</span>{action ? <button type="button" className="shrink-0 underline underline-offset-2" onClick={action.run}>{action.label}</button> : null}</span>;
}

const ZOOMS = [0.5, 0.75, 1, 1.25];
function TopBar({ save, stops, onDecide, onRetry, onOpen }: { save: SaveState; stops: number; onDecide: () => void; onRetry: () => void; onOpen: (opened: Opened) => void }) {
    const { store, setUi, portalId, portalName, can, readOnly } = useBuilderBase(), ui = useBuilderUi();
    const canUndo = useBuilder((state) => state.past.length > 0), canRedo = useBuilder((state) => state.future.length > 0), languages = useBuilder((state) => state.document.languages);
    return (
        <header className="flex h-12 shrink-0 items-center gap-2 border-b bg-card px-2">
            <IconButton asChild label="Back to the portal" tooltipSide="bottom"><Link href={`/dashboard/portals/${portalId}`}><ArrowLeft /></Link></IconButton>
            <div className="min-w-0 max-w-52 flex-1"><h1 className="truncate text-sm font-semibold leading-tight" title={portalName}>{portalName}</h1><SaveWords state={save} onDecide={onDecide} onRetry={onRetry} /></div>
            <Segmented label="What to work on" value={ui.middle} onChange={(middle) => setUi({ middle })} options={[{ value: "canvas", label: "Pages" }, { value: "forms", label: "Forms" }, { value: "translations", label: "Translations" }]} />
            {readOnly ? null : <div className="flex"><IconButton label="Undo" tooltipSide="bottom" disabled={!canUndo} onClick={() => store.dispatch({ type: "undo" })}><Undo2 /></IconButton><IconButton label="Do it again" tooltipSide="bottom" disabled={!canRedo} onClick={() => store.dispatch({ type: "redo" })}><Redo2 /></IconButton></div>}
            {ui.middle === "canvas" ? <>
                <Segmented label="Screen size" value={ui.screen} onChange={(screen) => setUi({ screen })} options={[{ value: "base", label: "", icon: <Monitor className="size-4" />, ariaLabel: "Laptop" }, { value: "tablet", label: "", icon: <Tablet className="size-4" />, ariaLabel: "Tablet" }, { value: "phone", label: "", icon: <Smartphone className="size-4" />, ariaLabel: "Phone" }]} />
                <DropdownMenu>
                    <DropdownMenuTrigger asChild><Button type="button" variant="outline" size="sm"><Eye /><span className="max-xl:sr-only">View</span></Button></DropdownMenuTrigger>
                    <DropdownMenuContent align="start" className="w-56">
                        <DropdownMenuLabel>Size on this screen</DropdownMenuLabel>
                        <DropdownMenuRadioGroup value={String(ui.zoom)} onValueChange={(value) => setUi({ zoom: value === "fit" ? "fit" : Number(value) })}><DropdownMenuRadioItem value="fit">Fits</DropdownMenuRadioItem>{ZOOMS.map((zoom) => <DropdownMenuRadioItem key={zoom} value={String(zoom)}>{zoom * 100}%</DropdownMenuRadioItem>)}</DropdownMenuRadioGroup>
                        <DropdownMenuSeparator />
                        <DropdownMenuCheckboxItem checked={ui.signedIn} onCheckedChange={(on) => setUi({ signedIn: on === true })}>As somebody signed in</DropdownMenuCheckboxItem>
                        {languages.others.length ? <><DropdownMenuSeparator /><DropdownMenuLabel>Language</DropdownMenuLabel><DropdownMenuRadioGroup value={ui.language ?? languages.main} onValueChange={(language) => setUi({ language: language === languages.main ? null : language })}>{[languages.main, ...languages.others].map((code) => <DropdownMenuRadioItem key={code} value={code}>{languageLabel(code)}</DropdownMenuRadioItem>)}</DropdownMenuRadioGroup></> : null}
                    </DropdownMenuContent>
                </DropdownMenu>
            </> : null}
            <div className="ml-auto flex shrink-0 items-center gap-2">
                {stops ? <Button type="button" variant="ghost" size="sm" className="text-destructive max-xl:hidden" onClick={() => setUi({ middle: "canvas", panel: "problems" })}>{stops} to put right</Button> : null}
                {can.build ? <>
                    <DropdownMenu>
                        <DropdownMenuTrigger asChild><IconButton label="Links" tooltipSide="bottom" variant="outline"><MoreHorizontal /></IconButton></DropdownMenuTrigger>
                        <DropdownMenuContent align="end"><DropdownMenuItem onSelect={() => onOpen({ kind: "link", link: "PREVIEW" })}>Preview link</DropdownMenuItem><DropdownMenuItem onSelect={() => onOpen({ kind: "link", link: "UPLOAD" })}>Upload link</DropdownMenuItem></DropdownMenuContent>
                    </DropdownMenu>
                    <Button type="button" variant="outline" size="sm" onClick={() => onOpen({ kind: "publish", to: "STAGING" })}>Put on staging</Button>
                    <Button type="button" size="sm" onClick={() => onOpen({ kind: "publish", to: "LIVE" })}>Publish to live</Button>
                </> : null}
            </div>
        </header>
    );
}

/** The keyboard, as people know it from other design tools. Never while somebody types or a window is open. */
function useBuilderKeys(actions: NodeActions) {
    const { store, readOnly } = useBuilderBase(), { middle } = useBuilderUi(), dragging = useIsDragging();
    useEffect(() => {
        const off = (event: Event) => event.defaultPrevented || dragging || isTypingContext(event.target) || isBehindWindow(event);
        /** Arrows and Delete belong to the page and its layers; in a panel they belong to what has the focus. */
        const onPage = (target: EventTarget | null) => target === window.document.body || (target instanceof Element && !!target.closest("[data-builder-canvas], [data-builder-layers]"));
        const keys = (event: KeyboardEvent) => {
            if (off(event)) return;
            const command = event.metaKey || event.ctrlKey, key = event.key.toLowerCase(), { selectedId, document, place } = store.get();
            const take = (run: () => void) => { event.preventDefault(); run(); };
            if (command && !event.altKey && (key === "z" || key === "y")) return take(() => { if (!readOnly) store.dispatch({ type: key === "y" || event.shiftKey ? "redo" : "undo" }); });
            if (middle !== "canvas" || !onPage(event.target)) return;
            if (command && key === "d" && selectedId) return take(() => actions.duplicate(selectedId));
            if (command || event.shiftKey) return;
            if ((event.key === "Delete" || event.key === "Backspace") && selectedId) return take(() => actions.remove(selectedId));
            if (event.key === "Escape" && selectedId) return take(() => store.dispatch({ type: "select", id: findNode(document, selectedId)?.parent?.id ?? null }));
            if (event.key !== "ArrowUp" && event.key !== "ArrowDown" && event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            if (event.altKey) { if (selectedId && (event.key === "ArrowUp" || event.key === "ArrowDown")) take(() => actions.move(selectedId, event.key === "ArrowUp" ? -1 : 1)); return; }
            const next = neighbour(document, place, selectedId, event.key);
            if (next) take(() => store.dispatch({ type: "select", id: next }));
        };
        const mayCopy = (event: ClipboardEvent) => middle === "canvas" && !off(event) && !window.getSelection()?.toString();
        const copy = (event: ClipboardEvent) => {
            const { selectedId } = store.get();
            if (!selectedId || !mayCopy(event)) return;
            const text = actions.copyText(selectedId);
            if (!text) return;
            event.clipboardData?.setData("text/plain", text); event.preventDefault();
            if (event.type === "cut" && !readOnly) actions.remove(selectedId);
        };
        const paste = (event: ClipboardEvent) => { if (middle !== "canvas" || off(event)) return; const text = event.clipboardData?.getData("text/plain"); if (text && actions.paste(text)) event.preventDefault(); };
        const doc = window.document;
        doc.addEventListener("keydown", keys); doc.addEventListener("copy", copy); doc.addEventListener("cut", copy); doc.addEventListener("paste", paste);
        return () => { doc.removeEventListener("keydown", keys); doc.removeEventListener("copy", copy); doc.removeEventListener("cut", copy); doc.removeEventListener("paste", paste); };
    }, [store, actions, readOnly, middle, dragging]);
}
