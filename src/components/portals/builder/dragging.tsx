"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { DndContext, DragOverlay, PointerSensor, useDraggable, useSensor, useSensors, type DragStartEvent } from "@dnd-kit/core";
import { blockDefinition, makeNode, type PortalNode } from "@/lib/portals/blocks";
import { copyNodes, findNode, type Place } from "@/lib/portals/edit";
import { useBuilderBase, usePlaced } from "./builder-context";
import { clipped, dropAt, layerSpot, placeOf, scrollStep, startAxis, type Box, type DropLine, type DropTarget } from "./drop";
import { insertAt, moveTo, nodeLabel, refusal } from "./placing";

// Dragging: from the list of blocks, the shared parts and templates, from the layers and on the canvas itself, all in
// one. dnd-kit starts and ends the drag; where it lands is worked out here from what is under the pointer (drop.ts).

/** What is being dragged: a block that is there, or the makings of a new one. */
export type Dragged = { nodeId: string } | { make: () => PortalNode; label: string };
type Active = { node: PortalNode; label: string; nodeId: string | null };
const DraggingContext = createContext(false);
export const useIsDragging = () => useContext(DraggingContext);

const boxOf = (element: Element): Box => { const { left, top, width, height } = element.getBoundingClientRect(); return { left, top, width, height }; };
const CANVAS = "[data-builder-canvas]", LAYERS = "[data-builder-layers]";

