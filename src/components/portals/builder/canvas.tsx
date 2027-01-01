"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { ArrowDown, ArrowUp, Bookmark, Component, CopyPlus, GripVertical, CornerLeftUp, MessageSquare, Pencil, Trash2 } from "lucide-react";
import { PortalSiteProvider } from "@/components/portal-site/context";
import { PortalPageView } from "@/components/portal-site/page-view";
import { Button } from "@/components/ui/button";
import type { PortalNode } from "@/lib/portals/blocks";
import type { PortalDocument } from "@/lib/portals/document";
import { findNode } from "@/lib/portals/edit";
import { packOf } from "@/lib/portals/packs";
import { getDisplaySettings } from "@/lib/date-format";
import type { SiteAccount, SitePage } from "@/lib/portals/site-types";
import { cn } from "@/lib/utils";
import { useBuilder, useBuilderBase, useBuilderExtras, useBuilderUi } from "./builder-context";
import { useBuilderDraggable, useIsDragging } from "./dragging";
import { issuesByNode } from "./issues";
import { SCREENS } from "./look";
import { nodeLabel } from "./placing";
import { stableDocument, trailOf } from "./store";
import type { NodeActions } from "./use-actions";

// The page itself, drawn by the portal's own renderer, with the builder's marks laid over it.

const SAMPLE: SiteAccount = { id: "sample", name: "Sample person", email: "sample@example.com", phone: null, emailVerified: true, phoneVerified: false, kind: "PERSON", locale: null };
type Mark = { left: number; top: number; width: number; height: number };

