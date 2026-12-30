"use client";

import { useMemo, useState } from "react";
import { Bookmark, ChevronRight, Component, CopyPlus, EyeOff, FilePlus2, GripVertical, Home, Lock, LogIn, MoreHorizontal, Pencil, Search, Trash2, Unlink } from "lucide-react";
import { toast } from "sonner";
import { EmptyState } from "@/components/common/empty-state";
import { useAskText, useConfirm } from "@/components/common/dialogs-provider";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { BLOCKS, blockDefinition, nodeSchema, type BlockCategory, type PortalNode } from "@/lib/portals/blocks";
import { allNodes, pageSchema, walkNodes, type PortalPage } from "@/lib/portals/document";
import { addPage, changePage, copyNodes, duplicatePage, freePath, removePage } from "@/lib/portals/edit";
import { cn } from "@/lib/utils";
import { portalApi, saidBy, type PortalTemplate } from "../portal-api";
import { BlockIcon } from "./block-icon";
import { swapped } from "./block-settings";
import { useBuilder, useBuilderBase, useBuilderExtras, useBuilderUi, usePlaced } from "./builder-context";
import { PanelTop } from "./controls";
import { fresh, freshCopy, freshPart, useBuilderDraggable, type Dragged } from "./dragging";
import { isHiddenOn } from "./look";
import { addBlock, nodeHint, nodeLabel } from "./placing";
import type { NodeActions } from "./use-actions";

// The left side of the builder: pages, what can be added, the layers of this page and the shared parts.

const rowClass = "flex min-w-0 flex-1 items-center gap-2 text-left text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring";
const PAGE_ICONS: Partial<Record<PortalPage["kind"], typeof Home>> = { SIGNED_IN: Lock, SIGN_IN: LogIn };

/** A page from a template, or null when it can't be read any more. */
function pageOf(template: PortalTemplate): PortalPage | null { const checked = pageSchema.safeParse(template.content); return checked.success ? checked.data : null; }

