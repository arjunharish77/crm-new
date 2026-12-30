"use client";

import { useState } from "react";
import { X } from "lucide-react";
import { IconButton } from "@/components/ui/icon-button";
import { Segmented } from "@/components/ui/segmented";
import { blockDefinition } from "@/lib/portals/blocks";
import { PAGE_KINDS, pageOfKind, RESERVED_PATHS, type PortalPage } from "@/lib/portals/document";
import { changePage, findNode } from "@/lib/portals/edit";
import { BlockSettings } from "./block-settings";
import { AssetControl } from "./assets";
import { useBuilder, useBuilderBase, useBuilderExtras } from "./builder-context";
import { ChoiceControl, Group, PanelTop, SwitchControl, TextControl } from "./controls";
import { issuesByNode } from "./issues";
import { LookPanel } from "./look-panel";
import { nodeLabel } from "./placing";

// The right side of the builder: the chosen block's settings and look, or the page's when no block is chosen.

export function Inspector() {
    const { store } = useBuilderBase(), { issues } = useBuilderExtras(), [tab, setTab] = useState<"settings" | "look">("settings");
    const document = useBuilder((state) => state.document), selectedId = useBuilder((state) => state.selectedId), place = useBuilder((state) => state.place);
    const found = selectedId ? findNode(document, selectedId) : null;
    if (!found) return place.partId !== undefined ? <PartNote partId={place.partId} /> : <PageSettings key={place.pageId} />;
    const { node } = found, definition = blockDefinition(node.type), wrong = issuesByNode(document, issues).get(node.id) ?? [];
    return (
        <>
            <PanelTop title={nodeLabel(node, document)} action={<IconButton label="Choose nothing" size="icon-xs" onClick={() => store.dispatch({ type: "select", id: null })}><X /></IconButton>}>
                <Segmented label="What to change" value={tab} onChange={setTab} className="w-full [&>button]:flex-1" options={[{ value: "settings", label: "Settings" }, { value: "look", label: "Look" }]} />
            </PanelTop>
            {wrong.length ? <ul role="alert" className="m-3 space-y-0.5 rounded-md border border-status-danger bg-status-danger/40 p-2 text-xs"><li className="font-medium">Not saved yet. Put this right:</li>{wrong.map((words, at) => <li key={at}>{words}</li>)}</ul> : null}
            {tab === "settings" ? <div key={node.id} className="space-y-3 p-3"><p className="text-xs text-muted-foreground">{definition?.description}</p><BlockSettings node={node} /></div> : <LookPanel key={node.id} node={node} />}
        </>
    );
}

function PartNote({ partId }: { partId: string }) {
    const part = useBuilder((state) => state.document.parts.find((entry) => entry.id === partId) ?? null), { edit, readOnly } = useBuilderBase();
    if (!part) return null;
    return <><PanelTop title="Shared part" /><div className="space-y-3 p-3"><TextControl key={part.id} label="Name" value={part.name} max={80} check={(text) => text.trim() ? null : "Give it a name"} onChange={(name) => edit((document) => ({ ...document, parts: document.parts.map((entry) => entry.id === partId ? { ...entry, name } : entry) }), { group: `part.${partId}` })} disabled={readOnly} /><p className="text-xs text-muted-foreground">What you change here shows on every page that uses this part.</p></div></>;
}

const slugOf = (text: string) => text.toLowerCase().normalize("NFKD").replace(/[^a-z0-9/]+/g, "-").replace(/-*\/-*/g, "/").replace(/\/{2,}/g, "/").replace(/^[-/]+/, "");
function PageSettings() {
    const { edit, readOnly, packKey } = useBuilderBase(), document = useBuilder((state) => state.document), pageId = useBuilder((state) => state.place.pageId ?? null);
    const page = document.pages.find((entry) => entry.id === pageId);
    if (!page) return null;
    const set = (change: Partial<PortalPage>) => edit((now) => { const next = changePage(now, page.id, change); return { ...next, pages: next.pages.map((entry) => { if (entry.id !== page.id) return entry; const made = { ...entry } as Record<string, unknown>; for (const key of Object.keys(made)) if (made[key] === undefined) delete made[key]; return made as PortalPage; }) }; }, { group: `page.${page.id}.${Object.keys(change).join()}` });
    const first = page.path === "", kinds = (Object.keys(PAGE_KINDS) as Array<PortalPage["kind"]>).filter((kind) => kind === page.kind || (first ? kind === "PUBLIC" || kind === "LANDING" : (kind !== "SIGN_IN" && kind !== "NOT_FOUND") || !pageOfKind(document, kind)));
    const checkPath = (text: string) => {
        const path = slugOf(text).replace(/[-/]+$/, "");
        if (!path) return "Only the first page has an empty address";
        if (RESERVED_PATHS.has(path.split("/")[0])) return "The portal uses this address itself";
        return document.pages.some((entry) => entry.id !== page.id && entry.path === path) ? "Another page has this address" : null;
    };
    return (
        <>
            <PanelTop title="Page" />
            <Group title="Page">
                <TextControl label="Title" value={page.title} max={160} check={(text) => text.trim() ? null : "Give the page a title"} onChange={(title) => set({ title })} disabled={readOnly} />
                {first ? <p className="text-xs text-muted-foreground">This is the first page people see. Its address is the portal&apos;s own.</p> : <TextControl label="Address" prefix="/" value={page.path} max={120} check={checkPath} onChange={(text) => set({ path: slugOf(text).replace(/[-/]+$/, "") })} disabled={readOnly} help="Links to this page inside the portal follow by themselves" />}
                <ChoiceControl label="Who it is for" value={page.kind} choices={kinds.map((kind) => ({ value: kind, label: PAGE_KINDS[kind] }))} onChange={(kind) => kind && set({ kind: kind as PortalPage["kind"] })} disabled={readOnly} />
                {first ? null : <ChoiceControl label="Shows" value={page.param} none="Always the same" choices={[...(packKey === "education" || page.param === "programme" ? [{ value: "programme", label: "One programme" }] : []), { value: "submission", label: "One application or request" }]} onChange={(param) => set({ param: param as PortalPage["param"] })} help={page.param ? "The end of the address says which one" : undefined} disabled={readOnly} />}
                <SwitchControl label="Without the top of the portal" value={page.hideHeader} onChange={(hideHeader) => set({ hideHeader })} disabled={readOnly} />
                <SwitchControl label="Without the bottom of the portal" value={page.hideFooter} onChange={(hideFooter) => set({ hideFooter })} disabled={readOnly} />
            </Group>
            {page.kind === "PUBLIC" || page.kind === "LANDING" ? <Group title="Search engines and sharing">
                <TextControl label="Description" value={page.description ?? ""} long max={320} help="Shown under the title in search results; about 150 letters fit" onChange={(text) => set({ description: text.trim() ? text : undefined })} disabled={readOnly} />
                <AssetControl label="Picture when it is shared" value={page.shareImageId} onChange={(shareImageId) => set({ shareImageId })} disabled={readOnly} />
                <SwitchControl label="Keep it out of search engines" value={page.noindex} onChange={(noindex) => set({ noindex })} disabled={readOnly} />
            </Group> : null}
        </>
    );
}