export function Canvas({ actions }: { actions: NodeActions }) {
    const { store, setUi, portalId, packKey, settings, assetBase } = useBuilderBase(), ui = useBuilderUi(), { issues } = useBuilderExtras(), dragging = useIsDragging();
    const document = useBuilder((state) => state.document), place = useBuilder((state) => state.place), selectedId = useBuilder((state) => state.selectedId);
    const scroller = useRef<HTMLDivElement>(null), wrap = useRef<HTMLDivElement>(null), frame = useRef<HTMLDivElement>(null);
    const [room, setRoom] = useState(0), [height, setHeight] = useState(0), [hovered, setHovered] = useState<string | null>(null), [marks, setMarks] = useState<{ selected: Mark | null; hovered: Mark | null }>({ selected: null, hovered: null });
    const width = SCREENS.find((screen) => screen.key === ui.screen)!.width;
    const scale = ui.zoom === "fit" ? Math.min(1, Math.max(0.25, (room - 32) / width)) : ui.zoom;

    // Theme, menus and forms come from an older document while only blocks change (store.ts).
    const [stable, setStable] = useState<PortalDocument>(document), settled = stableDocument(stable, document);
    if (settled !== stable) setStable(settled);
    const page = document.pages.find((entry) => entry.id === (place.pageId ?? "")) ?? document.pages[0], signedIn = ui.signedIn || page.kind === "SIGNED_IN";
    const sitePage = useMemo<SitePage>(() => ({
        mode: "builder", portalId, timeZone: getDisplaySettings().timezone, pack: { key: packKey, words: packOf(packKey).words }, document: settled, pageId: page.id, param: null, language: ui.language ?? settled.languages.main, account: signedIn ? SAMPLE : null,
        signIn: { mode: settings.signIn.mode, phoneChannel: settings.signIn.phoneChannel, consentText: settings.privacy.consentText, marketingText: settings.privacy.marketingText ?? null, guardianAge: settings.privacy.guardianAge, guardianText: settings.privacy.guardianText },
        uploads: { open: true, maxMb: settings.uploads.maxMb }, questions: settings.questions.mode !== "OFF", partner: { mode: "OFF" },
    }), [portalId, packKey, settled, page.id, ui.language, signedIn, settings]);
    const openIds = useMemo(() => trailOf(document, selectedId), [document, selectedId]);
    const builder = useMemo(() => ({ document, openIds, partId: place.partId ?? null }), [document, openIds, place.partId]);

    const measure = useCallback(() => {
        const base = wrap.current?.getBoundingClientRect();
        const markOf = (id: string | null): Mark | null => {
            const element = id && base ? id.startsWith("frame:") ? frame.current?.querySelector(`[data-frame="${id.slice(6)}"] > *`) : frame.current?.querySelector(`[data-node="${id}"]`) : null;
            if (!element || !base) return null;
            const box = element.getBoundingClientRect();
            return box.width || box.height ? { left: box.left - base.left, top: box.top - base.top, width: box.width, height: box.height } : null;
        };
        const next = { selected: markOf(selectedId), hovered: hovered === selectedId ? null : markOf(hovered) };
        setMarks((now) => JSON.stringify(now) === JSON.stringify(next) ? now : next);
    }, [selectedId, hovered]);
    useLayoutEffect(measure, [measure, document, scale, ui.screen, height]);
    useEffect(() => {
        const observer = new ResizeObserver(() => { setRoom(scroller.current?.clientWidth ?? 0); setHeight(frame.current?.offsetHeight ?? 0); measure(); });
        if (scroller.current) observer.observe(scroller.current);
        if (frame.current) observer.observe(frame.current);
        return () => observer.disconnect();
    }, [measure]);
    // A block chosen in the layers comes into view.
    useEffect(() => {
        const area = scroller.current, element = selectedId ? frame.current?.querySelector(`[data-node="${selectedId}"]`) : null;
        if (!area || !element) return;
        const box = element.getBoundingClientRect(), view = area.getBoundingClientRect();
        if (box.bottom < view.top + 40 || box.top > view.bottom - 40) area.scrollTo({ top: area.scrollTop + box.top - view.top - 80, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    }, [selectedId, place]);

    /** What is under the pointer: a block, or the header or footer that every page shares. */
    const thingAt = (target: EventTarget | null) => { const element = target instanceof Element ? target : null, own = element?.closest("[data-node]"); return own?.getAttribute("data-node") ?? (element?.closest("[data-frame]") ? `frame:${element.closest("[data-frame]")!.getAttribute("data-frame")}` : null); };
    const press = (event: MouseEvent) => {
        // Nothing on the page does anything here: links, buttons and boxes only choose their block.
        event.preventDefault(); event.stopPropagation();
        const thing = thingAt(event.target), empty = event.target instanceof Element ? event.target.closest("[data-empty]")?.getAttribute("data-empty") : null;
        store.dispatch({ type: "select", id: empty ?? (thing?.startsWith("frame:") ? null : thing) });
        if (thing?.startsWith("frame:")) setHovered(thing);
    };
    const drag = useBuilderDraggable("canvas", (target) => {
        const id = target?.closest("[data-node]")?.getAttribute("data-node"), state = store.get();
        if (!id) return null;
        // The chosen block moves, also when something inside it is held; else the one under the pointer.
        return { nodeId: state.selectedId && trailOf(state.document, id).has(state.selectedId) ? state.selectedId : id };
    });
    const { ref: dragRef } = drag;
    const setFrame = useCallback((element: HTMLDivElement | null) => { frame.current = element; dragRef(element); }, [dragRef]);

    const selected = selectedId ? findNode(document, selectedId) : null, hoveredNode = hovered && !hovered.startsWith("frame:") ? findNode(document, hovered)?.node ?? null : null;
    const wrongs = useMemo(() => issuesByNode(document, issues), [document, issues]);
    const openFrame = (which: string) => { const partId = which === "header" ? document.headerPartId : document.footerPartId; if (partId) { store.dispatch({ type: "open", place: { partId } }); setHovered(null); } };
    return (
        <div ref={scroller} data-builder-canvas="" className="relative min-h-0 flex-1 overflow-auto bg-muted p-4" onPointerLeave={() => setHovered((now) => now?.startsWith("frame:") ? now : null)} onClick={(event) => { if (event.target === event.currentTarget) store.dispatch({ type: "select", id: null }); }}>
            <div ref={wrap} className="relative mx-auto" style={{ width: width * scale, height: height * scale }}>
                <div
                    ref={setFrame} {...drag.listeners} data-canvas-page="" role="group" aria-label="The page" tabIndex={-1}
                    className="absolute left-0 top-0 min-h-64 overflow-hidden border bg-card shadow-sm outline-none select-none"
                    style={{ width, transform: `scale(${scale})`, transformOrigin: "0 0" }}
                    onMouseDownCapture={(event) => { event.preventDefault(); frame.current?.focus({ preventScroll: true }); }}
                    onClickCapture={press} onSubmitCapture={(event) => event.preventDefault()} onDragStart={(event) => event.preventDefault()}
                    onDoubleClickCapture={(event) => { event.preventDefault(); const thing = thingAt(event.target); if (thing?.startsWith("frame:")) openFrame(thing.slice(6)); else window.document.querySelector<HTMLElement>("[data-builder-inspector] :is(input:not([type=hidden]), textarea, [contenteditable=true])")?.focus(); }}
                    onPointerMove={(event) => setHovered(dragging ? null : thingAt(event.target))}
                >
                    <PortalSiteProvider page={sitePage} base="" assetBase={assetBase}><PortalPageView builder={builder} /></PortalSiteProvider>
                </div>
                {marks.hovered && !dragging ? <div aria-hidden className="pointer-events-none absolute z-10 border border-dashed border-primary" style={marks.hovered}>{hoveredNode ? <span className="absolute left-0 top-0 max-w-full truncate bg-primary px-1 text-[11px] leading-4 text-primary-foreground">{nodeLabel(hoveredNode, document)}</span> : null}</div> : null}
                {marks.hovered && hovered?.startsWith("frame:") && !dragging ? (
                    <div className="absolute z-20" style={{ left: marks.hovered.left + 8, top: marks.hovered.top + 8 }}><Button type="button" size="xs" onClick={() => openFrame(hovered.slice(6))}><Pencil />Change the {hovered === "frame:header" ? "top" : "bottom"} of every page</Button></div>
                ) : null}
                {marks.selected && selected ? <>
                    <div aria-hidden className={cn("pointer-events-none absolute z-10 border-2", wrongs.has(selected.node.id) ? "border-destructive" : "border-primary", dragging && "opacity-40")} style={marks.selected} />
                    {dragging ? null : <SelectionBar node={selected.node} parent={selected.parent} root={!!selected.partId && !selected.parent} mark={marks.selected} room={width * scale} actions={actions} onComments={() => setUi({ panel: "comments" })} wrong={wrongs.get(selected.node.id)?.[0]} />}
                </> : null}
            </div>
        </div>
    );
}

/** About how wide the bar gets; near the right edge it ends where its block ends. */
const BAR_WIDTH = 320;
/** The small bar of the chosen block. Over the block when there is room, else at its top edge. */
function SelectionBar({ node, parent, root, mark, room, actions, onComments, wrong }: { node: PortalNode; parent: PortalNode | null; root: boolean; mark: Mark; room: number; actions: NodeActions; onComments: () => void; wrong?: string }) {
    const { store, readOnly, can } = useBuilderBase(), document = useBuilder((state) => state.document);
    const above = mark.top >= 34, name = nodeLabel(node, document);
    // The bar can lie over the block before it, so the bar itself is a handle too.
    const handle = useBuilderDraggable("bar", () => root ? null : { nodeId: node.id });
    const tool = (label: string, icon: React.ReactNode, onClick: () => void, off = false) => <button key={label} type="button" title={label} aria-label={`${label}: ${name}`} disabled={off} onClick={onClick} className="flex size-7 items-center justify-center hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-40 [&_svg]:size-3.5">{icon}</button>;
    return (
        <div role="toolbar" aria-label={`${name}: what you can do`} className="absolute z-20 flex w-max max-w-[420px] flex-wrap items-center rounded-md border bg-card text-card-foreground shadow-menu" style={{ ...(mark.left + BAR_WIDTH > room && mark.left > room / 3 ? { right: Math.max(0, room - mark.left - mark.width) } : { left: Math.max(0, mark.left) }), top: above ? mark.top - 34 : mark.top + 4 }}>
            <span ref={handle.ref} {...handle.listeners} title={root || readOnly ? undefined : "Drag to move it"} className={cn("flex h-7 max-w-36 touch-none select-none items-center gap-1 pl-1.5 pr-2 text-xs font-medium", !root && !readOnly && "cursor-grab")}>{root || readOnly ? null : <GripVertical className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />}<span className="truncate">{name}</span></span>
            {parent ? tool("Choose what it is in", <CornerLeftUp />, () => store.dispatch({ type: "select", id: parent.id })) : null}
            {node.type === "part" && node.props.partId ? tool("Change the shared part", <Pencil />, () => store.dispatch({ type: "open", place: { partId: String(node.props.partId) } })) : null}
            {readOnly ? null : <>
                {root ? null : <>{tool("Move up", <ArrowUp />, () => actions.move(node.id, -1))}{tool("Move down", <ArrowDown />, () => actions.move(node.id, 1))}{tool("Make a copy", <CopyPlus />, () => actions.duplicate(node.id))}{node.type === "part" || node.type === "panel" ? null : tool("Use in several places (shared part)", <Component />, () => actions.share(node.id))}</>}
                {can.build && node.type !== "part" && node.type !== "panel" ? tool("Save as a template", <Bookmark />, () => actions.saveTemplate(node.id)) : null}
                {tool("Comment", <MessageSquare />, onComments)}
                {root ? null : tool("Delete", <Trash2 />, () => actions.remove(node.id))}
            </>}
            {wrong ? <p className="basis-full border-t px-2 py-1 text-xs text-destructive">{wrong}</p> : null}
        </div>
    );
}