export function PagesPanel() {
    const { store, edit, readOnly, can, packKey, reloadTemplates } = useBuilderBase(), { templates } = useBuilderExtras(), confirm = useConfirm(), askText = useAskText();
    const pages = useBuilder((state) => state.document.pages), place = useBuilder((state) => state.place);
    const open = (pageId: string) => store.dispatch({ type: "open", place: { pageId } });
    const add = async (template?: PortalTemplate) => {
        const from = template ? pageOf(template) : null;
        if (template && !from) { toast.error("This template can't be used any more"); return; }
        const title = await askText({ title: "Add page", label: "Title", confirmLabel: "Add page", defaultValue: from?.title, required: true, singleLine: true });
        if (!title?.trim()) return;
        const { document } = store.get(), kind = from?.kind === "SIGN_IN" || from?.kind === "NOT_FOUND" ? "PUBLIC" as const : from?.kind;
        const made = addPage(document, { ...from, id: undefined, ...(kind ? { kind } : {}), title: title.trim().slice(0, 160), path: freePath(document, title), sections: from ? copyNodes(from.sections).nodes : [] });
        store.dispatch({ type: "change", document: made.document, place: { pageId: made.id }, select: null });
    };
    const copy = (id: string) => { const made = duplicatePage(store.get().document, id); if (made) store.dispatch({ type: "change", document: made.document, place: { pageId: made.id }, select: null }); };
    const remove = async (page: PortalPage) => {
        if (await confirm({ title: `Delete the page "${page.title}"?`, description: "Links that go to it stop working. You can undo this while the builder is open.", confirmLabel: "Delete page", destructive: true })) edit((document) => removePage(document, page.id), { select: null });
    };
    const save = async (page: PortalPage) => {
        const name = await askText({ title: "Save page as a template", label: "Name", confirmLabel: "Save template", defaultValue: page.title.slice(0, 80), required: true, singleLine: true });
        if (!name?.trim()) return;
        try { await portalApi.addTemplate({ kind: "PAGE", name: name.trim(), content: page, packKey }); reloadTemplates(); toast.success("Template saved"); } catch (error) { toast.error(saidBy(error)); }
    };
    const pageTemplates = templates.filter((template) => template.kind === "PAGE");
    return (
        <>
            <PanelTop title="Pages" action={pageTemplates.length ? (
                <DropdownMenu><DropdownMenuTrigger asChild><Button type="button" size="xs" variant="outline" disabled={readOnly}><FilePlus2 />Add page</Button></DropdownMenuTrigger>
                    <DropdownMenuContent align="end"><DropdownMenuItem onSelect={() => void add()}>Empty page</DropdownMenuItem><DropdownMenuSeparator /><DropdownMenuLabel>Templates</DropdownMenuLabel>{pageTemplates.map((template) => <DropdownMenuItem key={template.id} onSelect={() => void add(template)}>{template.name}</DropdownMenuItem>)}</DropdownMenuContent>
                </DropdownMenu>
            ) : <Button type="button" size="xs" variant="outline" disabled={readOnly} onClick={() => void add()}><FilePlus2 />Add page</Button>} />
            <ul className="p-1.5">
                {pages.map((page, at) => {
                    const Icon = page.path === "" ? Home : PAGE_ICONS[page.kind], here = place.pageId === page.id;
                    return (
                        <li key={page.id} className={cn("group flex items-center rounded-md pr-1 hover:bg-muted", here && "bg-selected")}>
                            <button type="button" aria-current={here ? "page" : undefined} onClick={() => open(page.id)} className={cn(rowClass, "h-10 rounded-md pl-2")}>
                                <span className="flex w-4 shrink-0 justify-center text-muted-foreground">{Icon ? <Icon className="size-3.5" aria-hidden /> : null}</span>
                                <span className="min-w-0"><span className="block truncate font-medium">{page.title}</span><span className="block truncate text-[11px] text-muted-foreground">/{page.path}{page.param ? "/…" : ""}</span></span>
                            </button>
                            {readOnly ? null : <DropdownMenu>
                                <DropdownMenuTrigger asChild><Button type="button" size="icon-xs" variant="ghost" aria-label={`More for the page ${page.title}`}><MoreHorizontal /></Button></DropdownMenuTrigger>
                                <DropdownMenuContent align="start">
                                    <DropdownMenuItem disabled={!at} onSelect={() => edit((document) => ({ ...document, pages: swapped(document.pages, at, -1) }))}>Move up</DropdownMenuItem>
                                    <DropdownMenuItem disabled={at === pages.length - 1} onSelect={() => edit((document) => ({ ...document, pages: swapped(document.pages, at, 1) }))}>Move down</DropdownMenuItem>
                                    <DropdownMenuItem onSelect={() => copy(page.id)}><CopyPlus />Make a copy</DropdownMenuItem>
                                    {can.build ? <DropdownMenuItem onSelect={() => void save(page)}><Bookmark />Save as a template</DropdownMenuItem> : null}
                                    <DropdownMenuItem disabled={page.path === "" || page.kind === "NOT_FOUND" || page.kind === "SIGN_IN" || page.kind === "SIGNED_IN"} onSelect={() => edit((document) => { const first = document.pages.find((entry) => entry.path === ""); const free = first ? changePage(document, first.id, { path: freePath(document, first.title) }) : document; return changePage(free, page.id, { path: "", param: undefined }); })}><Home />Make it the first page</DropdownMenuItem>
                                    <DropdownMenuSeparator />
                                    <DropdownMenuItem variant="destructive" disabled={page.path === "" || pages.length === 1} onSelect={() => void remove(page)}><Trash2 />Delete</DropdownMenuItem>
                                </DropdownMenuContent>
                            </DropdownMenu>}
                        </li>
                    );
                })}
            </ul>
            <p className="px-3 pb-3 text-xs text-muted-foreground">The title, address and search text of a page are at the right when no block is chosen.</p>
        </>
    );
}

