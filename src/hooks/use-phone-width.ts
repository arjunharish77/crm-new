"use client";

import { useSyncExternalStore } from "react";

// Tailwind's `md` starts at 768px; below it lists are cards.
const PHONE = "(max-width: 767px)";

function subscribe(onChange: () => void) {
    const media = window.matchMedia(PHONE);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
}

/** For content that would be wasteful to build twice. Anything that can be hidden with CSS uses `md:` instead. */
export function usePhoneWidth(): boolean {
    return useSyncExternalStore(subscribe, () => window.matchMedia(PHONE).matches, () => false);
}
