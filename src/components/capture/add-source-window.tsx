"use client";

import { useState } from "react";
import { FormField } from "@/components/common/form-field";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { UnsavedGuard } from "@/app/dashboard/settings/components/unsaved-guard";
import { apiFetch } from "@/lib/api";
import { SOURCE_KIND_LABELS, SOURCE_KINDS, type SourceKind } from "@/lib/capture/sources";
import { cn } from "@/lib/utils";
import { MetaForms, type MetaChoice } from "./meta-forms";
import { API, KIND_HELP, send, words, type SourceOptions, type SourceShown } from "./shared";

const NO_META: MetaChoice = { connectionId: null, page: null, forms: [] };

/** A new source: its kind and name, and for Meta its forms. The rest is set on its own page. */
export function AddSourceWindow({ options, onClose, onAdded, onConnect }: { options: SourceOptions; onClose: () => void; onAdded: (source: SourceShown, note: string | null) => void; onConnect: () => void }) {
    const metas = options.connections.filter((item) => item.kind === "META");
    const [kind, setKind] = useState<SourceKind | null>(null), [name, setName] = useState(""), [meta, setMeta] = useState<MetaChoice>({ ...NO_META, connectionId: metas.length === 1 ? metas[0].id : null });
    const [saving, setSaving] = useState(false), [failure, setFailure] = useState<string | null>(null);
    const needsConnection = kind === "META" && !metas.length;
    const add = async () => {
        if (!kind || saving) return;
        setSaving(true); setFailure(null);
        try {
            const { source, note } = await apiFetch<{ source: SourceShown; note: string | null }>(API, send("POST", { kind, name, connectionId: kind === "META" ? meta.connectionId : null, settings: kind === "META" ? { page: meta.page, forms: meta.forms } : {} }));
            onAdded(source, note);
        } catch (error) { setFailure(words(error, "The source couldn't be added.")); setSaving(false); }
    };
    return (
        <StandardDialog open onClose={onClose} title="Add source" actions={<>
            <Button variant="outline" onClick={onClose} disabled={saving}>Cancel</Button>
            {needsConnection ? <Button onClick={onConnect}>Connect Meta</Button> : <Button onClick={() => void add()} isLoading={saving} disabled={!kind || !name.trim() || (kind === "META" && !meta.page)}>Add source</Button>}
        </>}>
            <UnsavedGuard dirty={!!name.trim()} pending={saving} />
            <div className="space-y-4">
                <div role="radiogroup" aria-label="Where the leads come from" className="grid gap-2 sm:grid-cols-3">
                    {SOURCE_KINDS.map((item) => (
                        <button key={item} type="button" role="radio" aria-checked={kind === item} onClick={() => setKind(item)}
                            className={cn("flex flex-col items-start rounded-lg border p-3 text-left transition-colors hover:bg-foreground/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", kind === item && "border-primary bg-primary/5")}>
                            <span className="block text-sm font-medium">{SOURCE_KIND_LABELS[item]}</span>
                            <span className="mt-0.5 block text-xs text-muted-foreground">{KIND_HELP[item]}</span>
                        </button>
                    ))}
                </div>
                {needsConnection ? <p className="text-sm">Connect your Meta app first. That is done once; every page and form of it can then be used here.</p> : null}
                {kind && !needsConnection ? (
                    <>
                        <FormField id="source-name" label="Name" required help="Stands as the source of its leads, unless you choose another word later.">
                            <Input value={name} maxLength={120} autoFocus placeholder={kind === "AGENCY" ? "The agency's name" : "For example MBA admissions campaign"} onChange={(event) => setName(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && name.trim()) { event.preventDefault(); void add(); } }} />
                        </FormField>
                        {kind === "META" ? <MetaForms options={options} value={meta} onChange={setMeta} disabled={saving} /> : null}
                    </>
                ) : null}
                {failure ? <p role="alert" className="text-sm text-destructive">{failure}</p> : null}
            </div>
        </StandardDialog>
    );
}
