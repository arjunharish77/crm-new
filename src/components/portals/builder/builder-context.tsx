"use client";

import { createContext, useContext, useSyncExternalStore } from "react";
import { toast } from "sonner";
import type { DocumentIssue, PortalDocument } from "@/lib/portals/document";
import type { PortalSettings } from "@/lib/portals/settings";
import type { PortalAsset, PortalCan, PortalComment, PortalOptions, PortalTemplate } from "../portal-api";
import type { Placed } from "./placing";
import type { Screen } from "./look";
import type { BuilderState, BuilderStore, OpenPlace } from "./store";

// What every part of the builder shares. The document sits in the store and each part reads only what it draws
// (useBuilder), so typing in one block doesn't draw the whole screen again.

export type PanelKey = "pages" | "add" | "layers" | "parts" | "theme" | "menus" | "site" | "css" | "files" | "problems" | "comments";
export type BuilderUi = {
    panel: PanelKey | null; middle: "canvas" | "forms" | "translations"; formId: string | null; fieldId: string | null;
    screen: Screen; zoom: "fit" | number;
    /** The page as somebody signed in sees it, and in which language. */
    signedIn: boolean; language: string | null;
};
type EditOptions = { group?: string; select?: string | null; place?: OpenPlace };
export type BuilderBase = {
    store: BuilderStore; portalId: string; portalName: string; packKey: string; can: PortalCan;
    /** People who may only look at portals see everything and change nothing. */
    readOnly: boolean;
    edit: (change: (document: PortalDocument) => PortalDocument, options?: EditOptions) => void;
    setUi: (change: Partial<BuilderUi>) => void;
    settings: PortalSettings; assetBase: string; setAssets: (change: (assets: PortalAsset[]) => PortalAsset[]) => void;
    reloadComments: () => void; reloadTemplates: () => void;
};
export type BuilderExtras = { assets: PortalAsset[]; options: PortalOptions | null; comments: PortalComment[]; templates: PortalTemplate[]; issues: DocumentIssue[] };

export const BuilderBaseContext = createContext<BuilderBase | null>(null);
export const BuilderUiContext = createContext<BuilderUi | null>(null);
export const BuilderExtrasContext = createContext<BuilderExtras | null>(null);
const needed = <T,>(value: T | null): T => { if (value === null) throw new Error("This part needs the portal builder around it"); return value; };

export const useBuilderBase = () => needed(useContext(BuilderBaseContext));
export const useBuilderUi = () => needed(useContext(BuilderUiContext));
export const useBuilderExtras = () => needed(useContext(BuilderExtrasContext));
/** `select` gives back something that is already in the state (a page, a block, a list), never a new object. */
export function useBuilder<T>(select: (state: BuilderState) => T): T {
    const { store } = useBuilderBase(), read = () => select(store.get());
    return useSyncExternalStore(store.subscribe, read, read);
}

/** Keeps a block that was added or pasted, or says why it can't go there. */
export function usePlaced() {
    const { store } = useBuilderBase();
    return (placed: Placed) => {
        if ("reason" in placed) { toast.error(placed.reason || "It can't go there"); return false; }
        store.dispatch({ type: "change", document: placed.document, select: placed.id });
        return true;
    };
}
