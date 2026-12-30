import type { Place } from "@/lib/portals/edit";

// Where a dragged block lands. Pure geometry: the canvas and the list of layers measure, this decides.

export type Box = { left: number; top: number; width: number; height: number };
export type Point = { x: number; y: number };
export type Axis = "x" | "y";
export type DropLine = Box & { inside?: boolean };
export type DropTarget = {
    /** null: the page itself. */
    id: string | null; box: Box; children: Array<{ id: string; box: Box }>;
    /** How blocks stand in it when there are too few to see it. */
    axis: Axis;
    /** Whether the dragged block may go in here. */
    takes: boolean;
};
export type Drop = { parentId: string | null; index: number; line: DropLine };

const right = (box: Box) => box.left + box.width, bottom = (box: Box) => box.top + box.height;
export const holds = (box: Box, point: Point) => point.x >= box.left && point.x <= right(box) && point.y >= box.top && point.y <= bottom(box);

/** Side by side when two neighbours share a line, else under each other. */
export function axisOf(boxes: Box[], fallback: Axis): Axis {
    for (let at = 1; at < boxes.length; at += 1) {
        const [before, next] = [boxes[at - 1], boxes[at]];
        const shared = Math.min(bottom(before), bottom(next)) - Math.max(before.top, next.top);
        if (shared > Math.min(before.height, next.height) / 2 && Math.abs(next.left - before.left) > 1) return "x";
        if (next.top >= bottom(before) - 1) return "y";
    }
    return fallback;
}
const distance = (box: Box, point: Point) => {
    const x = Math.max(box.left - point.x, 0, point.x - right(box)), y = Math.max(box.top - point.y, 0, point.y - bottom(box));
    return x * x + y * y;
};
const LINE = 3;

/** The gap between two children that is nearest to the pointer, and the line that shows it. */
export function gapAt(point: Point, target: Pick<DropTarget, "box" | "children" | "axis">): { index: number; line: DropLine } {
    const { children, box } = target;
    if (!children.length) return { index: 0, line: { left: box.left + 4, top: box.top + 4, width: Math.max(0, box.width - 8), height: Math.max(0, box.height - 8), inside: true } };
    const axis = axisOf(children.map((child) => child.box), target.axis);
    let nearest = 0;
    children.forEach((child, at) => { if (distance(child.box, point) < distance(children[nearest].box, point)) nearest = at; });
    const at = children[nearest].box;
    if (axis === "x") {
        const after = point.x > at.left + at.width / 2, next = children[nearest + (after ? 1 : -1)]?.box;
        // Half way to the neighbour on the same line; at an end just beside the block.
        const beside = next && Math.min(bottom(next), bottom(at)) > Math.max(next.top, at.top) ? (after ? (right(at) + next.left) / 2 : (right(next) + at.left) / 2) : after ? right(at) + LINE : at.left - LINE;
        return { index: nearest + (after ? 1 : 0), line: { left: beside - LINE / 2, top: at.top, width: LINE, height: at.height } };
    }
    const after = point.y > at.top + at.height / 2, next = children[nearest + (after ? 1 : -1)]?.box;
    const between = next ? (after ? (bottom(at) + next.top) / 2 : (bottom(next) + at.top) / 2) : after ? bottom(at) : at.top;
    return { index: nearest + (after ? 1 : 0), line: { left: at.left, top: between - LINE / 2, width: at.width, height: LINE } };
}

/**
 * `chain`: what is under the pointer, the innermost first and the page last. Near the edge of a box the block goes
 * beside it, not into it; a box that can't hold it is passed over.
 */
export function dropAt(point: Point, chain: DropTarget[]): Drop | null {
    for (const [at, target] of chain.entries()) {
        if (!target.takes) continue;
        const holder = chain.slice(at + 1).find((entry) => entry.takes);
        if (holder && target.id !== null && nearEdge(point, target, holder)) continue;
        return { parentId: target.id, ...gapAt(point, target) };
    }
    return null;
}
/** The outer rim of a box, along the way its neighbours stand: at most 10 px, less for a small one. */
function nearEdge(point: Point, target: DropTarget, holder: DropTarget): boolean {
    const axis = axisOf(holder.children.map((child) => child.box), holder.axis), { box } = target;
    const size = axis === "x" ? box.width : box.height, rim = Math.min(10, size / 5);
    const into = axis === "x" ? point.x - box.left : point.y - box.top;
    return into < rim || size - into < rim;
}

/** On a row of the list of layers: before it, after it, or into it. */
export function layerSpot(point: Point, box: Box, takes: boolean): "before" | "inside" | "after" {
    const share = (point.y - box.top) / Math.max(1, box.height);
    if (!takes) return share < 0.5 ? "before" : "after";
    return share < 0.3 ? "before" : share > 0.7 ? "after" : "inside";
}
/** The part of a line that is inside this box; null when none is. */
export function clipped(line: DropLine, box: Box): DropLine | null {
    const left = Math.max(line.left, box.left), top = Math.max(line.top, box.top), width = Math.min(right(line), right(box)) - left, height = Math.min(bottom(line), bottom(box)) - top;
    return width > 0 && height > 0 ? { ...line, left, top, width, height } : null;
}

export const placeOf = (drop: Drop, pageId: string | null): Place | null => drop.parentId !== null ? { parentId: drop.parentId, index: drop.index } : pageId ? { pageId, index: drop.index } : null;
export const startAxis = (type: string): Axis => type === "columns" || type === "grid" || type === "row" ? "x" : "y";
/** How far to scroll in one step while a block is held near the top or bottom. */
export function scrollStep(y: number, box: Box, zone = 56, most = 18): number {
    if (y < box.top + zone) return -Math.ceil(most * Math.min(1, (box.top + zone - y) / zone));
    if (y > bottom(box) - zone) return Math.ceil(most * Math.min(1, (y - bottom(box) + zone) / zone));
    return 0;
}
