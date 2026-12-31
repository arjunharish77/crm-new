"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { send, type MineAnswer } from "@/components/booking/api";
import { HostFields, hostDraft, type HostDraft } from "@/components/booking/host-fields";
import { checkDraft, pageDraft, PageSettings, type PageDraft } from "@/components/booking/page-settings";
import { ModuleGate } from "@/components/common/module-gate";
import { SaveBar } from "@/components/common/save-bar";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { PageHeader } from "@/components/layout/page-header";
import { LoadFailed, useAnswer } from "@/components/portals/payments/shared";
import { fieldErrors, saidBy } from "@/components/portals/portal-api";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { apiFetch } from "@/lib/api";
import { differs } from "../../settings/components/unsaved-guard";

const API = "/account/booking";
/** My account › Booking page: a person's own page, meeting link and days off. */
export default function MyBookingPage() {
    const answer = useAnswer<MineAnswer>(API);
    return (
        <ModuleGate moduleKey="TELEPHONY" name="Telephony">
            <div className="min-w-0">
                <PageHeader title="Booking page" description="Where students book a phone call or an online meeting with you." />
                {answer.error ? <LoadFailed answer={answer} /> : answer.data ? <Mine first={answer.data} /> : <FormSkeleton rows={6} label="Loading your booking page" />}
            </div>
        </ModuleGate>
    );
}
type Draft = { page: PageDraft | null; host: HostDraft };
const draftOf = (data: MineAnswer): Draft => ({ page: data.page ? pageDraft(data.page) : null, host: hostDraft(data.host) });
function Mine({ first }: { first: MineAnswer }) {
    const [data, setData] = useState(first), [draft, setDraft] = useState(() => draftOf(first)), [errors, setErrors] = useState<Record<string, string>>({}), [saving, setSaving] = useState(false);
    useEffect(() => { setData(first); setDraft(draftOf(first)); }, [first]);
    const opened = draftOf(data);
    const put = async (body: () => object, said: string) => {
        setSaving(true); setErrors({});
        try { const next = await apiFetch<MineAnswer>(API, send("PUT", body())); setData(next); setDraft((old) => ("page" in next && !old.page ? { ...draftOf(next), host: old.host } : draftOf(next))); toast.success(said); } catch (error) { setErrors(fieldErrors(error)); toast.error(saidBy(error)); } finally { setSaving(false); }
    };
    const save = () => put(() => ({ ...(differs(draft.host, opened.host) ? { host: draft.host } : {}), ...(draft.page && data.page && differs(draft.page, opened.page) ? { page: { ...checkDraft(draft.page), version: data.page.version } } : {}) }), "Booking page saved");
    return (
        <>
            {data.page?.problem ? <p role="status" className="mb-2 rounded-lg border bg-status-warning px-3 py-2 text-sm text-status-warning-foreground">{data.page.problem}.</p> : null}
            {data.page && draft.page ? <PageSettings page={data.page} draft={draft.page} onChange={(page) => setDraft((old) => ({ ...old, page }))} errors={errors} ready={data.ready} opportunityTypes={data.opportunityTypes} disabled={saving} /> : (
                <Card className="mb-2 flex-row flex-wrap items-center justify-between gap-3 p-4"><p className="min-w-0 text-sm">You have no page yet. It starts off, so you can set it up first.</p><Button isLoading={saving} onClick={() => void put(() => ({ page: {} }), "Page made. It is still off")}>Make my page</Button></Card>
            )}
            <HostFields draft={draft.host} onChange={(host) => setDraft((old) => ({ ...old, host }))} errors={errors} disabled={saving} />
            <SaveBar dirty={differs(draft, opened)} saving={saving} onSave={() => void save()} onDiscard={() => { setDraft(opened); setErrors({}); }} />
        </>
    );
}