const CATEGORIES: BlockCategory[] = ["Layout", "Content", "CRM", "Signed in", "Site"];
const CATEGORY_WORDS: Partial<Record<BlockCategory, string>> = { CRM: "From the CRM", "Signed in": "For signed-in people" };
function AddTile({ id, label, title, icon, drag, onAdd }: { id: string; label: string; title: string; icon: React.ReactNode; drag: () => Dragged; onAdd: () => void }) {
    const { ref, listeners, isDragging } = useBuilderDraggable(id, drag), { readOnly } = useBuilderBase();
    return <button ref={ref} type="button" {...listeners} disabled={readOnly} title={title} onClick={onAdd} className={cn("flex h-16 min-w-0 touch-none flex-col items-center justify-center gap-1 rounded-md border bg-card px-1 text-center text-[11px] leading-tight hover:border-primary hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50", isDragging && "opacity-50")}><span className="text-muted-foreground">{icon}</span><span className="line-clamp-2 w-full">{label}</span></button>;
}
export function AddPanel() {
    const { store, packKey, readOnly, can, reloadTemplates } = useBuilderBase(), { templates } = useBuilderExtras(), keep = usePlaced(), confirm = useConfirm();
    const parts = useBuilder((state) => state.document.parts), [find, setFind] = useState(""), words = find.trim().toLowerCase();
    const add = (what: string | PortalNode) => { const { document, place, selectedId } = store.get(); keep(addBlock(document, what, place, selectedId)); };
    const fits = BLOCKS.filter((block) => block.type !== "part" && block.type !== "panel" && (!block.packs || block.packs.includes(packKey)) && (!words || `${block.label} ${block.description}`.toLowerCase().includes(words)));
    const foundParts = parts.filter((part) => !words || part.name.toLowerCase().includes(words));
    const saved = templates.filter((template) => template.kind === "SECTION" && (!words || template.name.toLowerCase().includes(words))).flatMap((template) => { const checked = nodeSchema.safeParse(template.content); return checked.success ? [{ template, node: checked.data }] : []; });
    const removeTemplate = async (template: PortalTemplate) => {
        if (!(await confirm({ title: `Delete the template "${template.name}"?`, description: "Portals that used it keep their blocks.", confirmLabel: "Delete template", destructive: true }))) return;
        try { await portalApi.removeTemplate(template.id); reloadTemplates(); toast.success("Template deleted"); } catch (error) { toast.error(saidBy(error)); }
    };
    return (
        <>
            <PanelTop title="Add a block"><div className="relative"><Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden /><Input value={find} onChange={(event) => setFind(event.target.value)} placeholder="Find a block" aria-label="Find a block" className="pl-7 md:text-sm" /></div></PanelTop>
            <div className="space-y-3 p-3">
                {words ? null : <p className="text-xs text-muted-foreground">Drag a block onto the page, or press it to put it after the chosen one.</p>}
                {CATEGORIES.map((category) => {
                    const list = fits.filter((block) => block.category === category);
                    return list.length ? <section key={category} aria-label={CATEGORY_WORDS[category] ?? category} className="space-y-1.5"><h3 className="text-xs font-semibold">{CATEGORY_WORDS[category] ?? category}</h3>
                        <div className="grid grid-cols-3 gap-1.5">{list.map((block) => <AddTile key={block.type} id={`add-${block.type}`} label={block.label} title={block.description} icon={<BlockIcon name={block.icon} size={18} />} drag={() => ({ make: fresh(block.type), label: block.label })} onAdd={() => add(block.type)} />)}</div></section> : null;
                })}
                {foundParts.length ? <section aria-label="Shared parts" className="space-y-1.5"><h3 className="text-xs font-semibold">Shared parts</h3><div className="grid grid-cols-3 gap-1.5">{foundParts.map((part) => <AddTile key={part.id} id={`part-${part.id}`} label={part.name} title="A change to it shows everywhere it is used" icon={<Component className="size-4" />} drag={() => ({ make: freshPart(part.id), label: part.name })} onAdd={() => add(freshPart(part.id)())} />)}</div></section> : null}
                {saved.length ? <section aria-label="Templates" className="space-y-1.5"><h3 className="text-xs font-semibold">Templates</h3><div className="grid grid-cols-3 gap-1.5">{saved.map(({ template, node }) => (
                    <div key={template.id} className="relative"><AddTile id={`template-${template.id}`} label={template.name} title={template.description || "A copy of it goes onto the page"} icon={<Bookmark className="size-4" />} drag={() => ({ make: freshCopy(node), label: template.name })} onAdd={() => add(freshCopy(node)())} />{can.build && !readOnly ? <Button type="button" size="icon-xs" variant="ghost" aria-label={`Delete the template ${template.name}`} className="absolute right-0 top-0 size-5" onClick={() => void removeTemplate(template)}><Trash2 /></Button> : null}</div>
                ))}</div></section> : null}
                {!fits.length && !foundParts.length && !saved.length ? <EmptyState variant="inline" kind="no-match" title="No block has that name" /> : null}
            </div>
        </>
    );
}

