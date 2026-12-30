"use client";

import { useMemo } from "react";
import { toast } from "sonner";
import { useAskText } from "@/components/common/dialogs-provider";
import { nodeSchema, type PortalNode } from "@/lib/portals/blocks";
import { changeNode, copyNodes, duplicateNode, findNode, removeNode, shareNode, unshareNode } from "@/lib/portals/edit";
import { portalApi, saidBy } from "../portal-api";
import { useBuilderBase, usePlaced } from "./builder-context";
import { addBlock, neighbour, nodeLabel, stepNode } from "./placing";

// What can be done with a block, for the bar on the canvas, the layers and the keyboard.

const CLIP = "portal-block";
/** The last block copied, for browsers that don't let a page read the clipboard. */
let lastCopied: string | null = null;
export const blockAsText = (node: PortalNode) => JSON.stringify({ kind: CLIP, node });
export function blockFromText(text: string): PortalNode | null {
    if (!text.startsWith(`{"kind":"${CLIP}"`)) return null;
    try { const checked = nodeSchema.safeParse((JSON.parse(text) as { node: unknown }).node); return checked.success ? checked.data : null; } catch { return null; }
}

export type NodeActions = {
    move: (id: string, step: -1 | 1) => void; duplicate: (id: string) => void; remove: (id: string) => void; share: (id: string) => void; unshare: (id: string) => void; rename: (id: string, name: string) => void;
    saveTemplate: (id: string) => void; copyText: (id: string) => string | null; copy: (id: string) => void; paste: (text?: string) => boolean;
};
export function useNodeActions(): NodeActions {
    const { store, packKey, can, readOnly, reloadTemplates } = useBuilderBase(), keep = usePlaced(), askText = useAskText();
    return useMemo<NodeActions>(() => {
        const document = () => store.get().document;
        const change = (next: ReturnType<typeof document>, select?: string | null) => { if (!readOnly) store.dispatch({ type: "change", document: next, ...(select === undefined ? {} : { select }) }); };
        const actions: NodeActions = {
            move: (id, step) => change(stepNode(document(), id, step)),
            duplicate: (id) => { const copy = duplicateNode(document(), id); if (copy) change(copy.document, copy.id); else toast.error("This block can't be copied here"); },
            remove: (id) => {
                const found = findNode(document(), id);
                if (!found || (found.partId && !found.parent)) return;
                const state = store.get(), next = neighbour(state.document, state.place, id, "ArrowDown") ?? neighbour(state.document, state.place, id, "ArrowUp");
                change(removeNode(state.document, id), next);
            },
            share: async (id) => {
                const found = findNode(document(), id);
                if (!found || readOnly) return;
                const name = await askText({ title: "Make it a shared part", description: "It can then be used on several pages. A change to it shows everywhere.", label: "Name", confirmLabel: "Make shared part", defaultValue: nodeLabel(found.node, document()).slice(0, 80), required: true, singleLine: true });
                if (!name?.trim()) return;
                const shared = shareNode(document(), id, name.trim().slice(0, 80));
                if (!shared) { toast.error("This block can't be a shared part"); return; }
                change(shared.document, null); toast.success("Shared part made");
            },
            unshare: (id) => change(unshareNode(document(), id), null),
            rename: (id, name) => change(changeNode(document(), id, ({ name: _, ...node }) => name.trim() ? { ...node, name: name.trim().slice(0, 80) } : node)),
            saveTemplate: async (id) => {
                const found = findNode(document(), id);
                if (!found || !can.build) return;
                const name = await askText({ title: "Save as a template", description: "Everybody who builds portals in this workspace can use it. Pictures stay with this portal.", label: "Name", confirmLabel: "Save template", defaultValue: nodeLabel(found.node, document()).slice(0, 80), required: true, singleLine: true });
                if (!name?.trim()) return;
                try { await portalApi.addTemplate({ kind: "SECTION", name: name.trim().slice(0, 80), content: found.node, packKey }); reloadTemplates(); toast.success("Template saved"); } catch (error) { toast.error(saidBy(error)); }
            },
            copyText: (id) => { const found = findNode(document(), id); if (!found) return null; lastCopied = blockAsText(found.node); return lastCopied; },
            copy: (id) => { const text = actions.copyText(id); if (!text) return; navigator.clipboard?.writeText(text).catch(() => undefined); toast.success("Block copied"); },
            paste: (text) => {
                const node = blockFromText(text ?? lastCopied ?? "");
                if (!node || readOnly) return false;
                const { document: now, place, selectedId } = store.get();
                keep(addBlock(now, copyNodes([node]).nodes[0], place, selectedId));
                return true;
            },
        };
        return actions;
    // `keep` is made anew each time but does the same.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [store, packKey, can.build, readOnly, askText, reloadTemplates]);
}
