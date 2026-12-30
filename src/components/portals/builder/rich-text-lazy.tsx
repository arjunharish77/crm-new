"use client";

import { lazyWindow } from "@/components/common/lazy-window";

type Props = { label: string; value: string; onChange: (html: string) => void; disabled?: boolean };
const Failed = () => <p className="text-xs text-destructive">The text box couldn&apos;t be loaded. Reload the page.</p>;
/** The formatted text box, loaded when the first one shows. */
export const RichText = lazyWindow<Props>(() => import("./rich-text").then((loaded) => loaded.default), { loading: () => <div className="h-36 animate-pulse rounded-md border bg-muted" aria-hidden />, failed: Failed });