export function BuilderDragging({ children }: { children: ReactNode }) {
    const { store, readOnly } = useBuilderBase(), keep = usePlaced();
    const [active, setActive] = useState<Active | null>(null), [line, setLine] = useState<DropLine | null>(null);
    const place = useRef<Place | null>(null), pointer = useRef({ x: 0, y: 0 });
    const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

    const start = (event: DragStartEvent) => {
        const data = event.active.data.current as { drag?: (target: Element | null) => Dragged | null } | undefined;
        const from = event.activatorEvent as PointerEvent, dragged = data?.drag?.(from.target instanceof Element ? from.target : null) ?? null;
        if (!dragged || readOnly) return;
        pointer.current = { x: from.clientX, y: from.clientY };
        const { document } = store.get();
        if ("nodeId" in dragged) {
            const found = findNode(document, dragged.nodeId);
            if (!found || (found.partId && !found.parent)) return;
            store.dispatch({ type: "select", id: dragged.nodeId });
            setActive({ node: found.node, label: nodeLabel(found.node, document), nodeId: dragged.nodeId });
        } else setActive({ node: dragged.make(), label: dragged.label, nodeId: null });
    };
    const end = (cancelled: boolean) => {
        const to = place.current, dragged = active;
        setActive(null); setLine(null); place.current = null;
        if (cancelled || !to || !dragged) return;
        const { document } = store.get();
        keep(dragged.nodeId ? moveTo(document, dragged.nodeId, to) : insertAt(document, dragged.node, to));
    };

    useEffect(() => {
        if (!active) return;
        const inside = new Set<string>();
        const gather = (node: PortalNode) => { inside.add(node.id); node.children?.forEach(gather); };
        if (active.nodeId) gather(active.node);
        const allowed = (to: Place) => !("parentId" in to && inside.has(to.parentId)) && !refusal(store.get().document, active.node, to);

        const onCanvas = (canvas: Element, under: Element): { place: Place | null; line: DropLine } | null => {
            const state = store.get(), chain: DropTarget[] = [], element = under.closest("[data-node]");
            const childBoxes = (nodes: PortalNode[]) => nodes.flatMap((child) => { const own = canvas.querySelector(`[data-node="${child.id}"]`), box = own ? boxOf(own) : null; return box && box.width && box.height ? [{ id: child.id, box }] : []; });
            // Children that aren't drawn (hidden here, or behind another tab) don't count for the gap, but do for the place.
            const real = (nodes: PortalNode[], seen: Array<{ id: string }>, index: number) => index >= seen.length ? (seen.length ? nodes.findIndex((node) => node.id === seen.at(-1)!.id) + 1 : nodes.length) : nodes.findIndex((node) => node.id === seen[index].id);
            const lists = new Map<string | null, PortalNode[]>();
            for (let at = element; at && canvas.contains(at); at = at.parentElement?.closest("[data-node]") ?? null) {
                const id = at.getAttribute("data-node")!, found = findNode(state.document, id);
                if (!found) continue;
                const nodes = found.node.children ?? [];
                lists.set(id, nodes);
                chain.push({ id, box: boxOf(at), axis: startAxis(found.node.type), children: childBoxes(nodes), takes: !!blockDefinition(found.node.type)?.children && allowed({ parentId: id, index: 0 }) });
            }
            const pageId = state.place.pageId ?? null, page = pageId ? state.document.pages.find((entry) => entry.id === pageId) : null, main = canvas.querySelector(".p-main");
            if (page && main) { lists.set(null, page.sections); chain.push({ id: null, box: boxOf(main), axis: "y", children: childBoxes(page.sections), takes: allowed({ pageId: page.id, index: 0 }) }); }
            const drop = dropAt(pointer.current, chain);
            if (!drop) return null;
            const target = chain.find((entry) => entry.id === drop.parentId)!;
            return { place: placeOf({ ...drop, index: real(lists.get(drop.parentId)!, target.children, drop.index) }, pageId), line: drop.line };
        };
        const onLayers = (under: Element): { place: Place | null; line: DropLine } | null => {
            const row = under.closest("[data-layer]"), id = row?.getAttribute("data-layer"), found = id ? findNode(store.get().document, id) : null;
            if (!row || !found) return null;
            const box = boxOf(row), into: Place = { parentId: found.node.id, index: found.node.children?.length ?? 0 };
            const spot = layerSpot(pointer.current, box, !!blockDefinition(found.node.type)?.children && allowed(into));
            if (spot === "inside") return { place: into, line: { ...box, inside: true } };
            const index = found.index + (spot === "after" ? 1 : 0), beside: Place | null = found.parent ? { parentId: found.parent.id, index } : found.pageId ? { pageId: found.pageId, index } : null;
            return beside && allowed(beside) ? { place: beside, line: { left: box.left, top: spot === "after" ? box.top + box.height - 1 : box.top - 1, width: box.width, height: 2 } } : null;
        };
        const look = () => {
            const { x, y } = pointer.current, under = window.document.elementFromPoint(x, y);
            const canvas = under?.closest(CANVAS) ?? null, layers = under?.closest(LAYERS) ?? null, area = canvas ?? layers;
            if (area) area.scrollTop += scrollStep(y, boxOf(area));
            const found = under ? canvas ? onCanvas(canvas, under) : layers ? onLayers(under) : null : null;
            place.current = found?.place ?? null;
            const next = found?.place && area ? clipped(found.line, boxOf(area)) : null;
            setLine((now) => now && next && now.left === next.left && now.top === next.top && now.width === next.width && now.height === next.height && now.inside === next.inside ? now : next);
        };
        const move = (event: PointerEvent) => { pointer.current = { x: event.clientX, y: event.clientY }; };
        let frame = 0;
        const loop = () => { look(); frame = requestAnimationFrame(loop); };
        window.addEventListener("pointermove", move);
        frame = requestAnimationFrame(loop);
        return () => { window.removeEventListener("pointermove", move); cancelAnimationFrame(frame); };
    }, [active, store]);

    return (
        <DndContext sensors={sensors} autoScroll={false} onDragStart={start} onDragEnd={() => end(false)} onDragCancel={() => end(true)}>
            <DraggingContext.Provider value={!!active}>{children}</DraggingContext.Provider>
            <DragOverlay dropAnimation={null} style={{ pointerEvents: "none", width: "auto", height: "auto" }}>
                {active ? <div className="pointer-events-none w-fit max-w-56 truncate rounded-md border border-primary bg-card px-2.5 py-1.5 text-xs font-medium shadow-menu">{active.label}</div> : null}
            </DragOverlay>
            {line ? <div aria-hidden className={line.inside ? "pointer-events-none fixed z-40 rounded-md border-2 border-primary bg-primary/10" : "pointer-events-none fixed z-40 rounded-full bg-primary"} style={{ left: line.left, top: line.top, width: line.width, height: line.height }} /> : null}
        </DndContext>
    );
}

/** Makes something draggable. `drag` says what, at the moment it starts. */
export function useBuilderDraggable(id: string, drag: (target: Element | null) => Dragged | null) {
    const { readOnly } = useBuilderBase(), latest = useRef(drag);
    useEffect(() => { latest.current = drag; });
    const ask = useCallback((target: Element | null) => latest.current(target), []);
    const { setNodeRef, listeners, isDragging } = useDraggable({ id, disabled: readOnly, data: useMemo(() => ({ drag: ask }), [ask]) });
    return { ref: setNodeRef, listeners, isDragging };
}
export const fresh = (type: string) => () => makeNode(type);
export const freshPart = (partId: string) => () => makeNode({ type: "part", props: { partId } });
export const freshCopy = (node: PortalNode) => () => copyNodes([node]).nodes[0];
