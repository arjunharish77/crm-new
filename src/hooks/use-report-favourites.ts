"use client";

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { removeFavoriteRecords } from "@/lib/recent-records";
import { NO_REPORT_FAVOURITES, REPORT_KEY, type ReportFavourites } from "@/lib/report-favourites";
import { registerSessionCache, sessionCacheScope } from "@/lib/session-cache-registry";
import { useAuth } from "@/providers/auth-provider";

// The stars last seen in this tab, for this person only (emptied on sign-out and when the person or
// workspace changes). Reports shows them at once on a second visit instead of rearranging the page
// when they arrive (UI review 23 Dec 2026, S2); the server is still asked, and its answer wins.
let remembered: { scope: string; favourites: ReportFavourites } | null = null;
registerSessionCache(() => { remembered = null; });

export function rememberedReportFavourites(): ReportFavourites | null {
    return remembered && remembered.scope === sessionCacheScope() ? remembered.favourites : null;
}

/** `scope` is the person the answer was asked for; an answer for someone else is not kept. */
export function rememberReportFavourites(favourites: ReportFavourites, scope = sessionCacheScope()) {
    if (scope === sessionCacheScope()) remembered = { scope, favourites };
}

const sameFavourites = (a: ReportFavourites, b: ReportFavourites) => JSON.stringify(a) === JSON.stringify(b);

// One at a time, so a star put on and taken off quickly ends as it was left.
let last: Promise<unknown> = Promise.resolve();
const send = (change: { add?: string[]; remove?: string[] }) => {
    const sent = last.catch(() => undefined).then(() => apiFetch<ReportFavourites>("/reports/favourites", { method: "POST", body: JSON.stringify(change) }));
    last = sent;
    return sent;
};

/** The person's starred reports. Stars this browser kept before are moved to the server once. */
export async function loadReportFavourites(): Promise<ReportFavourites> {
    const kept = removeFavoriteRecords("report", { dryRun: true }).map((record) => `custom:${record.id}`).filter((key) => REPORT_KEY.test(key));
    if (kept.length) {
        try {
            const moved = await send({ add: kept });
            removeFavoriteRecords("report");
            return moved;
        } catch {
            // They stay in this browser and are tried again next time.
        }
    }
    return apiFetch<ReportFavourites>("/reports/favourites");
}

const withStar = (current: ReportFavourites, key: string, starred: boolean, name: string): ReportFavourites => {
    if (!key.startsWith("custom:")) return { ...current, standard: starred ? [...current.standard.filter((item) => item !== key), key] : current.standard.filter((item) => item !== key) };
    const id = key.slice("custom:".length);
    const saved = current.saved.filter((report) => report.id !== id);
    return { ...current, saved: starred ? [...saved, { id, name }] : saved };
};

/**
 * The person's starred reports, the same on every device. `active` false waits (a closed search box).
 * `loaded` turns true once the stars are known, or couldn't be fetched: a page that puts starred
 * reports first waits for it, so the list doesn't move when they arrive.
 */
export function useReportFavourites(active = true) {
    const { user } = useAuth();
    const userId = (user as { id?: string } | null)?.id;
    const [state, setState] = useState<{ favourites: ReportFavourites; loaded: boolean }>(() => {
        const kept = rememberedReportFavourites();
        return { favourites: kept ?? NO_REPORT_FAVOURITES, loaded: !!kept };
    });
    useEffect(() => {
        if (!active || !userId) return;
        let current = true;
        const scope = sessionCacheScope();
        // Without the list the page still works; nothing is starred until it loads.
        loadReportFavourites().then((loaded) => {
            rememberReportFavourites(loaded, scope);
            // The same stars as already shown: keep the same object, so nothing renders again.
            if (current) setState((shown) => (shown.loaded && sameFavourites(shown.favourites, loaded) ? shown : { favourites: loaded, loaded: true }));
        }).catch(() => {
            if (current) setState((shown) => (shown.loaded ? shown : { ...shown, loaded: true }));
        });
        return () => { current = false; };
    }, [active, userId]);
    const setFavourites = useCallback((change: (current: ReportFavourites) => ReportFavourites) => {
        setState((shown) => ({ ...shown, favourites: change(shown.favourites) }));
    }, []);
    // A star put on or taken off here is remembered too.
    const { favourites, loaded } = state;
    useEffect(() => { if (loaded) rememberReportFavourites(favourites); }, [favourites, loaded]);
    // Shown at once, and put back when it couldn't be saved.
    const setStar = useCallback((key: string, starred: boolean, name = "Saved report") => {
        setFavourites((current) => withStar(current, key, starred, name));
        send(starred ? { add: [key] } : { remove: [key] }).catch((error: any) => {
            setFavourites((current) => withStar(current, key, !starred, name));
            toast.error(error?.message || "Your favourites couldn't be saved");
        });
    }, [setFavourites]);
    return { favourites, setStar, loaded };
}