type LayerRow = { node: PortalNode; depth: number; closed: boolean };
export function LayersPanel({ actions }: { actions: NodeActions }) {
    const { store } = useBuilderBase(), place = useBuilder((state) => state.place), selectedId = useBuilder((state) => state.selectedId), { screen } = useBuilderUi();
    const roots = useBuilder((state) => state.place.partId !== undefined ? state.document.parts.find((part) => part.id === state.place.partId)?.node ?? null : state.document.pages.find((page) => page.id === state.place.pageId)?.sections ?? null);
    const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
    const rows = useMemo(() => {
        const out: LayerRow[] = [];
        const visit = (node: PortalNode, depth: number) => { const shut = closed.has(node.id); out.push({ node, depth, closed: shut }); if (!shut) node.children?.forEach((child) => visit(child, depth + 1)); };
        for (const root of Array.isArray(roots) ? roots : roots ? [roots] : []) visit(root, 0);
        return out;
    }, [roots, closed]);
    const drag = useBuilderDraggable("layers", (target) => { const id = target?.closest("[data-layer]")?.getAttribute("data-layer"); return id ? { nodeId: id } : null; });
    const toggle = (id: string) => setClosed((now) => { const next = new Set(now); if (!next.delete(id)) next.add(id); return next; });
    return (
        <>
            <PanelTop title={place.partId !== undefined ? "Layers of this part" : "Layers of this page"} />
            {rows.length ? (
                <div ref={drag.ref} {...drag.listeners} role="tree" aria-label="Blocks" className="py-1">
                    {rows.map(({ node, depth, closed: shut }) => <Layer key={node.id} node={node} depth={depth} shut={shut} chosen={node.id === selectedId} hidden={isHiddenOn(node.style, screen)} onChoose={() => store.dispatch({ type: "select", id: node.id })} onToggle={() => toggle(node.id)} onRename={(name) => actions.rename(node.id, name)} />)}
                </div>
            ) : <EmptyState variant="inline" title="This page has no blocks yet" />}
        </>
    );
}
function Layer({ node, depth, shut, chosen, hidden, onChoose, onToggle, onRename }: { node: PortalNode; depth: number; shut: boolean; chosen: boolean; hidden: boolean; onChoose: () => void; onToggle: () => void; onRename: (name: string) => void }) {
    const parts = useBuilder((state) => state.document.parts), { readOnly } = useBuilderBase(), [naming, setNaming] = useState<string | null>(null);
    const label = node.type === "part" ? parts.find((part) => part.id === node.props.partId)?.name ?? "Shared part" : nodeLabel(node), hint = nodeHint(node), definition = blockDefinition(node.type), holds = !!node.children?.length;
    if (naming !== null) return <div className="px-2 py-0.5" style={{ paddingLeft: 8 + depth * 12 }}><Input autoFocus value={naming} maxLength={80} aria-label="Name of this block" className="h-7 md:text-xs" onChange={(event) => setNaming(event.target.value)} onBlur={() => { onRename(naming); setNaming(null); }} onKeyDown={(event) => { event.stopPropagation(); if (event.key === "Enter") { onRename(naming); setNaming(null); } if (event.key === "Escape") setNaming(null); }} /></div>;
    return (
        <div data-layer={node.id} role="treeitem" aria-selected={chosen} aria-level={depth + 1} aria-expanded={holds ? !shut : undefined} className={cn("group flex h-7 touch-none items-center pr-1 hover:bg-muted", chosen && "bg-selected")} style={{ paddingLeft: 4 + depth * 12 }}>
            {holds ? <button type="button" aria-label={shut ? `Open ${label}` : `Close ${label}`} onClick={onToggle} className="flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"><ChevronRight className={cn("size-3.5", !shut && "rotate-90")} aria-hidden /></button> : <span className="w-5 shrink-0" />}
            <button type="button" onClick={onChoose} onDoubleClick={() => !readOnly && setNaming(node.name ?? "")} title={readOnly ? undefined : "Press twice to give it a name"} className={cn(rowClass, "h-7")}>
                <span className="shrink-0 text-muted-foreground"><BlockIcon name={definition?.icon} size={14} /></span><span className={cn("shrink-0 truncate", chosen && "font-medium")}>{label}</span>{hint && hint !== label ? <span className="truncate text-muted-foreground">{hint}</span> : null}
            </button>
            {hidden ? <EyeOff className="size-3.5 shrink-0 text-muted-foreground" aria-label="Hidden on this screen" /> : null}
            {readOnly ? null : <GripVertical aria-hidden className="size-3.5 shrink-0 cursor-grab text-muted-foreground opacity-0 group-hover:opacity-100" />}
        </div>
    );
}

