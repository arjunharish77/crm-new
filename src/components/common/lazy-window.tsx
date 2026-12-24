"use client";

import { useEffect, useState, type ComponentType, type ReactNode } from "react";
import dynamic from "next/dynamic";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

// Windows and panels that most visits never open (the header's Create windows, search, the WhatsApp
// chat, "Log outcome") are downloaded when they are first opened, not with every page (UI review
// 23 Dec 2026, S3). Three rules keep that invisible:
//   1. something shows at once: LazyWindowLoading, for the moment the code takes to arrive;
//   2. a window is mounted when first opened and then stays mounted (useOpenedOnce), so it closes with
//      its animation and keeps whatever it kept between openings before;
//   3. code that can't be fetched (offline, or a new release while the tab was open) says so and offers
//      a reload; it never takes the page down.

/** A small "Loading…" in the middle of the screen. No dimmed background: the window brings its own. */
export function LazyWindowLoading() {
    return (
        <div role="status" className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center">
            <span className="flex items-center gap-2 rounded-full border bg-card px-3 py-1.5 text-sm text-card-foreground shadow-dialog">
                <Loader2 className="size-4 animate-spin" aria-hidden />
                Loading…
            </span>
        </div>
    );
}

function LoadFailed({ children }: { children?: ReactNode }) {
    useEffect(() => {
        toast.error("This part of the app couldn't be loaded.", {
            id: "lazy-window-failed",
            description: "Check your connection, then reload the page.",
            duration: Infinity,
            action: { label: "Reload", onClick: () => window.location.reload() },
        });
    }, []);
    return <>{children}</>;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Rule 3: one more try after a moment (a dropped connection), then `failed` stands in. It never
 * rejects, so the page around the missing part stays up.
 */
export function loadOrFallback<Loaded>(load: () => Promise<Loaded>, failed: Loaded, retryAfterMs = 1500): Promise<Loaded> {
    return load().catch(() => wait(retryAfterMs).then(load)).catch(() => failed);
}

/**
 * A component that is downloaded when it is first rendered. `load` must contain the import itself:
 * `lazyWindow(() => import("./big-dialog").then((loaded) => loaded.BigDialog))`.
 * Pass `loading: null` for parts that have their own place on the page and need no "Loading…".
 * `failed` is for a part with a place of its own on the page (an editor inside a form): it is drawn
 * there when the code can't be fetched, beside the message that offers a reload.
 */
export function lazyWindow<Props extends object>(load: () => Promise<ComponentType<Props>>, options?: { loading?: ComponentType | null; failed?: ComponentType }): ComponentType<Props> {
    const Loading = options?.loading === undefined ? LazyWindowLoading : options.loading;
    const InPlace = options?.failed;
    const Failed: ComponentType<Props> = InPlace ? () => <LoadFailed><InPlace /></LoadFailed> : () => <LoadFailed />;
    const loader = () => loadOrFallback(load, Failed);
    return Loading ? dynamic<Props>(loader, { ssr: false, loading: () => <Loading /> }) : dynamic<Props>(loader, { ssr: false });
}

/** True from the first time `open` is true (rule 2 above). */
export function useOpenedOnce(open: boolean) {
    const [opened, setOpened] = useState(open);
    if (open && !opened) setOpened(true);
    return open || opened;
}
