"use client";

import { useEffect, useState } from "react";
import { FormField } from "@/components/common/form-field";
import { ChoiceList } from "@/components/targets/choice-list";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { apiFetch } from "@/lib/api";
import type { SourceSettings } from "@/lib/capture/sources";
import type { MetaForm } from "@/lib/server/capture/meta";
import { API, words, type SourceOptions } from "./shared";

export type MetaChoice = { connectionId: string | null; page: SourceSettings["page"]; forms: SourceSettings["forms"] };

/** Which Meta connection, which page of it, and which of the page's forms. Used when a source is added and on its page. */
export function MetaForms({ options, value, onChange, disabled }: {
    options: SourceOptions; value: MetaChoice; onChange: (value: MetaChoice) => void; disabled?: boolean;
}) {
    const connections = options.connections.filter((item) => item.kind === "META"), connection = connections.find((item) => item.id === value.connectionId);
    const [forms, setForms] = useState<MetaForm[] | null>(null), [failure, setFailure] = useState<string | null>(null);
    const pageId = value.page?.id;
    useEffect(() => {
        if (!value.connectionId || !pageId) { setForms(null); return; }
        let left = false;
        setForms(null); setFailure(null);
        apiFetch<{ forms: MetaForm[] }>(`${API}/connections/${value.connectionId}/forms?page=${pageId}`).then((answer) => { if (!left) setForms(answer.forms); }, (error) => { if (!left) { setForms([]); setFailure(words(error, "The forms couldn't be loaded.")); } });
        return () => { left = true; };
    }, [value.connectionId, pageId]);
    const pages = connection?.pages ?? [], known = [...(forms ?? []).map((form) => ({ id: form.id, label: form.isActive ? form.name || form.id : `${form.name || form.id} (not in use)` })), ...value.forms.filter((form) => !(forms ?? []).some((item) => item.id === form.id)).map((form) => ({ id: form.id, label: form.name || form.id }))];
    return (
        <div className="grid gap-3 md:grid-cols-2">
            {connections.length > 1 || !connection ? (
                <FormField id="source-connection" label="Meta connection" required>
                    <Select value={value.connectionId ?? ""} disabled={disabled} onValueChange={(connectionId) => onChange({ connectionId, page: null, forms: [] })}>
                        <SelectTrigger className="w-full" aria-label="Meta connection"><SelectValue placeholder="Choose" /></SelectTrigger>
                        <SelectContent>{connections.map((item) => <SelectItem key={item.id} value={item.id}>{item.name}</SelectItem>)}</SelectContent>
                    </Select>
                </FormField>
            ) : null}
            <FormField id="source-page" label="Facebook page" required help={connection && !pages.length ? "This connection opens no page. Check it under Connections." : undefined}>
                <Select value={pageId ?? ""} disabled={disabled || !pages.length} onValueChange={(id) => onChange({ ...value, page: { id, name: pages.find((page) => page.id === id)?.name ?? "" }, forms: [] })}>
                    <SelectTrigger className="w-full" aria-label="Facebook page"><SelectValue placeholder="Choose" /></SelectTrigger>
                    <SelectContent>{pages.map((page) => <SelectItem key={page.id} value={page.id}>{page.name || page.id}</SelectItem>)}</SelectContent>
                </Select>
            </FormField>
            <div className="space-y-1 md:col-span-2">
                <Label>Forms</Label>
                <ChoiceList label="Forms" placeholder={!pageId ? "Choose the page first" : forms === null ? "Loading…" : "All forms of this page, new ones too"} options={disabled ? [] : known} value={value.forms.map((form) => form.id)}
                    onChange={(ids) => onChange({ ...value, forms: ids.map((id) => ({ id, name: (forms?.find((form) => form.id === id)?.name ?? value.forms.find((form) => form.id === id)?.name ?? "").slice(0, 200) })) })} />
                {failure ? <p role="alert" className="text-xs text-destructive">{failure}</p> : <p className="text-xs text-muted-foreground">Choose none to take every form of the page.</p>}
            </div>
        </div>
    );
}