export function PartsPanel({ actions }: { actions: NodeActions }) {
    const { store, edit, readOnly } = useBuilderBase(), askText = useAskText(), confirm = useConfirm();
    const document = useBuilder((state) => state.document), place = useBuilder((state) => state.place), selectedId = useBuilder((state) => state.selectedId);
    const uses = useMemo(() => { const out = new Map<string, number>(); for (const node of allNodes(document)) if (node.type === "part") out.set(String(node.props.partId), (out.get(String(node.props.partId)) ?? 0) + 1); return out; }, [document]);
    const pointer = useMemo(() => { let found: PortalNode | null = null; for (const page of document.pages) walkNodes(page.sections, (node) => { if (node.id === selectedId && node.type === "part") found = node; }); return found as PortalNode | null; }, [document, selectedId]);
    const rename = async (id: string, name: string) => { const next = await askText({ title: "Rename shared part", label: "Name", confirmLabel: "Save changes", defaultValue: name, required: true, singleLine: true }); if (next?.trim()) edit((now) => ({ ...now, parts: now.parts.map((part) => part.id === id ? { ...part, name: next.trim().slice(0, 80) } : part) })); };
    const remove = async (id: string, name: string) => { if (await confirm({ title: `Delete the shared part "${name}"?`, confirmLabel: "Delete part", destructive: true })) edit((now) => ({ ...now, parts: now.parts.filter((part) => part.id !== id) })); };
    return (
        <>
            <PanelTop title="Shared parts" />
            <p className="px-3 pt-2 text-xs text-muted-foreground">Used in several places and changed once: press one to change it, and take it from Add to put it on a page. To make one, choose a block and press &quot;Use in several places&quot;.</p>
            <ul className="p-1.5">
                {document.parts.map((part) => {
                    const role = part.id === document.headerPartId ? "Top of every page" : part.id === document.footerPartId ? "Bottom of every page" : null, count = uses.get(part.id) ?? 0;
                    return (
                        <li key={part.id} className={cn("flex items-center rounded-md pr-1 hover:bg-muted", place.partId === part.id && "bg-selected")}>
                            <button type="button" onClick={() => store.dispatch({ type: "open", place: { partId: part.id } })} className={cn(rowClass, "h-10 rounded-md pl-2")}><Component className="size-3.5 shrink-0 text-muted-foreground" aria-hidden /><span className="min-w-0"><span className="block truncate font-medium">{part.name}</span><span className="block truncate text-[11px] text-muted-foreground">{role ?? (count ? `Used in ${count} place${count === 1 ? "" : "s"}` : "Not used")}</span></span></button>
                            {readOnly ? null : <><Button type="button" size="icon-xs" variant="ghost" aria-label={`Rename ${part.name}`} onClick={() => void rename(part.id, part.name)}><Pencil /></Button><Button type="button" size="icon-xs" variant="ghost" aria-label={`Delete ${part.name}`} disabled={!!role || count > 0} title={role || count ? "It is in use" : undefined} onClick={() => void remove(part.id, part.name)}><Trash2 /></Button></>}
                        </li>
                    );
                })}
            </ul>
            {!document.parts.length ? <EmptyState variant="inline" title="No shared parts yet" /> : null}
            {pointer && !readOnly ? <div className="border-t p-3"><Button type="button" size="xs" variant="outline" onClick={() => actions.unshare(pointer.id)}><Unlink />Make the chosen one a block of its own</Button></div> : null}
        </>
    );
}
