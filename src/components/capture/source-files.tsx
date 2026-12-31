"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { TableSkeleton } from "@/components/common/skeletons";
import { Button } from "@/components/ui/button";
import { useUrlState } from "@/hooks/use-url-state";
import { apiFetch } from "@/lib/api";
import type { UploadShown } from "@/lib/server/capture/uploads";
import { LeadFileWindow, type Ask } from "./lead-file-window";
import { API, send, type SourceShown } from "./shared";
import { UploadsTable } from "./uploads-table";

/** The files of an agency, sent on its own page or here by an admin. */
export function SourceFiles({ source, onOpen, onChanged }: { source: SourceShown; onOpen: (upload: UploadShown) => void; onChanged: () => void }) {
    const [page, setPage] = useState<{ uploads: UploadShown[]; template: string[] } | null>(null), [failed, setFailed] = useState(false), [sending, setSending] = useState(false);
    // "From an agency" on the import page comes here with the window open.
    const [asked, setAsked] = useUrlState<"" | "1">("upload", "", { allowed: ["", "1"] }), stop = () => { setSending(false); setAsked(""); };
    const base = `${API}/${source.id}`, load = useCallback(async (quiet = false) => { if (!quiet) setFailed(false); try { setPage(await apiFetch(`${base}/uploads`)); } catch { if (!quiet) setFailed(true); } }, [base]);
    useEffect(() => { void load(); }, [load]);
    const working = page?.uploads.some((item) => item.status === "WORKING");
    // The rows of a new file are worked off within a few minutes: the numbers follow. A look that fails is made up for by
    // the next one, and closes nothing that is open.
    useEffect(() => { if (!working) return; const timer = setInterval(() => { if (document.visibilityState === "visible") void load(true); }, 10_000); return () => clearInterval(timer); }, [working, load]);
    const ask = useMemo<Ask>(() => (path, body) => apiFetch(`${base}/${path}`, send("POST", body)), [base]);
    if (failed) return <ErrorState description="The files couldn't be loaded." onRetry={() => load()} />;
    if (!page) return <TableSkeleton rows={4} columns={7} hasToolbar={false} />;
    const upload = <Button variant="outline" disabled={!source.isActive} title={source.isActive ? undefined : "The source is off"} onClick={() => setSending(true)}>Upload leads</Button>;
    return (
        <div className="space-y-3">
            {page.uploads.length ? <><div className="flex justify-end">{upload}</div><UploadsTable uploads={page.uploads} onOpen={onOpen} /></> : <EmptyState title="No files yet" description="The agency uploads them on its own page. When they send you a file by email, upload it here." action={upload} />}
            {sending || (asked && source.isActive) ? <LeadFileWindow ask={ask} sent={page.uploads} template={page.template} onClose={stop} onSent={() => { stop(); toast.success("Leads sent. They are taken in within a few minutes."); onChanged(); void load(true); }} /> : null}
        </div>
    );
}
