"use client";

import { useId, useRef, useState } from "react";
import { FileText, ImagePlus, Type, Upload, X } from "lucide-react";
import { toast } from "sonner";
import { EmptyState } from "@/components/common/empty-state";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { fileSize, portalApi, saidBy, type PortalAsset } from "../portal-api";
import { useBuilderBase, useBuilderExtras } from "./builder-context";
import { Labelled } from "./controls";

// Pictures, fonts and PDF files of the portal: choosing one, and adding one.

export type AssetKind = PortalAsset["kind"];
export const KIND_WORDS: Record<AssetKind, { one: string; many: string; accept: string; hint: string }> = {
    IMAGE: { one: "picture", many: "pictures", accept: "image/png,image/jpeg,image/webp,image/gif,image/heic", hint: "PNG, JPG, WebP or GIF, up to 10 MB" },
    FONT: { one: "font", many: "fonts", accept: ".woff2,.woff,font/woff2,font/woff", hint: "WOFF2 or WOFF, up to 2 MB. Only fonts you may use on a website." },
    DOCUMENT: { one: "PDF", many: "PDF files", accept: "application/pdf", hint: "PDF, up to 20 MB" },
};

export function useUpload() {
    const { portalId, setAssets } = useBuilderBase(), [sending, setSending] = useState(false);
    const upload = async (files: File[], kind: AssetKind): Promise<PortalAsset[]> => {
        const added: PortalAsset[] = [];
        setSending(true);
        try {
            for (const file of files) {
                try { const asset = await portalApi.upload(portalId, file, kind); added.push(asset); setAssets((list) => [asset, ...list.filter((entry) => entry.id !== asset.id)]); }
                catch (error) { toast.error(`${file.name}: ${saidBy(error)}`); }
            }
        } finally { setSending(false); }
        return added;
    };
    return { upload, sending };
}
export function UploadButton({ kind, onAdded, several, size = "xs", variant = "outline" }: { kind: AssetKind; onAdded?: (assets: PortalAsset[]) => void; several?: boolean; size?: "xs" | "sm" | "default"; variant?: "outline" | "default" }) {
    const box = useRef<HTMLInputElement>(null), { upload, sending } = useUpload(), { readOnly } = useBuilderBase();
    return (
        <>
            <input ref={box} type="file" hidden accept={KIND_WORDS[kind].accept} multiple={several} onChange={async (event) => { const files = [...event.target.files ?? []]; event.target.value = ""; if (files.length) { const added = await upload(files, kind); if (added.length) onAdded?.(added); } }} />
            <Button type="button" size={size} variant={variant} isLoading={sending} disabled={readOnly} onClick={() => box.current?.click()}>{sending ? null : <Upload />}Add {KIND_WORDS[kind].one}</Button>
        </>
    );
}

export function AssetWindow({ open, kind, current, onClose, onPick }: { open: boolean; kind: AssetKind; current?: string; onClose: () => void; onPick: (asset: PortalAsset) => void }) {
    const { assets } = useBuilderExtras(), [find, setFind] = useState(""), words = find.trim().toLowerCase();
    const list = assets.filter((asset) => asset.kind === kind && (!words || `${asset.name} ${asset.alt}`.toLowerCase().includes(words)));
    const pick = (asset: PortalAsset) => { onPick(asset); onClose(); };
    return (
        <StandardDialog open={open} onClose={onClose} title={`Choose a ${KIND_WORDS[kind].one}`} subtitle={KIND_WORDS[kind].hint} maxWidth={kind === "IMAGE" ? "md" : "sm"}>
            <div className="mb-3 flex items-center gap-2"><Input value={find} onChange={(event) => setFind(event.target.value)} placeholder="Find by name" aria-label="Find by name" className="max-w-64" /><UploadButton kind={kind} size="default" onAdded={(added) => pick(added[0])} /></div>
            {!list.length ? <EmptyState variant="inline" kind={words ? "no-match" : "empty"} title={words ? "Nothing has that name" : `No ${KIND_WORDS[kind].many} yet`} />
                : kind === "IMAGE" ? (
                    <ul className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                        {list.map((asset) => (
                            <li key={asset.id}><button type="button" onClick={() => pick(asset)} className={cn("w-full overflow-hidden rounded-lg border text-left hover:border-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", current === asset.id && "border-primary ring-1 ring-primary")}>
                                <AssetPicture asset={asset} className="h-24 w-full" /><span className="block truncate px-2 py-1 text-xs" title={asset.name}>{asset.name}</span>
                            </button></li>
                        ))}
                    </ul>
                ) : (
                    <ul className="divide-y rounded-lg border">
                        {list.map((asset) => <li key={asset.id}><button type="button" onClick={() => pick(asset)} className={cn("flex h-9 w-full items-center gap-2 px-3 text-left text-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring", current === asset.id && "bg-selected")}>{kind === "FONT" ? <Type className="size-4 text-muted-foreground" /> : <FileText className="size-4 text-muted-foreground" />}<span className="min-w-0 flex-1 truncate">{asset.name}</span><span className="text-xs text-muted-foreground">{fileSize(asset.byteSize)}</span></button></li>)}
                    </ul>
                )}
        </StandardDialog>
    );
}
/** A small view of a picture of the portal, from the CRM's own address for it. */
export const AssetPicture = ({ asset, className }: { asset: Pick<PortalAsset, "url" | "alt">; className?: string }) => (
    // The picture was made small on the server already and is private to the workspace, so there is nothing to optimise.
    // eslint-disable-next-line @next/next/no-img-element
    <img src={asset.url} alt={asset.alt} loading="lazy" className={cn("bg-muted object-contain", className)} />
);

export function AssetControl({ label, help, kind = "IMAGE", value, onChange, disabled }: { label: string; help?: string; kind?: AssetKind; value: string | undefined; onChange: (id: string | undefined, asset?: PortalAsset) => void; disabled?: boolean }) {
    const id = useId(), { assets } = useBuilderExtras(), [open, setOpen] = useState(false);
    const asset = assets.find((entry) => entry.id === value);
    return (
        <Labelled id={id} label={label} help={help}>
            <div className="flex items-center gap-2 rounded-md border bg-card p-1.5">
                <button id={id} type="button" disabled={disabled} onClick={() => setOpen(true)} className="flex min-w-0 flex-1 items-center gap-2 rounded text-left text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50">
                    {asset && kind === "IMAGE" ? <AssetPicture asset={asset} className="size-10 shrink-0 rounded" /> : <span className="flex size-10 shrink-0 items-center justify-center rounded bg-muted text-muted-foreground">{kind === "IMAGE" ? <ImagePlus className="size-4" /> : <FileText className="size-4" />}</span>}
                    <span className="min-w-0"><span className={cn("block truncate", !asset && "text-muted-foreground", value && !asset && "text-destructive")}>{asset ? asset.name : value ? "This file was deleted" : `Choose a ${KIND_WORDS[kind].one}`}</span>{asset ? <span className="text-muted-foreground">Change</span> : null}</span>
                </button>
                {value ? <Button type="button" size="icon-xs" variant="ghost" aria-label={`Take the ${KIND_WORDS[kind].one} away`} disabled={disabled} onClick={() => onChange(undefined)}><X /></Button> : null}
            </div>
            {open ? <AssetWindow open kind={kind} current={value} onClose={() => setOpen(false)} onPick={(picked) => onChange(picked.id, picked)} /> : null}
        </Labelled>
    );
}
