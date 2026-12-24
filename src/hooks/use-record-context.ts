"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { contextualRecord, expandRecordDefaults, recordContextPath, type ContextualRecord, type RecordDefaults } from "@/lib/contextual-defaults";

// The record on screen and its create defaults. Loads the record once per page (the API
// applies the user's record access and field masking); until it arrives, or if it can't be
// read, only the id in the URL is used.
export function useRecordContext(pathname: string | null): { record: ContextualRecord | null; defaults: RecordDefaults; loading: boolean } {
    const record = contextualRecord(pathname);
    const key = record ? `${record.kind}:${record.id}` : "";
    const [state, setState] = useState<{ key: string; loaded: unknown }>({ key: "", loaded: null });

    useEffect(() => {
        if (!record) return;
        // Not cancellable, so it shares the request of the page that shows this same record.
        let active = true;
        apiFetch(recordContextPath(record))
            .then((loaded) => { if (active) setState({ key, loaded }); })
            .catch(() => { if (active) setState({ key, loaded: null }); });
        return () => { active = false; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [key]);

    if (!record) return { record: null, defaults: {}, loading: false };
    const loaded = state.key === key ? state.loaded : null;
    return { record, defaults: expandRecordDefaults(record, loaded), loading: state.key !== key };
}
