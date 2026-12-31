"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { toast } from "sonner";
import { API, send, SOURCES_PAGE, words, type SourceOptions, type SourceShown } from "@/components/capture/shared";
import { SourceAgency } from "@/components/capture/source-agency";
import { SourceCosts } from "@/components/capture/source-costs";
import { SourceFields } from "@/components/capture/source-fields";
import { SourceFiles } from "@/components/capture/source-files";
import { SourceLog } from "@/components/capture/source-log";
import { SourceResults } from "@/components/capture/source-results";
import { SourceRules } from "@/components/capture/source-rules";
import { SourceSetup, type Draft } from "@/components/capture/source-setup";
import { useConfirm } from "@/components/common/dialogs-provider";
import { ErrorState } from "@/components/common/error-state";
import { PageTabs, usePageTab } from "@/components/common/page-tabs";
import { SaveBar } from "@/components/common/save-bar";
import { StatusBadge } from "@/components/common/status-badge";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { PageHeader } from "@/components/layout/page-header";
import { apiFetch } from "@/lib/api";
import { SOURCE_KIND_LABELS } from "@/lib/capture/sources";
import { differs } from "../../../components/unsaved-guard";

const TABS = [{ value: "leads", label: "Leads" }, { value: "setup", label: "Setup" }, { value: "fields", label: "Fields" }, { value: "rules", label: "Field rules" }, { value: "agency", label: "Agency page" }, { value: "files", label: "Files" }, { value: "costs", label: "Costs" }, { value: "results", label: "Results" }] as const;
type Tab = (typeof TABS)[number]["value"];
const ONLY_AGENCY = new Set<Tab>(["agency", "files"]);
const draftOf = (source: SourceShown): Draft => ({ name: source.name, isActive: source.isActive, connectionId: source.connectionId, settings: source.settings });

/** One lead source: what it sent, and how it is set up. One draft for all its settings, one Save. */
export default function LeadSourcePage() {
    const id = useParams<{ id: string }>().id, router = useRouter(), confirm = useConfirm();
    const [tab, setTab] = usePageTab<Tab>(TABS, "leads", "section");
    const [source, setSource] = useState<SourceShown | null>(null), [options, setOptions] = useState<SourceOptions | null>(null), [draft, setDraft] = useState<Draft | null>(null), [failure, setFailure] = useState<{ message?: string; status?: number } | null>(null);
    const [saving, setSaving] = useState(false), [upload, setUpload] = useState<{ id: string; fileName: string } | null>(null);

    const load = useCallback(async () => {
        setFailure(null);
        try {
            const [one, page] = await Promise.all([apiFetch<SourceShown>(`${API}/${id}`), apiFetch<{ options: SourceOptions }>(API)]);
            setSource(one); setDraft(draftOf(one)); setOptions(page.options);
        } catch (error) { setFailure(error as { message?: string; status?: number }); }
    }, [id]);
    useEffect(() => { void load(); }, [load]);
    const held = useRef({ source, draft });
    useEffect(() => { held.current = { source, draft }; }, [source, draft]);
    /**
     * The numbers and the state again. When somebody else saved the source meanwhile, their settings are shown, unless
     * something is being changed here: that stays, with the version it began from, so that saving it says so.
     */
    const take = useCallback((next: SourceShown) => {
        const { source: had, draft: mine } = held.current;
        if (had && mine && next.version !== had.version && differs(mine, draftOf(had))) { setSource({ ...next, ...draftOf(had), version: had.version }); return; }
        setSource(next);
        if (next.version !== had?.version) setDraft(draftOf(next));
    }, []);
    const refresh = useCallback(() => { apiFetch<SourceShown>(`${API}/${id}`).then(take, () => undefined); }, [id, take]);

    const save = async () => {
        if (!source || !draft) return;
        setSaving(true);
        try {
            const settings = { ...draft.settings, fixed: draft.settings.fixed.filter((item) => item.value.trim()) };
            const answer = await apiFetch<{ source: SourceShown; note: string | null }>(`${API}/${id}`, send("PUT", { ...draft, settings, version: source.version }));
            setSource(answer.source); setDraft(draftOf(answer.source));
            if (answer.note) toast.warning(answer.note); else toast.success("Source saved");
        } catch (error) { toast.error(words(error, "The source couldn't be saved.")); } finally { setSaving(false); }
    };
    const remove = async () => {
        if (!source || !(await confirm({ title: `Delete “${source.name}”?`, description: "Nothing more is taken in from it, and its key and its agency's page stop working. Its leads and costs stay, also in the reports.", confirmLabel: "Delete", destructive: true }))) return;
        try { await apiFetch(`${API}/${id}`, { method: "DELETE" }); toast.success("Source deleted"); router.push(SOURCES_PAGE); } catch (error) { toast.error(words(error, "The source couldn't be deleted.")); }
    };
    if (failure) return <div className="min-w-0"><PageHeader title="Lead source" backHref={SOURCES_PAGE} backLabel="Lead sources" /><ErrorState kind={failure.status === 403 ? "permission" : undefined} description={failure.status === 403 ? failure.message : failure.status === 404 ? "This source was deleted." : "The source couldn't be loaded."} onRetry={load} /></div>;
    const tabs = TABS.filter((item) => (source?.kind === "AGENCY" ? item.value !== "results" : !ONLY_AGENCY.has(item.value))), shown: Tab = tabs.some((item) => item.value === tab) ? tab : "leads";
    const part = source && options && draft ? { source, options, draft, onChange: setDraft, disabled: saving } : null;
    return (
        <div className="min-w-0">
            <PageHeader title={source?.name ?? "Lead source"} description={source ? SOURCE_KIND_LABELS[source.kind] : undefined} backHref={SOURCES_PAGE} backLabel="Lead sources" meta={source && !source.isActive ? <StatusBadge tone="neutral">Off</StatusBadge> : undefined} menuItems={source ? [{ label: "Delete", onSelect: () => void remove(), destructive: true }] : undefined} />
            {!part || !source ? <FormSkeleton rows={6} label="Loading the source" /> : (
                <div className="space-y-4">
                    {source.lastError ? <p role="status" className="rounded-lg border border-status-danger bg-status-danger/40 px-3 py-2 text-sm">{source.lastError}</p> : null}
                    <PageTabs label="Lead source" value={shown} onChange={setTab} tabs={tabs} />
                    <div role="tabpanel" aria-labelledby={`tab-${shown}`} className="min-w-0">
                        {shown === "leads" ? <SourceLog source={source} upload={upload} onClearUpload={() => setUpload(null)} onChanged={refresh} /> : null}
                        {shown === "setup" ? <SourceSetup {...part} onSource={take} /> : null}
                        {shown === "fields" ? <SourceFields {...part} /> : null}
                        {shown === "rules" ? <SourceRules {...part} /> : null}
                        {shown === "agency" ? <SourceAgency {...part} /> : null}
                        {shown === "files" ? <SourceFiles source={source} onChanged={refresh} onOpen={(item) => { setUpload(item); setTab("leads"); }} /> : null}
                        {shown === "costs" ? <SourceCosts {...part} /> : null}
                        {shown === "results" ? <SourceResults source={source} options={options!} /> : null}
                    </div>
                    <SaveBar dirty={differs(draft, draftOf(source))} saving={saving} onSave={() => void save()} onDiscard={() => setDraft(draftOf(source))} />
                </div>
            )}
        </div>
    );
}
