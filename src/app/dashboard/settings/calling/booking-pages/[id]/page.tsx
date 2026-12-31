"use client";

import { useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { toast } from "sonner";
import { PAGES_API, PAGES_PAGE, send, type HostSettings, type PagesAnswer, type PageShown } from "@/components/booking/api";
import { HostFields, hostDraft, type HostDraft } from "@/components/booking/host-fields";
import { checkDraft, pageDraft, PageSettings, type PageDraft } from "@/components/booking/page-settings";
import { useConfirm } from "@/components/common/dialogs-provider";
import { ErrorState } from "@/components/common/error-state";
import { ModuleGate } from "@/components/common/module-gate";
import { SaveBar } from "@/components/common/save-bar";
import { StatusBadge } from "@/components/common/status-badge";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { PageHeader } from "@/components/layout/page-header";
import { LoadFailed, useAnswer } from "@/components/portals/payments/shared";
import { fieldErrors, saidBy } from "@/components/portals/portal-api";
import { apiFetch } from "@/lib/api";
import { differs } from "../../../components/unsaved-guard";

/** One booking page, of a team or a person. One draft and one Save. */
export default function BookingPagePage() { return <ModuleGate moduleKey="TELEPHONY" name="Telephony"><OnePage /></ModuleGate>; }
function OnePage() {
    const { id } = useParams<{ id: string }>(), answer = useAnswer<PagesAnswer>(PAGES_API), page = answer.data?.pages.find((entry) => entry.id === id);
    if (answer.error || (answer.data && !page)) return <div className="min-w-0"><PageHeader title="Booking page" backHref={PAGES_PAGE} backLabel="Booking pages" />{answer.error ? <LoadFailed answer={answer} /> : <ErrorState variant="inline" description="This page was deleted." />}</div>;
    if (!answer.data || !page) return <div className="min-w-0"><PageHeader title="Booking page" backHref={PAGES_PAGE} backLabel="Booking pages" /><FormSkeleton rows={6} label="Loading the page" /></div>;
    return <Editor page={page} data={answer.data} onSaved={answer.load} />;
}
function Editor({ page, data, onSaved }: { page: PageShown; data: PagesAnswer; onSaved: () => Promise<void> }) {
    const router = useRouter(), confirm = useConfirm(), [draft, setDraft] = useState<PageDraft>(() => pageDraft(page)), [host, setHost] = useState<HostSettings | null>(null), [link, setLink] = useState<HostDraft | null>(null), [errors, setErrors] = useState<Record<string, string>>({}), [saving, setSaving] = useState(false);
    // Saved: what the server made of it is shown.
    useEffect(() => { setDraft(pageDraft(page)); }, [page]);
    const { userId } = page, hostPath = userId ? `${PAGES_API}/people/${encodeURIComponent(userId)}` : null;
    useEffect(() => {
        if (!hostPath) return;
        let isHere = true;
        apiFetch<HostSettings>(hostPath).then((answer) => { if (isHere) { setHost(answer); setLink(hostDraft(answer)); } }, (error) => { if (isHere) toast.error(saidBy(error)); });
        return () => { isHere = false; };
    }, [hostPath]);
    const isHostNew = !!host && !!link && differs(link, hostDraft(host)), isPageNew = differs(draft, pageDraft(page));
    const save = async () => {
        setSaving(true); setErrors({});
        try {
            const ready = checkDraft(draft);
            // The link first: a page that offers meetings needs it.
            if (isHostNew && hostPath) { const saved = await apiFetch<HostSettings>(hostPath, send("PUT", link)); setHost(saved); setLink(hostDraft(saved)); }
            if (isPageNew) await apiFetch(`${PAGES_API}/${encodeURIComponent(page.id)}`, send("PUT", { ...ready, version: page.version }));
            await onSaved();
            toast.success("Booking page saved");
        } catch (error) { setErrors(fieldErrors(error)); toast.error(saidBy(error)); } finally { setSaving(false); }
    };
    const remove = async () => {
        if (!(await confirm({ title: `Delete “${page.name}”?`, description: "Its address stops working. Bookings made on it stay.", confirmLabel: "Delete", destructive: true }))) return;
        try { await apiFetch(`${PAGES_API}/${encodeURIComponent(page.id)}`, { method: "DELETE" }); toast.success("Booking page deleted"); router.push(PAGES_PAGE); } catch (error) { toast.error(saidBy(error)); }
    };
    return (
        <div className="min-w-0">
            <PageHeader title={page.name} description={page.kind === "TEAM" ? `For the team ${page.ownerName}` : `For ${page.ownerName}`} backHref={PAGES_PAGE} backLabel="Booking pages" meta={<StatusBadge tone={page.isActive ? "success" : "neutral"}>{page.isActive ? "On" : "Off"}</StatusBadge>} menuItems={[{ label: "Delete", onSelect: () => void remove(), destructive: true }]} />
            {page.problem ? <p role="status" className="mb-2 rounded-lg border bg-status-warning px-3 py-2 text-sm text-status-warning-foreground">{page.problem}.</p> : null}
            <PageSettings page={page} draft={draft} onChange={setDraft} errors={errors} ready={data.ready} opportunityTypes={data.opportunityTypes} disabled={saving} />
            {link ? <HostFields draft={link} onChange={setLink} errors={errors} disabled={saving} /> : null}
            <SaveBar dirty={isPageNew || isHostNew} saving={saving} onSave={() => void save()} onDiscard={() => { setDraft(pageDraft(page)); if (host) setLink(hostDraft(host)); setErrors({}); }} />
        </div>
    );
}
