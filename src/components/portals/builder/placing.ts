import { blockDefinition, makeNode, type BlockSeed, type PortalNode } from "@/lib/portals/blocks";
import { canPlace, findNode, insertNode, moveNode, removeNode, type Place } from "@/lib/portals/edit";
import { walkNodes, type PortalDocument } from "@/lib/portals/document";
import type { OpenPlace } from "./store";

// Where a block goes when it is added with a press or the keyboard instead of being dropped somewhere.

export type Placed = { document: PortalDocument; id: string } | { reason: string };

/** Bands that stand on the page by themselves; anything else gets a section around it there. */
const standsAlone = (document: PortalDocument, node: PortalNode): boolean =>
    node.type === "section" || node.type === "popup" || (node.type === "part" && document.parts.some((part) => part.id === node.props.partId && part.node.type === "section"));

/** Inside the selected block when it can hold this, else right after it, else after what holds it, and so on. */
export function placeFor(document: PortalDocument, node: PortalNode, open: OpenPlace, selectedId: string | null): Place | { reason: string } {
    const selected = selectedId ? findNode(document, selectedId) : null;
    let reason: string | null = null;
    if (selected) {
        const trail = [...selected.trail, selected.node];
        for (let at = trail.length - 1; at >= 0; at -= 1) {
            const inside: Place = { parentId: trail[at].id, index: at === trail.length - 1 ? trail[at].children?.length ?? 0 : (trail[at].children ?? []).findIndex((child) => child.id === trail[at + 1].id) + 1 };
            const refused = canPlace(document, node.type, inside);
            if (!refused) return inside;
            reason ??= refused;
        }
    }
    if (open.partId !== undefined) {
        const root = document.parts.find((part) => part.id === open.partId)?.node;
        const inside: Place | null = root ? { parentId: root.id, index: root.children?.length ?? 0 } : null;
        const refused = inside ? canPlace(document, node.type, inside) : "That part isn't there any more";
        return refused || !inside ? { reason: refused ?? "" } : inside;
    }
    const page = document.pages.find((entry) => entry.id === open.pageId);
    if (!page) return { reason: "That page isn't there any more" };
    const top = selected ? page.sections.findIndex((entry) => entry.id === (selected.trail[0] ?? selected.node).id) : -1;
    const place: Place = { pageId: page.id, index: top >= 0 ? top + 1 : page.sections.length };
    const refused = canPlace(document, node.type, place);
    return refused ? { reason: reason ?? refused } : place;
}

/** The shared part a place is in, if any. */
const partAt = (document: PortalDocument, place: Place) => "parentId" in place ? findNode(document, place.parentId)?.partId ?? null : null;
/** Whether a block shows this shared part, directly or through another one: it could never go inside it. */
function shows(document: PortalDocument, node: PortalNode, partId: string, depth = 0): boolean {
    let found = false;
    walkNodes([node], (entry) => { if (entry.type !== "part" || found || depth > 8) return; const part = document.parts.find((other) => other.id === entry.props.partId); found = entry.props.partId === partId || (!!part && shows(document, part.node, partId, depth + 1)); });
    return found;
}
/** Why a block can't go somewhere; null when it can. */
export function refusal(document: PortalDocument, node: PortalNode, place: Place): string | null {
    const refused = canPlace(document, node.type, place), inPart = partAt(document, place);
    return refused ?? (inPart && shows(document, node, inPart) ? "A shared part can't hold itself" : null);
}

/** Puts it there; on the page itself a block that needs one gets a section around it. */
export function insertAt(document: PortalDocument, node: PortalNode, place: Place): Placed {
    const refused = refusal(document, node, place);
    if (refused) return { reason: refused };
    if ("pageId" in place && !standsAlone(document, node)) return { document: insertNode(document, { ...makeNode({ type: "section", children: [] }), children: [node] }, place), id: node.id };
    return { document: insertNode(document, node, place), id: node.id };
}
export function addBlock(document: PortalDocument, what: string | BlockSeed | PortalNode, open: OpenPlace, selectedId: string | null): Placed {
    const node = typeof what !== "string" && "id" in what ? what as PortalNode : makeNode(what as string | BlockSeed);
    const place = placeFor(document, node, open, selectedId);
    return "reason" in place ? place : insertAt(document, node, place);
}

/** Moves a block to where it was dropped, with a section around it when it lands on the page itself. */
export function moveTo(document: PortalDocument, id: string, place: Place): Placed {
    const from = findNode(document, id);
    if (!from) return { reason: "That block isn't there any more" };
    if (from.partId && !from.parent) return { reason: "The outermost block of a shared part stays where it is" };
    if ("parentId" in place && (place.parentId === id || findNode(document, place.parentId)?.trail.some((node) => node.id === id))) return { reason: "A block can't go into itself" };
    const refused = refusal(document, from.node, place);
    if (refused) return { reason: refused };
    if ("pageId" in place && !standsAlone(document, from.node)) return insertAt(removeNode(document, id), from.node, place);
    return { document: moveNode(document, id, place), id };
}

/** One place up or down; past the first or last one it leaves its box, when that is allowed. */
export function stepNode(document: PortalDocument, id: string, step: -1 | 1): PortalDocument {
    const from = findNode(document, id);
    if (!from || (from.partId && !from.parent)) return document;
    const siblings = from.parent ? from.parent.children ?? [] : document.pages.find((page) => page.id === from.pageId)!.sections;
    const to = from.index + step;
    if (to >= 0 && to < siblings.length) return moveNode(document, id, from.parent ? { parentId: from.parent.id, index: step > 0 ? to + 1 : to } : { pageId: from.pageId!, index: step > 0 ? to + 1 : to });
    if (!from.parent) return document;
    const holder = findNode(document, from.parent.id)!;
    if (!holder.parent) return document;
    const place: Place = { parentId: holder.parent.id, index: step > 0 ? holder.index + 1 : holder.index };
    return canPlace(document, from.node.type, place) ? document : moveNode(document, id, place);
}

/** The block the arrow keys go to: up and down through the blocks in the order they are read. */
export function neighbour(document: PortalDocument, open: OpenPlace, id: string | null, key: "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight"): string | null {
    const roots = open.partId !== undefined ? document.parts.filter((part) => part.id === open.partId).map((part) => part.node) : document.pages.find((page) => page.id === open.pageId)?.sections ?? [];
    const found = id ? findNode(document, id) : null;
    if (!found) return roots[0]?.id ?? null;
    if (key === "ArrowLeft") return found.parent?.id ?? null;
    if (key === "ArrowRight") return found.node.children?.[0]?.id ?? null;
    const siblings = found.parent?.children ?? roots, next = siblings[found.index + (key === "ArrowDown" ? 1 : -1)];
    return next?.id ?? (key === "ArrowUp" ? found.parent?.id ?? null : null);
}

export const nodeLabel = (node: PortalNode, document?: PortalDocument): string => {
    if (node.name) return node.name;
    if (node.type === "part" && document) return document.parts.find((part) => part.id === node.props.partId)?.name ?? "Shared part";
    const own = node.type === "section" ? node.props.name : node.type === "panel" ? node.props.title : null;
    return typeof own === "string" && own.trim() ? own : blockDefinition(node.type)?.label ?? node.type;
};
/** A few of its own words, to tell one text from another in a list. */
export function nodeHint(node: PortalNode): string {
    const words = [node.props.text, node.props.title, node.props.html, node.props.place, node.props.alt].find((entry) => typeof entry === "string" && entry.trim()) as string | undefined;
    return (words ?? "").replace(/<[^>]*>/g, " ").replace(/&(?:nbsp|amp|lt|gt|quot|#39);/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
}
